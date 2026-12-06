import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { fixture } from "../test-support";
import { DirectoryAuthority, syncDirectoryMemberships } from "./directory";
import { identityTransaction } from "./sessions";

test("verified group refresh cannot bypass a recovered subject fence without an old event row", async () => {
  const f = await fixture();
  try {
    const issuer = "https://synthetic-directory.invalid",
      subject = "blocked-after-backup";
    const principal = createHash("sha256")
      .update(issuer + "\0" + subject)
      .digest("hex");
    await f.pool.query(
      "INSERT INTO access_principals(id,issuer,subject,active) VALUES($1,$2,$3,true)",
      [principal, issuer, subject],
    );
    await f.pool.query(
      "INSERT INTO identity_recovery_fences(principal_id,source_active,reauthorized) VALUES($1,false,true)",
      [principal],
    );
    const authority = new DirectoryAuthority({
      issuer,
      maxAgeSeconds: 60,
      fetchVerifiedUserInfo: async () => ({ issuer, subject, groups: [] }),
    });
    const proof = await authority.verify(subject);
    await expect(
      identityTransaction(f.pool, (db) => syncDirectoryMemberships(db, proof)),
    ).rejects.toThrow("UNAUTHENTICATED");
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM identity_directory_proofs WHERE principal_id=$1",
          [principal],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.pool.end();
  }
}, 30000);
