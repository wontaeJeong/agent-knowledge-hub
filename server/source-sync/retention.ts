import type { PoolClient } from "pg";
import { z } from "zod";
import type { ProductRow } from "../operations/erasure";
import { sha256 } from "./git";
/** Exact schemas for product checkpoints and permanent, separately retained deletion authority. */
export const sourceSyncSchemas: Record<string, string[]> = {
  source_sync_connections: [
    "workspace_id:text:NO",
    "id:text:NO",
    "configuration_hash:text:NO",
    "repository_hash:text:NO",
    "commit_id:text:YES",
    "data:jsonb:NO",
  ],
  source_sync_files: [
    "workspace_id:text:NO",
    "connection_id:text:NO",
    "path_hash:text:NO",
    "repository_hash:text:NO",
    "external_path_hash:text:NO",
    "data:jsonb:NO",
  ],
  source_sync_retirements: [
    "workspace_id:text:NO",
    "id:text:NO",
    "kind:text:NO",
    "connection_id:text:NO",
    "configuration_hash:text:NO",
    "repository_hash:text:NO",
    "path_hash:text:NO",
    "source_ids:ARRAY:NO",
    "retired_at:timestamp with time zone:NO",
    "approved_by:text:NO",
  ],
};
export const isSourceSyncProductTable = (table: string) =>
  table === "source_sync_files" || table === "source_sync_connections";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const retirement = z
  .object({
    workspace_id: id,
    id: hash,
    kind: z.enum(["path", "connection"]),
    connection_id: id,
    configuration_hash: hash,
    repository_hash: hash,
    path_hash: z.union([hash, z.literal("__all__")]),
    source_ids: z.array(id).max(20000),
    retired_at: z.preprocess(
      (v) => (v instanceof Date ? v.toISOString() : v),
      z.iso.datetime(),
    ),
    approved_by: id,
  })
  .strict()
  .superRefine((r, c) => {
    if (
      (r.kind === "connection") !== (r.path_hash === "__all__") ||
      r.id !== sha256([r.kind, r.repository_hash, r.path_hash].join("\0"))
    )
      c.addIssue({ code: "custom", message: "invalid retirement identity" });
  });
export type SourceSyncRetirement = z.infer<typeof retirement>;
const mapping = z
  .object({
    sourceIds: z.array(id).max(1000),
    currentSourceId: z.union([id, z.literal("")]),
    sha256: hash,
    ceiling: z.array(id).max(100),
    withdrawn: z.boolean(),
  })
  .strict();
export async function assertSourceSyncErasureSupported(
  db: PoolClient,
  _workspaceId: string,
) {
  const columns = (
    await db.query(
      "SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1::text[])",
      [Object.keys(sourceSyncSchemas)],
    )
  ).rows;
  for (const [table, expected] of Object.entries(sourceSyncSchemas)) {
    const actual = columns
      .filter((c) => c.table_name === table)
      .map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`)
      .sort();
    if (!actual.length && columns.length === 0) continue;
    if (JSON.stringify(actual) !== JSON.stringify([...expected].sort()))
      throw Error("ERASURE_SOURCE_SYNC_UNSUPPORTED");
  }
  return columns.length > 0;
}
export async function isSourceSyncConnectionRetired(
  db: PoolClient,
  workspaceId: string,
  connectionId: string,
  repositoryHash: string,
) {
  return !!(
    await db.query(
      "SELECT 1 FROM source_sync_retirements WHERE workspace_id=$1 AND kind='connection' AND (connection_id=$2 OR repository_hash=$3) LIMIT 1",
      [workspaceId, connectionId, repositoryHash],
    )
  ).rowCount;
}
export async function sourceSyncRetiredPathHashes(
  db: PoolClient,
  workspaceId: string,
  repositoryHash: string,
) {
  const rows = (
    await db.query(
      "SELECT path_hash FROM source_sync_retirements WHERE workspace_id=$1 AND repository_hash=$2 AND kind='path' ORDER BY path_hash LIMIT 10001",
      [workspaceId, repositoryHash],
    )
  ).rows;
  if (rows.length > 10000) throw Error("SOURCE_SYNC_LIMIT");
  return rows.map((r) => hash.parse(r.path_hash));
}
export async function assertSourceSyncPathActive(
  db: PoolClient,
  workspaceId: string,
  repositoryHash: string,
  pathHash: string,
) {
  if (
    (
      await db.query(
        "SELECT 1 FROM source_sync_retirements WHERE workspace_id=$1 AND repository_hash=$2 AND (kind='connection' OR path_hash=$3) LIMIT 1",
        [workspaceId, repositoryHash, pathHash],
      )
    ).rowCount
  )
    throw Error("SOURCE_SYNC_RETIRED");
}
async function requireExclusiveGate(db: PoolClient) {
  if (
    !(
      await db.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted AND classid=0 AND objid=822025 AND mode='ExclusiveLock'",
      )
    ).rowCount
  )
    throw Error("SOURCE_SYNC_EXCLUSIVE_GATE_REQUIRED");
}
async function putRetirement(db: PoolClient, record: SourceSyncRetirement) {
  const r = retirement.parse(record);
  await db.query(
    `INSERT INTO source_sync_retirements(workspace_id,id,kind,connection_id,configuration_hash,repository_hash,path_hash,source_ids,retired_at,approved_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
 ON CONFLICT(workspace_id,id) DO UPDATE SET source_ids=ARRAY(SELECT DISTINCT unnest(source_sync_retirements.source_ids||excluded.source_ids)),retired_at=LEAST(source_sync_retirements.retired_at,excluded.retired_at)`,
    [
      r.workspace_id,
      r.id,
      r.kind,
      r.connection_id,
      r.configuration_hash,
      r.repository_hash,
      r.path_hash,
      [...new Set(r.source_ids)],
      r.retired_at,
      r.approved_by,
    ],
  );
}
async function assertMappingIdentity(
  db: PoolClient,
  file: Record<string, unknown>,
  configurationHash: string,
) {
  const d = mapping.parse(file.data);
  if (
    (d.sourceIds.length > 0 && d.currentSourceId !== d.sourceIds.at(-1)) ||
    (!d.sourceIds.length && d.currentSourceId !== "")
  )
    throw Error("SOURCE_SYNC_MAPPING_INVALID");
  for (const sid of d.sourceIds) {
    const raw = (
        await db.query(
          "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
          [file.workspace_id, sid],
        )
      ).rows[0]?.data,
      p = raw?.gitProvenance;
    if (
      !p ||
      p.connectionId !== file.connection_id ||
      p.configurationHash !== configurationHash ||
      p.repositoryHash !== file.repository_hash ||
      p.pathHash !== file.external_path_hash
    )
      throw Error("SOURCE_SYNC_MAPPING_INVALID");
    if (sid === d.currentSourceId && !d.withdrawn) {
      if (
        p.sha256 !== d.sha256 ||
        (
          await db.query(
            "SELECT 1 FROM workflow_source_state WHERE workspace_id=$1 AND source_id=$2 AND state<>'active'",
            [file.workspace_id, sid],
          )
        ).rowCount
      )
        throw Error("SOURCE_SYNC_MAPPING_INVALID");
    }
  }
  return d;
}
/** Invoked only after the existing exclusive gate, preview hash and legal holds have been checked. */
export async function eraseSourceSyncLineage(
  db: PoolClient,
  workspaceId: string,
  selected: ProductRow[],
  entireWorkspace: boolean,
  approvedBy: string,
) {
  await requireExclusiveGate(db);
  if (!(await assertSourceSyncErasureSupported(db, workspaceId))) return;
  const connections = (
    await db.query(
      "SELECT * FROM source_sync_connections WHERE workspace_id=$1 FOR UPDATE",
      [workspaceId],
    )
  ).rows;
  const files = (
    await db.query(
      "SELECT * FROM source_sync_files WHERE workspace_id=$1 FOR UPDATE",
      [workspaceId],
    )
  ).rows;
  const paths = new Map<
    string,
    {
      repository: string;
      path: string;
      connection: string;
      sources: Set<string>;
    }
  >();
  for (const row of selected) {
    if (row.table === "source_sync_files") {
      const file = files.find(
        (f) =>
          f.connection_id === row.data.connection_id &&
          f.path_hash === row.data.path_hash,
      );
      const owner = connections.find(
        (c) =>
          c.id === file?.connection_id &&
          c.repository_hash === file?.repository_hash,
      );
      if (!file || !owner) throw Error("SOURCE_SYNC_MAPPING_INVALID");
      const d = await assertMappingIdentity(db, file, owner.configuration_hash);
      const key =
        String(row.data.repository_hash) +
        "\0" +
        String(row.data.external_path_hash);
      const value = paths.get(key) ?? {
        repository: hash.parse(row.data.repository_hash),
        path: hash.parse(row.data.external_path_hash),
        connection: id.parse(row.data.connection_id),
        sources: new Set<string>(),
      };
      for (const sid of d.sourceIds) value.sources.add(sid);
      paths.set(key, value);
    }
    if (row.table === "sources") {
      const p = (
        row.data.data as {
          gitProvenance?: {
            connectionId: string;
            repositoryHash: string;
            pathHash: string;
          };
        }
      )?.gitProvenance;
      if (p) {
        const key =
          hash.parse(p.repositoryHash) + "\0" + hash.parse(p.pathHash);
        const value = paths.get(key) ?? {
          repository: p.repositoryHash,
          path: p.pathHash,
          connection: id.parse(p.connectionId),
          sources: new Set<string>(),
        };
        value.sources.add(id.parse(row.data.id));
        paths.set(key, value);
      }
    }
  }
  const at = (
    await db.query("SELECT clock_timestamp() AS at")
  ).rows[0].at.toISOString();
  for (const value of paths.values()) {
    const c = connections.find(
      (c) =>
        c.id === value.connection && c.repository_hash === value.repository,
    );
    // A previously retired mapping may already have been removed. Preserve its signed configuration binding.
    const prior = !c
      ? (
          await db.query(
            "SELECT configuration_hash FROM source_sync_retirements WHERE workspace_id=$1 AND repository_hash=$2 AND path_hash=$3",
            [workspaceId, value.repository, value.path],
          )
        ).rows[0]
      : undefined;
    if (!c && !prior) throw Error("SOURCE_SYNC_RECOVERY_MISMATCH");
    await putRetirement(db, {
      workspace_id: workspaceId,
      id: sha256(["path", value.repository, value.path].join("\0")),
      kind: "path",
      connection_id: value.connection,
      configuration_hash: c?.configuration_hash ?? prior.configuration_hash,
      repository_hash: value.repository,
      path_hash: value.path,
      source_ids: [...value.sources],
      retired_at: at,
      approved_by: approvedBy,
    });
  }
  for (const c of connections) {
    if (entireWorkspace) {
      const ids = files
        .filter((f) => f.connection_id === c.id)
        .flatMap((f) => mapping.parse(f.data).sourceIds);
      await putRetirement(db, {
        workspace_id: workspaceId,
        id: sha256(
          ["connection", hash.parse(c.repository_hash), "__all__"].join("\0"),
        ),
        kind: "connection",
        connection_id: id.parse(c.id),
        configuration_hash: hash.parse(c.configuration_hash),
        repository_hash: c.repository_hash,
        path_hash: "__all__",
        source_ids: [...new Set(ids)],
        retired_at: at,
        approved_by: approvedBy,
      });
    } else if (
      selected.some(
        (r) => r.table === "source_sync_connections" && r.data.id === c.id,
      ) ||
      files.some(
        (f) =>
          f.connection_id === c.id &&
          paths.has(f.repository_hash + "\0" + f.external_path_hash),
      )
    ) {
      // Checkpoint clock/commit remain valid evidence for independent paths; private receipts are retired.
      await db.query(
        "UPDATE source_sync_connections SET data=$3 WHERE workspace_id=$1 AND id=$2",
        [
          workspaceId,
          c.id,
          {
            syncedAt: c.data.syncedAt,
            created: [],
            restricted: [],
            withdrawn: [],
            published: false,
            reviewState: "retired-lineage",
          },
        ],
      );
    }
  }
  for (const file of files)
    if (
      entireWorkspace ||
      paths.has(file.repository_hash + "\0" + file.external_path_hash)
    )
      await db.query(
        "DELETE FROM source_sync_files WHERE workspace_id=$1 AND connection_id=$2 AND path_hash=$3",
        [workspaceId, file.connection_id, file.path_hash],
      );
  if (entireWorkspace)
    await db.query(
      "DELETE FROM source_sync_connections WHERE workspace_id=$1",
      [workspaceId],
    );
}
export async function captureSourceSyncRetirements(db: PoolClient) {
  await requireExclusiveGate(db);
  if (!(await assertSourceSyncErasureSupported(db, ""))) return [];
  return z
    .array(retirement)
    .max(10000)
    .parse(
      (
        await db.query(
          "SELECT * FROM source_sync_retirements ORDER BY workspace_id,id",
        )
      ).rows,
    );
}
/** Trusted records must come from the independently signed current recovery ledger, never a caller DTO. */
export async function replaySourceSyncRetirements(
  db: PoolClient,
  records: SourceSyncRetirement[] | undefined,
) {
  await requireExclusiveGate(db);
  if (!(await assertSourceSyncErasureSupported(db, ""))) {
    if (records?.length) throw Error("SOURCE_SYNC_SCHEMA_UPGRADE_REQUIRED");
    return [];
  }
  // Backup checkpoint timestamps are historical state, never current ACL evidence.
  await db.query("UPDATE source_sync_connections SET data=data-'syncedAt'");
  if (!records) {
    if (
      (
        await db.query(
          "SELECT 1 FROM source_sync_connections UNION ALL SELECT 1 FROM source_sync_files UNION ALL SELECT 1 FROM source_sync_retirements LIMIT 1",
        )
      ).rowCount
    )
      throw Error("CURRENT_SOURCE_SYNC_LEDGER_REQUIRED");
    return [] as { workspaceId: string; sourceIds: string[] }[];
  }
  const parsed = z.array(retirement).max(10000).parse(records);
  const affected = new Map<string, Set<string>>();
  for (const record of parsed) {
    if (
      !(
        await db.query("SELECT 1 FROM workspaces WHERE id=$1", [
          record.workspace_id,
        ])
      ).rowCount
    )
      continue;
    const connections = (
      await db.query(
        "SELECT id,configuration_hash,repository_hash FROM source_sync_connections WHERE workspace_id=$1 AND (id=$2 OR repository_hash=$3)",
        [record.workspace_id, record.connection_id, record.repository_hash],
      )
    ).rows;
    const original = connections.find((c) => c.id === record.connection_id);
    if (
      original &&
      (original.configuration_hash !== record.configuration_hash ||
        original.repository_hash !== record.repository_hash)
    )
      throw Error("SOURCE_SYNC_RECOVERY_MISMATCH");
    const files = (
      await db.query(
        "SELECT * FROM source_sync_files WHERE workspace_id=$1 AND repository_hash=$2 AND ($3='__all__' OR external_path_hash=$3)",
        [record.workspace_id, record.repository_hash, record.path_hash],
      )
    ).rows;
    const ids = affected.get(record.workspace_id) ?? new Set<string>();
    for (const sid of record.source_ids) ids.add(sid);
    for (const f of files) {
      const c = connections.find((c) => c.id === f.connection_id);
      if (!c || c.repository_hash !== f.repository_hash)
        throw Error("SOURCE_SYNC_RECOVERY_MISMATCH");
      const d = await assertMappingIdentity(db, f, c.configuration_hash);
      for (const sid of d.sourceIds) {
        const p = (
          await db.query(
            "SELECT data->'gitProvenance' AS p FROM sources WHERE workspace_id=$1 AND id=$2",
            [record.workspace_id, sid],
          )
        ).rows[0]?.p;
        if (
          !p ||
          p.connectionId !== f.connection_id ||
          p.repositoryHash !== f.repository_hash ||
          p.pathHash !== f.external_path_hash
        )
          throw Error("SOURCE_SYNC_RECOVERY_MISMATCH");
        ids.add(sid);
      }
    }
    affected.set(record.workspace_id, ids);
    await putRetirement(db, record);
  }
  return [...affected].map(([workspaceId, sourceIds]) => ({
    workspaceId,
    sourceIds: [...sourceIds],
  }));
}
/** Erasure-only authority for an old immutable revision of the SAME fixed mapping.
 * The explicit current anchor was separately read-authorized and preview-approved by Owner.
 * This never grants read access to withdrawn bytes or crosses a connection/source-policy ceiling. */
export async function mayEraseMappedSourceRevision(
  db: PoolClient,
  workspaceId: string,
  anchorId: string,
  sourceId: string,
) {
  const rows = (
    await db.query(
      "SELECT id,data->'gitProvenance' AS p FROM sources WHERE workspace_id=$1 AND id=ANY($2::text[])",
      [workspaceId, [anchorId, sourceId]],
    )
  ).rows;
  const anchor = rows.find((r) => r.id === anchorId)?.p,
    source = rows.find((r) => r.id === sourceId)?.p;
  if (
    !anchor ||
    !source ||
    anchor.connectionId !== source.connectionId ||
    anchor.repositoryHash !== source.repositoryHash ||
    anchor.pathHash !== source.pathHash
  )
    return false;
  const connection = (
    await db.query(
      "SELECT configuration_hash FROM source_sync_connections WHERE workspace_id=$1 AND id=$2 AND repository_hash=$3",
      [workspaceId, anchor.connectionId, anchor.repositoryHash],
    )
  ).rows[0];
  if (
    !connection ||
    anchor.configurationHash !== connection.configuration_hash ||
    source.configurationHash !== connection.configuration_hash
  )
    return false;
  const maps = (
    await db.query(
      "SELECT * FROM source_sync_files WHERE workspace_id=$1 AND connection_id=$2 AND repository_hash=$3 AND external_path_hash=$4",
      [
        workspaceId,
        anchor.connectionId,
        anchor.repositoryHash,
        anchor.pathHash,
      ],
    )
  ).rows;
  for (const file of maps) {
    const d = await assertMappingIdentity(
      db,
      file,
      connection.configuration_hash,
    );
    if (
      d.sourceIds.includes(anchorId) &&
      d.sourceIds.includes(sourceId) &&
      d.currentSourceId === anchorId
    )
      return true;
  }
  return false;
}
