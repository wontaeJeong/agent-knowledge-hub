import type { PoolClient } from "pg";
/** Authority/replay metadata only. No raw events, names, tokens or content.
 * Keep the exact inventory shared by retention, erasure and recovery. */
export const directoryEventControlSchemas: Readonly<
  Record<string, readonly string[]>
> = Object.freeze({
  identity_recovery_fences: ["principal_id:text:NO", "source_active:boolean:NO", "reauthorized:boolean:NO"],
  identity_event_connections: [
    "id:text:NO",
    "workspace_id:text:NO",
    "namespace_id:text:NO",
    "configuration_hash:text:NO",
    "approved_by:text:NO",
    "revision:integer:NO",
    "last_sequence:bigint:NO",
    "active:boolean:NO",
    "recovery_blocked:boolean:NO",
  ],
  identity_event_subjects: [
    "connection_id:text:NO",
    "principal_id:text:NO",
    "subject:text:NO",
    "last_sequence:bigint:NO",
    "active:boolean:NO",
    "owns_membership:boolean:NO",
    "manual_disabled:boolean:NO",
    "membership_revoked:boolean:NO",
  ],
  identity_event_memberships: [
    "connection_id:text:NO",
    "principal_id:text:NO",
    "group_id:text:NO",
    "active:boolean:NO",
  ],
  identity_event_receipts: [
    "connection_id:text:NO",
    "event_id:text:NO",
    "digest:text:NO",
    "sequence:bigint:NO",
    "status:text:NO",
    "error_code:text:YES",
    "at:timestamp with time zone:NO",
  ],
});
export async function assertDirectoryEventControlSchema(
  db: Pick<PoolClient, "query">,
  errorCode: string,
) {
  const rows = (
    await db.query(
      "SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1::text[])",
      [Object.keys(directoryEventControlSchemas)],
    )
  ).rows;
  if (!rows.length) return false;
  for (const [table, expected] of Object.entries(
    directoryEventControlSchemas,
  )) {
    const actual = rows
      .filter((r) => r.table_name === table)
      .map((r) => `${r.column_name}:${r.data_type}:${r.is_nullable}`)
      .sort();
    if (JSON.stringify(actual) !== JSON.stringify([...expected].sort()))
      throw Error(errorCode);
  }
  const refs = await db.query(
    `SELECT 1 FROM pg_constraint c JOIN pg_class src ON src.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=src.relnamespace JOIN pg_class target ON target.oid=c.confrelid
  WHERE c.contype='f' AND ns.nspname='public' AND src.relname=ANY($1::text[]) AND target.relname=ANY($2::text[])`,
    [
      Object.keys(directoryEventControlSchemas),
      [
        "versions",
        "sources",
        "pages",
        "storage_snapshots",
        "storage_blobs",
        "workflow_drafts",
      ],
    ],
  );
  if (refs.rowCount) throw Error(errorCode);
  return true;
}
/** Retain digests/sequence/tombstones: deletion must not reopen an old stream.
 * No generic configure operation can clear the recovery block. */
export async function retireDirectoryEventAuthority(
  db: PoolClient,
  workspaceId?: string,
) {
  if (
    !(await assertDirectoryEventControlSchema(
      db,
      "ERASURE_AUTHORITY_SCHEMA_UNSUPPORTED",
    ))
  )
    return;
  await db.query(
    "UPDATE identity_event_connections SET active=false,recovery_blocked=true,revision=revision+1 WHERE ($1::text IS NULL OR workspace_id=$1) AND (active OR NOT recovery_blocked)",
    [workspaceId ?? null],
  );
  await db.query(
    "UPDATE identity_event_memberships SET active=false WHERE connection_id IN(SELECT id FROM identity_event_connections WHERE $1::text IS NULL OR workspace_id=$1)",
    [workspaceId ?? null],
  );
}

/** A held last-Owner disable still fences login, reads and all delegated effects.
 * Server-owned lifecycle state only; independently refreshed UserInfo cannot clear it. */
export async function assertDirectoryEventAdmission(
  db: Pick<PoolClient, "query">,
  principalId: string,
) {
  const blocked = await db.query(
    `SELECT 1 FROM identity_recovery_fences f WHERE NOT f.reauthorized AND (f.principal_id=$1 OR f.principal_id IN(SELECT sponsor_id FROM access_service_accounts WHERE principal_id=$1))
    UNION ALL SELECT 1 FROM identity_event_subjects s JOIN identity_event_connections c ON c.id=s.connection_id
  WHERE (s.principal_id=$1 OR s.principal_id IN(SELECT sponsor_id FROM access_service_accounts WHERE principal_id=$1))
   AND (NOT s.active OR s.manual_disabled OR NOT c.active OR c.recovery_blocked)
   AND NOT (c.recovery_blocked AND EXISTS(SELECT 1 FROM identity_recovery_fences f WHERE f.principal_id=s.principal_id AND f.reauthorized)) LIMIT 1`,
    [principalId],
  );
  if (blocked.rowCount) throw Error("UNAUTHENTICATED");
}
