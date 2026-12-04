import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { assertSchemaCurrent, migrate } from "../database";
import {
  assertOperationalStartup,
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
} from "../operations/recovery";
import { runTestPgTool } from "../operations/test-pg-tools";
import { draftRetirementId } from "./drafts";

// Through migration 148 the released main did not contain the stacked
// feature migrations 131/132. Build that precise manifest on an empty DB.
async function installReleased148(pool: Pool) {
  const directory = new URL("../migrations/", import.meta.url);
  const names = (await readdir(directory))
    .filter((name) => {
      const version = Number(name.split("-")[0]);
      return (
        /^\d+-.*\.sql$/.test(name) &&
        ((version >= 1 && version <= 15) ||
          (version >= 20 && version <= 29) ||
          (version >= 100 && version <= 113) ||
          [116, 120, 121, 128, 130].includes(version) ||
          (version >= 140 && version <= 148))
      );
    })
    .sort();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "CREATE TABLE schema_migrations(version integer PRIMARY KEY, hash text NOT NULL)",
    );
    for (const name of names) {
      const sql = await readFile(new URL(name, directory), "utf8");
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations VALUES($1,$2)", [
        Number(name.split("-")[0]),
        createHash("sha256").update(sql).digest("hex"),
      ]);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

test("a release-148 pg_dump accepts the current signed ledger only after quarantined migration and checksum verification", async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const sourceName = url.pathname.slice(1);
  if (!/^akh_server_test_[a-f0-9]{32}$/.test(sourceName))
    throw Error("OWNED_TEST_DATABASE_REQUIRED");
  const source = new Pool({ connectionString: url.href });
  const workspace = randomUUID();
  try {
    await installReleased148(source);
    const released = (
      await source.query(
        "SELECT version,hash FROM schema_migrations ORDER BY version",
      )
    ).rows;
    expect(released).toHaveLength(53);
    expect(released.at(-1)?.version).toBe(148);
    await source.query("INSERT INTO workspaces VALUES($1)", [workspace]);
    const id = draftRetirementId("owner", "previously-retired");
    await source.query(
      "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,'draft',$2,'[]','old-preview','owner')",
      [workspace, id],
    );
    const dump = runTestPgTool(["pg_dump", "-d", sourceName, "-Fc"]);
    await migrate(source);
    const key = "synthetic-encryption".repeat(4),
      signing = "independent-synthetic-signature".repeat(3);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(source, key, signing),
      key,
      signing,
    );
    expect(ledger.erasedArtifacts?.some((a) => a.artifact_id === id)).toBe(
      true,
    );
    for (const drift of [false, true]) {
      const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
      const restoredUrl = new URL(url);
      restoredUrl.pathname = "/" + name;
      await source.query(`CREATE DATABASE "${name}"`);
      const restored = new Pool({ connectionString: restoredUrl.href });
      try {
        runTestPgTool(
          ["pg_restore", "--exit-on-error", "--no-owner", "-d", name],
          dump,
        );
        expect(
          (
            await restored.query(
              "SELECT version,hash FROM schema_migrations ORDER BY version",
            )
          ).rows,
        ).toEqual(released);
        if (drift)
          await restored.query(
            "UPDATE schema_migrations SET hash='invalid' WHERE version=148",
          );
        const security = secureRestoredDatabase(restored, ledger);
        if (drift) {
          await expect(security).rejects.toThrow("Migration checksum mismatch");
          expect(
            (
              await restored.query(
                "SELECT 1 FROM schema_migrations WHERE version=154",
              )
            ).rowCount,
          ).toBe(0);
        } else {
          await security;
          await assertSchemaCurrent(restored);
          expect(
            (
              await restored.query(
                "SELECT hash FROM schema_migrations WHERE version IN (131,132,154)",
              )
            ).rowCount,
          ).toBe(3);
          expect(
            (
              await restored.query(
                "SELECT identity_hash,purge_lineage FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_id=$2",
                [workspace, id],
              )
            ).rows,
          ).toEqual([{ identity_hash: null, purge_lineage: null }]);
          expect(
            (
              await restored.query(
                "SELECT version,hash FROM schema_migrations ORDER BY version",
              )
            ).rows,
          ).not.toEqual(released);
        }
        await expect(assertOperationalStartup(restored)).rejects.toThrow(
          "RESTORED_DATABASE_QUARANTINED_CURRENT_IDENTITY_IMPORT_REQUIRED",
        );
      } finally {
        await restored.end();
        await source.query(`DROP DATABASE "${name}"`);
      }
    }
  } finally {
    await source.end();
  }
}, 30000);
