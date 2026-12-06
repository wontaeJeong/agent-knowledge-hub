import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { fixture } from "../test-support";
import { runTestPgTool as run } from "./test-pg-tools";
import { createPrivateRestoreDatabase } from "../../scripts/k8s/restore-database-isolation.mjs";

test("a recovery database stays inaccessible until default PUBLIC privileges are revoked", async () => {
  const f = await fixture(),
    suffix = randomUUID().replaceAll("-", ""),
    database = "akh_ops_restore_" + suffix,
    other = "akh_other_" + suffix,
    restore = "akh_restore_" + suffix;
  let roleCreated = false,
    restoreCreated = false,
    databaseCreated = false;
  const creator = await f.pool.connect();
  try {
    await f.pool.query(`CREATE ROLE ${other} NOLOGIN`);
    roleCreated = true;
    await f.pool.query(`CREATE ROLE ${restore} NOLOGIN CREATEDB`);
    restoreCreated = true;
    expect(
      (
        await f.pool.query(
          "SELECT rolsuper,rolcreatedb FROM pg_roles WHERE rolname=$1",
          [restore],
        )
      ).rows[0],
    ).toEqual({ rolsuper: false, rolcreatedb: true });
    await creator.query(`SET ROLE ${restore}`);
    const snapshots: Array<{
      allow: boolean;
      connect: boolean;
      temp: boolean;
    }> = [];
    let disabledConnection = "not-tested";
    const tracked = {
      query: async (sql: string) => {
        const result = await creator.query(sql);
        const state = (
          await f.pool.query(
            "SELECT d.datallowconn AS allow,has_database_privilege($1,d.oid,'CONNECT') AS connect,has_database_privilege($1,d.oid,'TEMPORARY') AS temp FROM pg_database d WHERE d.datname=$2",
            [other, database],
          )
        ).rows[0];
        snapshots.push(state);
        if (snapshots.length === 1) {
          const url = new URL(process.env.TEST_DATABASE_URL!);
          url.pathname = "/" + database;
          const attempted = new Pool({
            connectionString: url.href,
            connectionTimeoutMillis: 3000,
          });
          try {
            await attempted.query("SELECT 1");
            disabledConnection = "opened";
          } catch (e) {
            disabledConnection = (e as { code?: string }).code ?? "rejected";
          } finally {
            await attempted.end();
          }
        }
        return result;
      },
    };
    await createPrivateRestoreDatabase(tracked, database, () => {
      databaseCreated = true;
    });
    expect(disabledConnection).not.toBe("opened");
    expect(disabledConnection).not.toBe("not-tested");
    expect(snapshots).toEqual([
      { allow: false, connect: true, temp: true },
      { allow: false, connect: false, temp: false },
      { allow: true, connect: false, temp: false },
    ]);
    await expect(
      createPrivateRestoreDatabase(tracked, "unrelated_database", () => {}),
    ).rejects.toThrow("ISOLATED_RESTORE_DATABASE_REQUIRED");
  } finally {
    await creator.query("RESET ROLE");
    creator.release();
    if (databaseCreated) run(["dropdb", "-U", "knowledge", database]);
    if (restoreCreated) await f.pool.query(`DROP ROLE ${restore}`);
    if (roleCreated) await f.pool.query(`DROP ROLE ${other}`);
    await f.pool.end();
  }
}, 30000);

test("a failed PUBLIC revoke leaves its owned restore database closed", async () => {
  const f = await fixture(),
    database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  let created = false;
  try {
    const faulty = {
      query: async (sql: string) => {
        if (sql.startsWith("REVOKE ALL"))
          throw Error("SYNTHETIC_REVOKE_FAILURE");
        return f.pool.query(sql);
      },
    };
    await expect(
      createPrivateRestoreDatabase(faulty, database, () => {
        created = true;
      }),
    ).rejects.toThrow("SYNTHETIC_REVOKE_FAILURE");
    expect(created).toBe(true);
    expect(
      (
        await f.pool.query(
          "SELECT datallowconn FROM pg_database WHERE datname=$1",
          [database],
        )
      ).rows[0].datallowconn,
    ).toBe(false);
  } finally {
    if (created) run(["dropdb", "-U", "knowledge", database]);
    await f.pool.end();
  }
}, 30000);
