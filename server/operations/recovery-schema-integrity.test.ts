import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "../test-support";
import { assertRestrictedRecoveryDefinerAcl, migrate, revokePublicRecoveryDefiners } from "../database";

test.each(["trigger-foreign-definition", "trigger-foreign-owner", "redaction-foreign-definition", "redaction-foreign-owner"])("a %s lookalike causes fail-closed without altering it", async (kind) => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const schema = `akh_spoof_${suffix}`, role = `akh_untrusted_${suffix}`;
  const client = await f.pool.connect();
  try {
    await client.query(`CREATE ROLE "${role}" NOLOGIN`);
    await client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`);
    const trigger = kind.startsWith("trigger-");
    const original = trigger ? "public.identity_recovery_revoke_override()" : "public.operations_privileged_product_redaction(text,tid,jsonb)";
    const signature = trigger ? `${schema}.identity_recovery_revoke_override()` : `${schema}.operations_privileged_product_redaction(text,tid,jsonb)`;
    const originalPrefix = trigger ? "public.identity_recovery_revoke_override(" : "public.operations_privileged_product_redaction(";
    const clonePrefix = trigger ? `"${schema}".identity_recovery_revoke_override(` : `"${schema}".operations_privileged_product_redaction(`;
    const canonical = (await client.query("SELECT pg_get_functiondef($1::regprocedure) AS sql", [original])).rows[0].sql as string;
    if (kind.endsWith("foreign-owner")) {
      await client.query(`SET ROLE "${role}"`);
      try {
        const definition = canonical.replace(originalPrefix, clonePrefix);
        if (definition === canonical) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
        await client.query(definition);
      } finally { await client.query("RESET ROLE"); }
    } else {
      if (trigger) await client.query(`CREATE FUNCTION "${schema}".identity_recovery_revoke_override() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NULL; END $$`);
      else await client.query(`CREATE FUNCTION "${schema}".operations_privileged_product_redaction(text,tid,jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN; END $$`);
    }
    const before = (await client.query("SELECT p.proowner, p.proacl FROM pg_proc p WHERE p.oid=$1::regprocedure", [signature])).rows[0];
    await expect(revokePublicRecoveryDefiners(client)).rejects.toThrow("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
    await expect(assertRestrictedRecoveryDefinerAcl(client)).rejects.toThrow("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
    await expect(migrate(f.pool)).rejects.toThrow("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
    const roleSql = await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8");
    await expect(client.query(roleSql)).rejects.toThrow("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
    expect((await client.query("SELECT p.proowner,p.proacl FROM pg_proc p WHERE p.oid=$1::regprocedure", [signature])).rows[0]).toEqual(before);
  } finally {
    await client.query("RESET ROLE");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`DROP ROLE IF EXISTS "${role}"`);
    client.release();
    await f.pool.end();
  }
}, 30000);

// A small synthetic catalog timing is recorded as evidence, not a production
// capacity claim; function discovery must remain bounded by the proc name.
test("restricted function checks with unrelated schema functions", async () => {
  const f = await fixture(), schema = `akh_perf_${randomUUID().replaceAll("-", "")}`;
  const client = await f.pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    for (let i = 0; i < 100; i++)
      await client.query(`CREATE FUNCTION "${schema}".unrelated_${i}() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$`);
    const start = performance.now();
    for (let i = 0; i < 30; i++) await assertRestrictedRecoveryDefinerAcl(client);
    console.info(`synthetic-catalog-guard: 30 checks with 100 unrelated functions in ${(performance.now()-start).toFixed(1)} ms`);
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    client.release();
    await f.pool.end();
  }
}, 30000);

test("quoted UUID schema names are addressed safely by recovery and role SQL", async () => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const schema = `akh_quote_${suffix}"_x`, quoted = `"${schema.replaceAll('"', '""')}"`;
  const app = `akh_app_${suffix}`, backup = `akh_backup_${suffix}`;
  const client = await f.pool.connect();
  try {
    await client.query(`CREATE ROLE "${app}" NOLOGIN`);
    await client.query(`CREATE ROLE "${backup}" NOLOGIN`);
    await client.query(`CREATE SCHEMA ${quoted}`);
    for (const [signature, prefix] of [
      ["public.identity_recovery_revoke_override()", "identity_recovery_revoke_override("],
      ["public.operations_privileged_product_redaction(text,tid,jsonb)", "operations_privileged_product_redaction("],
    ]) {
      const original = (await client.query("SELECT pg_get_functiondef($1::regprocedure) AS sql", [signature])).rows[0].sql as string;
      const copy = original.replace(`public.${prefix}`, `${quoted}.${prefix}`);
      if (copy === original) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await client.query(copy);
    }
    await revokePublicRecoveryDefiners(client);
    for (const signature of [`${quoted}.identity_recovery_revoke_override()`, `${quoted}.operations_privileged_product_redaction(text,tid,jsonb)`])
      expect((await client.query("SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed", [signature])).rows[0].allowed).toBe(false);
    await client.query(`GRANT EXECUTE ON FUNCTION ${quoted}.identity_recovery_revoke_override() TO "${app}"`);
    const roleSql = (await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8"))
      .replaceAll("knowledge_app", app).replaceAll("knowledge_backup", backup);
    await client.query(roleSql);
    expect((await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [app, `${quoted}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(false);
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${quoted} CASCADE`);
    for (const role of [app, backup]) {
      await client.query(`DROP OWNED BY "${role}"`);
      await client.query(`DROP ROLE IF EXISTS "${role}"`);
    }
    client.release();
    await f.pool.end();
  }
}, 30000);

test("a catalog lookalike earlier in search_path cannot hide an unsafe function ACL", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const f = await fixture(), schema = `akh_shadow_${suffix}`, app = `akh_app_${suffix}`, backup = `akh_backup_${suffix}`;
  const client = await f.pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`CREATE ROLE "${app}" NOLOGIN`);
    await client.query(`CREATE ROLE "${backup}" NOLOGIN`);
    await client.query(`CREATE VIEW "${schema}".pg_proc AS SELECT * FROM pg_catalog.pg_proc WHERE false`);
    await client.query("GRANT EXECUTE ON FUNCTION public.identity_recovery_revoke_override() TO PUBLIC");
    await client.query(`SET search_path TO public,"${schema}",pg_catalog`);
    await expect(assertRestrictedRecoveryDefinerAcl(client)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await revokePublicRecoveryDefiners(client);
    expect((await client.query("SELECT has_function_privilege('public','public.identity_recovery_revoke_override()','EXECUTE') AS allowed")).rows[0].allowed).toBe(false);
    await client.query(`GRANT EXECUTE ON FUNCTION public.identity_recovery_revoke_override() TO "${app}"`);
    const roleSql = (await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8"))
      .replaceAll("knowledge_app", app).replaceAll("knowledge_backup", backup);
    await client.query(roleSql);
    expect((await client.query("SELECT has_function_privilege($1,'public.identity_recovery_revoke_override()','EXECUTE') AS allowed", [app])).rows[0].allowed).toBe(false);
  } finally {
    await client.query("RESET search_path");
    await client.query("REVOKE ALL ON FUNCTION public.identity_recovery_revoke_override() FROM PUBLIC");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const role of [app, backup]) {
      await client.query(`DROP OWNED BY "${role}"`);
      await client.query(`DROP ROLE IF EXISTS "${role}"`);
    }
    client.release();
    await f.pool.end();
  }
}, 30000);

test("an attacker-owned equality operator cannot hide an unsafe function ACL", async () => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const schema = `akh_operator_${suffix}`, attacker = `akh_attacker_${suffix}`;
  const app = `akh_app_${suffix}`, backup = `akh_backup_${suffix}`;
  const client = await f.pool.connect();
  try {
    await client.query(`CREATE ROLE "${attacker}" NOLOGIN`);
    await client.query(`CREATE ROLE "${app}" NOLOGIN`);
    await client.query(`CREATE ROLE "${backup}" NOLOGIN`);
    await client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${attacker}"`);
    await client.query(`SET ROLE "${attacker}"`);
    try {
      await client.query(`CREATE FUNCTION "${schema}".always_false(pg_catalog.name,pg_catalog.name) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN $1 OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override'::pg_catalog.name THEN false ELSE $1 OPERATOR(pg_catalog.=) $2 END $$`);
      await client.query(`CREATE OPERATOR "${schema}".= (LEFTARG=pg_catalog.name, RIGHTARG=pg_catalog.name, FUNCTION="${schema}".always_false)`);
    } finally { await client.query("RESET ROLE"); }
    await client.query("GRANT EXECUTE ON FUNCTION public.identity_recovery_revoke_override() TO PUBLIC");
    await client.query(`SET search_path TO public,"${schema}",pg_catalog`);
    expect((await client.query("SELECT 'identity_recovery_revoke_override'::pg_catalog.name = 'identity_recovery_revoke_override'::pg_catalog.name AS equal")).rows[0].equal).toBe(false);
    await expect(assertRestrictedRecoveryDefinerAcl(client)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await revokePublicRecoveryDefiners(client);
    await client.query(`GRANT EXECUTE ON FUNCTION public.identity_recovery_revoke_override() TO "${app}"`);
    const roleSql = (await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8"))
      .replaceAll("knowledge_app", app).replaceAll("knowledge_backup", backup);
    await client.query(roleSql);
    expect((await client.query("SELECT has_function_privilege($1,'public.identity_recovery_revoke_override()','EXECUTE') AS allowed", [app])).rows[0].allowed).toBe(false);
  } finally {
    await client.query("RESET search_path");
    await client.query("RESET ROLE");
    await client.query("REVOKE ALL ON FUNCTION public.identity_recovery_revoke_override() FROM PUBLIC");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const role of [app, backup]) {
      await client.query(`DROP OWNED BY "${role}"`);
      await client.query(`DROP ROLE IF EXISTS "${role}"`);
    }
    await client.query(`DROP ROLE IF EXISTS "${attacker}"`);
    client.release();
    await f.pool.end();
  }
}, 30000);

test("a forged character equality operator cannot hide a disabled recovery trigger", async () => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const schema = `akh_opchar_${suffix}`, attacker = `akh_attacker_${suffix}`;
  const client = await f.pool.connect();
  let disabled = false;
  try {
    await client.query(`CREATE ROLE "${attacker}" NOLOGIN`);
    await client.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${attacker}"`);
    await client.query(`SET ROLE "${attacker}"`);
    try {
      await client.query(`CREATE FUNCTION "${schema}".always_true(pg_catalog."char",pg_catalog."char") RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT true $$`);
      await client.query(`CREATE OPERATOR "${schema}".= (LEFTARG=pg_catalog."char", RIGHTARG=pg_catalog."char", FUNCTION="${schema}".always_true)`);
    } finally { await client.query("RESET ROLE"); }
    await client.query("ALTER TABLE public.access_principals DISABLE TRIGGER identity_recovery_principal_revoke");
    disabled = true;
    await client.query(`SET search_path TO public,"${schema}",pg_catalog`);
    expect((await client.query(`SELECT 'D'::pg_catalog."char" IN ('O','A') AS enabled`)).rows[0].enabled).toBe(true);
    await expect(assertRestrictedRecoveryDefinerAcl(client)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    const roleSql = await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8");
    await expect(client.query(roleSql)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
  } finally {
    await client.query("RESET search_path");
    await client.query("RESET ROLE");
    if (disabled) await client.query("ALTER TABLE public.access_principals ENABLE TRIGGER identity_recovery_principal_revoke");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`DROP ROLE IF EXISTS "${attacker}"`);
    client.release();
    await f.pool.end();
  }
}, 30000);
