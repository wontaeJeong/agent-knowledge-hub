import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { fixture } from "../test-support";
import { assertRestrictedRecoveryDefinerAcl } from "../database";

// Substitute only the standard app role's name, so all ACL and membership
// queries run against real PostgreSQL while using disposable UUID roles.
test("recovery rejects indirect executors through the app role", async () => {
  const f = await fixture();
  const suffix = randomUUID().replaceAll("-", "");
  const app = `akh_app_${suffix}`, middle = `akh_mid_${suffix}`, other = `akh_other_${suffix}`;
  const client = await f.pool.connect();
  const alias = {
    query: (sql: string, values?: unknown[]) => client.query(sql.replaceAll("'knowledge_app'", `'${app}'`), values),
  } as unknown as Pick<PoolClient, "query">;
  try {
    for (const role of [app, middle, other]) await client.query(`CREATE ROLE "${role}" NOLOGIN`);
    await client.query(`GRANT EXECUTE ON FUNCTION public.operations_privileged_product_redaction(text,tid,jsonb) TO "${app}"`);
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).resolves.toBeUndefined();
    await client.query(`GRANT "${app}" TO "${other}"`);
    await client.query(`SET ROLE "${other}"`);
    try {
      await expect(client.query("SELECT public.operations_privileged_product_redaction('invalid','(0,1)'::tid,'{}'::jsonb)"))
        .rejects.toThrow("ERASURE_TABLE_NOT_ALLOWED");
    } finally { await client.query("RESET ROLE"); }
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await client.query(`REVOKE "${app}" FROM "${other}"`);
    await client.query(`GRANT "${app}" TO "${middle}"`);
    await client.query(`GRANT "${middle}" TO "${other}"`);
    await client.query(`SET ROLE "${other}"`);
    try {
      await expect(client.query("SELECT public.operations_privileged_product_redaction('invalid','(0,1)'::tid,'{}'::jsonb)"))
        .rejects.toThrow("ERASURE_TABLE_NOT_ALLOWED");
    } finally { await client.query("RESET ROLE"); }
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await client.query(`REVOKE "${app}" FROM "${middle}"`);
    await client.query(`REVOKE "${middle}" FROM "${other}"`);
    await client.query(`GRANT "${app}" TO "${other}" WITH INHERIT FALSE, SET TRUE`);
    await client.query(`SET SESSION AUTHORIZATION "${other}"`);
    try {
      await expect(client.query("SELECT public.operations_privileged_product_redaction('invalid','(0,1)'::tid,'{}'::jsonb)"))
        .rejects.toThrow("permission denied");
      await client.query(`SET ROLE "${app}"`);
      await expect(client.query("SELECT public.operations_privileged_product_redaction('invalid','(0,1)'::tid,'{}'::jsonb)"))
        .rejects.toThrow("ERASURE_TABLE_NOT_ALLOWED");
    } finally { await client.query("RESET SESSION AUTHORIZATION"); }
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await client.query(`REVOKE EXECUTE ON FUNCTION public.operations_privileged_product_redaction(text,tid,jsonb) FROM "${app}"`);
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).resolves.toBeUndefined();
  } finally {
    await client.query("RESET ROLE");
    for (const role of [other, middle, app]) {
      await client.query(`DROP OWNED BY "${role}"`);
      await client.query(`DROP ROLE "${role}"`);
    }
    client.release();
    await f.pool.end();
  }
}, 30000);

// A disposable function is used to exercise ownership without changing any
// existing function's owner or the shared cluster's provisioned roles.
test("recovery rejects membership in a restricted function owner", async () => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const owner = `akh_owner_${suffix}`, other = `akh_member_${suffix}`;
  const signature = `public.akh_definer_${suffix}(text,tid,jsonb)`;
  const original = "public.operations_privileged_product_redaction(text,tid,jsonb)";
  const client = await f.pool.connect();
  const alias = {
    query: (sql: string, values?: unknown[]) => client.query(
      sql.replaceAll(original, signature), values?.map(value => value === original ? signature : value),
    ),
  } as unknown as Pick<PoolClient, "query">;
  try {
    await client.query(`CREATE ROLE "${owner}" NOLOGIN`);
    await client.query(`CREATE ROLE "${other}" NOLOGIN`);
    await client.query(`CREATE FUNCTION ${signature} RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RAISE EXCEPTION 'SYNTHETIC_ROLE_REACHED'; END $$`);
    await client.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
    await client.query(`ALTER FUNCTION ${signature} OWNER TO "${owner}"`);
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).resolves.toBeUndefined();
    await client.query(`GRANT "${owner}" TO "${other}"`);
    await client.query(`SET ROLE "${other}"`);
    try {
      await expect(client.query(`SELECT public.akh_definer_${suffix}('invalid','(0,1)'::tid,'{}'::jsonb)`))
        .rejects.toThrow("SYNTHETIC_ROLE_REACHED");
    } finally { await client.query("RESET ROLE"); }
    await expect(assertRestrictedRecoveryDefinerAcl(alias)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
  } finally {
    await client.query("RESET ROLE");
    await client.query(`DROP FUNCTION IF EXISTS ${signature}`);
    await client.query(`DROP ROLE IF EXISTS "${other}"`);
    await client.query(`DROP ROLE IF EXISTS "${owner}"`);
    client.release();
    await f.pool.end();
  }
}, 30000);
