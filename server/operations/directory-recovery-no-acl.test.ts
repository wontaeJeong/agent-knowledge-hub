import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { fixture } from "../test-support";
import { migrate } from "../database";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
} from "./recovery";
import { runTestPgTool as run } from "./test-pg-tools";

const triggerFn = "public.identity_recovery_revoke_override()";
const redactFn =
  "public.operations_privileged_product_redaction(text,tid,jsonb)";

test.each(["restore", "migration-rerun", "role-script", "role-script-limited"])(
  "no-ACL restore hardens restricted SECURITY DEFINER functions through %s",
  async (mode) => {
    const f = await fixture();
    const suffix = randomUUID().replaceAll("-", ""),
      database = "akh_ops_restore_" + suffix;
    const app = "akh_app_" + suffix,
      backup = "akh_backup_" + suffix,
      other = "akh_other_" + suffix,
      migrator = "akh_migrator_" + suffix,
      schema = "akh_owned_" + suffix,
      privateSchema = "akh_private_" + suffix;
    const ledgerKey = "synthetic-acl-encryption".repeat(4),
      ledgerSigning = "synthetic-acl-signing".repeat(4);
    let restored: Pool | undefined,
      created = false;
    const madeRoles: string[] = [];
    try {
      for (const role of [app, backup, other, ...(mode === "role-script-limited" ? [migrator] : [])]) {
        await f.pool.query(`CREATE ROLE ${role} NOLOGIN`);
        madeRoles.push(role);
      }
      await f.pool.query(`CREATE SCHEMA "${privateSchema}"`);
      const canonical = (await f.pool.query("SELECT pg_get_functiondef('public.identity_recovery_revoke_override()'::regprocedure) AS sql")).rows[0].sql as string;
      const privateDefinition = canonical.replace("public.identity_recovery_revoke_override()", `"${privateSchema}".identity_recovery_revoke_override()`);
      if (privateDefinition === canonical) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await f.pool.query(privateDefinition);
      await f.pool.query(`REVOKE ALL ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() FROM PUBLIC`);
      const redaction = (await f.pool.query("SELECT pg_get_functiondef('public.operations_privileged_product_redaction(text,tid,jsonb)'::regprocedure) AS sql")).rows[0].sql as string;
      const privateRedaction = redaction.replace("public.operations_privileged_product_redaction(", `"${privateSchema}".operations_privileged_product_redaction(`);
      if (privateRedaction === redaction) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await f.pool.query(privateRedaction);
      await f.pool.query(`REVOKE ALL ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) FROM PUBLIC`);
      const source = (
        await f.pool.query(
          "SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system",
        )
      ).rows[0];
      const original = (
        await f.pool.query(
          "SELECT has_function_privilege($1,$2,'EXECUTE') AS trigger,has_function_privilege($1,$3,'EXECUTE') AS redact",
          [other, triggerFn, redactFn],
        )
      ).rows[0];
      expect(original).toEqual({ trigger: false, redact: false });
      const ledger = readRecoveryLedger(
        await captureRecoveryLedger(f.pool, ledgerKey, ledgerSigning),
        ledgerKey,
        ledgerSigning,
      );
      const dump = run([
        "pg_dump",
        "-U",
        "knowledge",
        "-d",
        source.name,
        "-Fc",
      ]);
      run(["createdb", "-U", "knowledge", ...(mode === "role-script-limited" ? ["-O", migrator] : []), database]);
      created = true;
      run(
        [
          "pg_restore",
          "-U",
          "knowledge",
          "--no-owner",
          ...(mode === "role-script-limited" ? ["--role", migrator] : []),
          "--no-acl",
          "--exit-on-error",
          "-d",
          database,
        ],
        dump,
      );
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = "/" + database;
      restored = new Pool({ connectionString: url.href, max: 2 });
      const db = await restored.connect();
      try {
        // Model the standard database CREATE/TEMP restrictions while giving the
        // synthetic unprivileged role its own otherwise empty attacker schema.
        await db.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
        await db.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
        await db.query(
          `GRANT CONNECT ON DATABASE ${database} TO ${app},${backup},${other}`,
        );
        await db.query(
          `GRANT USAGE ON SCHEMA public TO ${app},${backup},${other}`,
        );
        await db.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${other}`);
        // An unrelated legitimate private function and schema grants must survive.
        await db.query(`CREATE FUNCTION "${privateSchema}".legitimate() RETURNS integer LANGUAGE sql AS $$ SELECT 7 $$`);
        await db.query(`REVOKE ALL ON FUNCTION "${privateSchema}".legitimate() FROM PUBLIC`);
        await db.query(`GRANT USAGE ON SCHEMA "${privateSchema}" TO ${app}`);
        await db.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".legitimate() TO ${app}`);
        for (const role of [app, backup, other]) {
          const dbRights = (
            await db.query(
              "SELECT has_database_privilege($1,current_database(),'CREATE') AS create,has_database_privilege($1,current_database(),'TEMPORARY') AS temp",
              [role],
            )
          ).rows[0];
          expect(dbRights).toEqual({ create: false, temp: false });
        }
        const exposed = (
          await db.query(
            "SELECT has_function_privilege($1,$2,'EXECUTE') AS trigger,has_function_privilege($1,$3,'EXECUTE') AS redact",
            [other, triggerFn, redactFn],
          )
        ).rows[0];
        expect(exposed).toEqual({ trigger: true, redact: true });
        expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [other, `${privateSchema}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(true);
        expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [other, `${privateSchema}.operations_privileged_product_redaction(text,tid,jsonb)`])).rows[0].allowed).toBe(true);
        await db.query(`SET ROLE ${other}`);
        await db.query(`CREATE TABLE ${schema}.owned(id text,active boolean)`);
        await db.query(
          `CREATE TRIGGER synthetic_attach AFTER UPDATE ON ${schema}.owned FOR EACH ROW EXECUTE FUNCTION public.identity_recovery_revoke_override()`,
        );
        await db.query(`DROP TRIGGER synthetic_attach ON ${schema}.owned`);
        await db.query("RESET ROLE");
        const roleSql = (
          await readFile(
            new URL("../runtime/database-roles.sql", import.meta.url),
            "utf8",
          )
        )
          .replaceAll("knowledge_app", app)
          .replaceAll("knowledge_backup", backup);
        const applyRoleSql = async () => {
          if (mode === "role-script-limited") await db.query(`SET ROLE ${migrator}`);
          try { await db.query(roleSql); }
          finally { if (mode === "role-script-limited") await db.query("RESET ROLE"); }
        };
        if (mode === "restore") {
          await secureRestoredDatabase(restored, ledger, {
            backupId: "synthetic-no-acl",
            database: source.name,
            systemIdentifier: source.system,
            databaseSha256: createHash("sha256").update(dump).digest("hex"),
          });
        } else if (mode === "migration-rerun") await migrate(restored);
        else await applyRoleSql();
        const hardened = (
          await db.query(
            "SELECT has_function_privilege($1,$2,'EXECUTE') AS trigger,has_function_privilege($1,$3,'EXECUTE') AS redact",
            [other, triggerFn, redactFn],
          )
        ).rows[0];
        expect(hardened).toEqual({ trigger: false, redact: false });
        expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [other, `${privateSchema}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(false);
        expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [other, `${privateSchema}.operations_privileged_product_redaction(text,tid,jsonb)`])).rows[0].allowed).toBe(false);
        await db.query(`SET ROLE ${other}`);
        await expect(
          db.query(
            `CREATE TRIGGER rejected_attach AFTER UPDATE ON ${schema}.owned FOR EACH ROW EXECUTE FUNCTION public.identity_recovery_revoke_override()`,
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("RESET ROLE");
        // Reapply the actual site grants twice, including explicit accidental
        // grants: app retains redaction, but neither app nor backup can attach
        // the recovery trigger and nobody inherits PUBLIC execution.
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${triggerFn} TO PUBLIC,${app},${backup},${other}`,
        );
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${redactFn} TO PUBLIC,${backup},${other}`,
        );
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${triggerFn} TO ${app} WITH GRANT OPTION`,
        );
        await db.query(
          `GRANT EXECUTE ON FUNCTION ${redactFn} TO ${app} WITH GRANT OPTION`,
        );
        await db.query(`SET ROLE ${app}`);
        await db.query(`GRANT EXECUTE ON FUNCTION ${triggerFn} TO ${other}`);
        await db.query(`GRANT EXECUTE ON FUNCTION ${redactFn} TO ${other}`);
        await db.query("RESET ROLE");
        await db.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() TO PUBLIC,${app},${backup},${other}`);
        await db.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) TO PUBLIC,${app},${backup},${other}`);
        await applyRoleSql();
        await applyRoleSql();
        for (const role of [app, backup, other]) expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, `${privateSchema}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(false);
        for (const role of [app, backup, other]) expect((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, `${privateSchema}.operations_privileged_product_redaction(text,tid,jsonb)`])).rows[0].allowed).toBe(false);
        await db.query(`SET ROLE ${app}`);
        try { expect((await db.query(`SELECT "${privateSchema}".legitimate() AS result`)).rows[0].result).toBe(7); }
        finally { await db.query("RESET ROLE"); }
        const roles = (
          await db.query(
            "SELECT has_function_privilege($1,$3,'EXECUTE') AS app_trigger,has_function_privilege($2,$3,'EXECUTE') AS backup_trigger,has_function_privilege($1,$4,'EXECUTE') AS app_redact,has_function_privilege($2,$4,'EXECUTE') AS backup_redact,has_function_privilege($5,$3,'EXECUTE') AS other_trigger,has_function_privilege($5,$4,'EXECUTE') AS other_redact",
            [app, backup, triggerFn, redactFn, other],
          )
        ).rows[0];
        expect(roles).toEqual({
          app_trigger: false,
          backup_trigger: false,
          app_redact: true,
          backup_redact: false,
          other_trigger: false,
          other_redact: false,
        });
      } finally {
        await db.query("RESET ROLE");
        db.release();
      }
    } finally {
      if (restored) {
        for (const role of madeRoles.filter(role => role !== migrator))
          await restored.query(`DROP OWNED BY ${role}`);
        await restored.end();
      }
      if (created) run(["dropdb", "-U", "knowledge", database]);
      for (const role of madeRoles) await f.pool.query(`DROP ROLE ${role}`);
      await f.pool.end();
    }
  },
  30000,
);
