import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fixture } from "../test-support";
import type { Pool } from "pg";
import { captureRecoveryLedger, readRecoveryLedger } from "./recovery";

test("runtime role can revoke a principal but cannot directly reauthorize a recovery fence", async () => {
  const f = await fixture();
  const suffix = randomUUID().replaceAll("-", ""),
    app = `akh_app_${suffix}`,
    backup = `akh_backup_${suffix}`;
  const db = await f.pool.connect();
  let appCreated = false,
    backupCreated = false;
  try {
    await db.query(`CREATE ROLE ${app} NOLOGIN`);
    appCreated = true;
    await db.query(`CREATE ROLE ${backup} NOLOGIN`);
    backupCreated = true;
    const roles = (
      await readFile(
        new URL("../runtime/database-roles.sql", import.meta.url),
        "utf8",
      )
    )
      .replaceAll("knowledge_app", app)
      .replaceAll("knowledge_backup", backup);
    await db.query(roles);
    await db.query(
      `GRANT EXECUTE ON FUNCTION pg_control_system() TO ${backup}`,
    );
    const principal = "a".repeat(64);
    await db.query(
      "INSERT INTO access_principals(id,issuer,subject) VALUES($1,'https://synthetic.invalid','person')",
      [principal],
    );
    await db.query(
      "INSERT INTO identity_recovery_fences(principal_id,source_active,reauthorized) VALUES($1,true,true)",
      [principal],
    );
    await db.query(`SET ROLE ${app}`);
    await expect(
      db.query(
        "UPDATE identity_recovery_fences SET reauthorized=true WHERE principal_id=$1",
        [principal],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await db.query("UPDATE access_principals SET active=false WHERE id=$1", [
      principal,
    ]);
    await db.query("RESET ROLE");
    expect(
      (
        await db.query(
          "SELECT reauthorized FROM identity_recovery_fences WHERE principal_id=$1",
          [principal],
        )
      ).rows[0].reauthorized,
    ).toBe(false);
    await db.query(`SET ROLE ${backup}`);
    expect(
      (
        await db.query(
          "SELECT source_active FROM identity_recovery_fences WHERE principal_id=$1",
          [principal],
        )
      ).rowCount,
    ).toBe(1);
    await expect(
      db.query(
        "UPDATE identity_recovery_fences SET reauthorized=true WHERE principal_id=$1",
        [principal],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const boundPool = {
      connect: async () => ({ query: db.query.bind(db), release() {} }),
    } as unknown as Pool;
    const key = "synthetic-role-encryption".repeat(4),
      signing = "synthetic-role-signing".repeat(4);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(boundPool, key, signing),
      key,
      signing,
    );
    expect(ledger.version).toBe(3);
    const directory = await mkdtemp(join(tmpdir(), "akh-ledger-cli-"));
    try {
      const output = join(directory, "ledger.sealed");
      execFileSync(
        process.execPath,
        ["scripts/k8s/operations-recovery-ledger.mts", output],
        {
          env: {
            ...process.env,
            DATABASE_URL: process.env.TEST_DATABASE_URL,
            PGOPTIONS: `-c role=${backup}`,
            AUDIT_EXPORT_KEY: key,
            AUDIT_SIGNING_KEY: signing,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(
        readRecoveryLedger(await readFile(output, "utf8"), key, signing)
          .version,
      ).toBe(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    await db.query("RESET ROLE");
  } finally {
    await db.query("RESET ROLE");
    if (appCreated) {
      await db.query(`DROP OWNED BY ${app}`);
      await db.query(`DROP ROLE ${app}`);
    }
    if (backupCreated) {
      await db.query(`DROP OWNED BY ${backup}`);
      await db.query(`DROP ROLE ${backup}`);
    }
    db.release();
    await f.pool.end();
  }
}, 30000);
