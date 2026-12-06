import type { PoolClient } from "pg";
import type { Context } from "./service";
import type { Role, State, Page, Source } from "../src/domain/types";
import type { Batch } from "../src/domain/wiki";
import { effectiveAccess } from "./access/index";
import { appendOperationalAudit } from "./operations/service";

export async function membership(db: PoolClient, ctx: Context): Promise<Role> {
  const modern = await db.query(
    "SELECT 1 FROM access_spaces WHERE workspace_id=$1",
    [ctx.workspaceId],
  );
  if (modern.rowCount || ctx.authorization || ctx.credentialId) {
    await ctx.authorization?.assertSession(db);
    const a = await effectiveAccess(db, ctx);
    if (!a.role) throw Error("NOT_FOUND");
    if (a.legacyRole) return a.legacyRole;
    // Compatibility FK rows are not authority. Only the modern engine above can admit this principal.
    await db.query(
      "INSERT INTO memberships VALUES($1,$2,'reader') ON CONFLICT DO NOTHING",
      [ctx.workspaceId, ctx.principalId],
    );
    // Legacy role prechecks describe the space role, never a delegated action bundle.
    // Each managed operation separately authorizes its exact action and credential ceiling.
    return ["maintain", "admin"].includes(a.role)
      ? "reviewer"
      : a.role === "write"
        ? "editor"
        : "reader";
  }
  // Historical service-level fixtures only. No runtime session can enter this branch.
  const r = await db.query(
    "SELECT role FROM memberships WHERE workspace_id=$1 AND principal_id=$2 FOR SHARE",
    [ctx.workspaceId, ctx.principalId],
  );
  if (!r.rowCount || !r.rows[0].role) throw Error("NOT_FOUND");
  return r.rows[0].role;
}
export async function readers(
  db: PoolClient,
  workspace: string,
  kind: string,
  id: string,
  options?: { includeSelfTrash?: boolean },
  lineagePath: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const key = kind + ":" + id;
  if (lineagePath.has(key) || lineagePath.size >= 1000) return [];
  const path = new Set([...lineagePath,key]);
  const r = await db.query(
    "SELECT principal_id FROM resource_readers WHERE workspace_id=$1 AND kind=$2 AND resource_id=$3 FOR SHARE",
    [workspace, kind, id],
  );
  let result: string[] = r.rows.map((r) => r.principal_id);
  const tables = await db.query(
    "SELECT to_regclass('workflow_document_state') AS documents,to_regclass('workflow_source_state') AS sources",
  );
  if (kind === "source") {
    const provenance = (
      await db.query(
        "SELECT data->'gitProvenance' AS p FROM sources WHERE workspace_id=$1 AND id=$2",
        [workspace, id],
      )
    ).rows[0]?.p;
    if (provenance) {
      if(typeof provenance.repositoryHash!=="string"||typeof provenance.pathHash!=="string") return [];
      if((await db.query("SELECT 1 FROM source_sync_retirements WHERE workspace_id=$1 AND repository_hash=$2 AND (kind='connection' OR path_hash=$3) LIMIT 1",[workspace,provenance.repositoryHash,provenance.pathHash])).rowCount)return [];
      const maximum = provenance.freshnessMaxAgeMs;
      if (
        !Number.isSafeInteger(maximum) ||
        maximum < 60000 ||
        maximum > 3600000 ||
        typeof provenance.connectionId !== "string"
      )
        return [];
      const fresh = await db.query(
        "SELECT 1 FROM source_sync_connections WHERE workspace_id=$1 AND id=$2 AND commit_id IS NOT NULL AND data->>'syncedAt' IS NOT NULL AND EXTRACT(EPOCH FROM (clock_timestamp()-(data->>'syncedAt')::timestamptz))*1000 BETWEEN 0 AND $3",
        [workspace, provenance.connectionId, maximum],
      );
      if (!fresh.rowCount) return [];
    }
  }
  if (kind === "source" && tables.rows[0].sources) {
    const s = await db.query(
      "SELECT state FROM workflow_source_state WHERE workspace_id=$1 AND source_id=$2",
      [workspace, id],
    );
    if (s.rowCount && s.rows[0].state !== "active") return [];
  }
  if (kind === "source") {
    const provenance = (await db.query("SELECT data->'manualProvenance' AS provenance FROM sources WHERE workspace_id=$1 AND id=$2",[workspace,id])).rows[0]?.provenance;
    if (provenance) {
      if (!Array.isArray(provenance.sourceIds) || !Array.isArray(provenance.pageIds) || [...provenance.sourceIds,...provenance.pageIds].some(v=>typeof v!=="string")) return [];
      const sources = new Set<string>(provenance.sourceIds), pages = new Set<string>(provenance.pageIds);
      // Include current and historical lineage of influencing pages. New source
      // restrictions must apply even after the immutable manual snapshot was made.
      const pending = [...pages], visited = new Set<string>();
      while (pending.length) {
        const pageId = pending.pop()!;
        if (visited.has(pageId)) continue;
        if (visited.size >= 1000) return [];
        visited.add(pageId);
        const versions = (await db.query("SELECT jsonb_build_object('sourceIds',data->'sourceIds','provenance',data->'provenance') AS data FROM versions WHERE workspace_id=$1 AND page_id=$2",[workspace,pageId])).rows;
        if (!versions.length) return [];
        for (const v of versions) {
          for (const sid of [...(v.data.sourceIds ?? []),...(v.data.provenance?.sourceIds ?? [])]) sources.add(sid);
          for (const pid of v.data.provenance?.pageIds ?? []) { pages.add(pid); pending.push(pid); }
        }
      }
      for (const [dependencyKind,ids] of [["source",sources],["page",pages]] as const)
        for (const dependencyId of ids) {
          const upper = await readers(db,workspace,dependencyKind,dependencyId,undefined,path);
          result = result.filter(who=>upper.includes(who));
        }
    }
  }
  if (kind === "page" && tables.rows[0].documents) {
    const ancestors = await db.query(
      `WITH RECURSIVE chain AS (
      SELECT page_id,parent_id,state,ARRAY[page_id] AS visited FROM workflow_document_state WHERE workspace_id=$1 AND page_id=$2
      UNION ALL SELECT p.page_id,p.parent_id,p.state,c.visited||p.page_id FROM workflow_document_state p JOIN chain c ON p.page_id=c.parent_id
      WHERE p.workspace_id=$1 AND NOT p.page_id=ANY(c.visited)
    ) SELECT * FROM chain`,
      [workspace, id],
    );
    if (
      ancestors.rows.some(
        (p) =>
          (p.state === "trash" &&
            !(options?.includeSelfTrash && p.page_id === id)) ||
          (p.parent_id && p.visited.includes(p.parent_id)),
      )
    )
      return [];
    const parents = new Set<string>(
      ancestors.rows
        .flatMap((p) => [p.page_id, p.parent_id])
        .filter((p) => p && p !== id),
    );
    for (const parentId of parents) {
      const a = await db.query(
        "SELECT principal_id FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id=$2",
        [workspace, parentId],
      );
      result = result.filter((who) =>
        a.rows.some((r) => r.principal_id === who),
      );
      const v = await db.query(
        "SELECT jsonb_build_object('sourceIds',data->'sourceIds','provenance',jsonb_build_object('sourceIds',data->'provenance'->'sourceIds')) AS data FROM versions WHERE workspace_id=$1 AND page_id=$2 ORDER BY number DESC LIMIT 1",
        [workspace, parentId],
      );
      if (!v.rowCount) return [];
      for (const sourceId of new Set<string>([
        ...(v.rows[0].data.sourceIds ?? []),
        ...(v.rows[0].data.provenance?.sourceIds ?? []),
      ])) {
        const upper = await readers(db, workspace, "source", sourceId, undefined, path);
        result = result.filter((who) => upper.includes(who));
      }
    }
  }
  return result;
}
export async function requireRead(
  db: PoolClient,
  ctx: Context,
  kind: string,
  id: string,
) {
  if (!(await readers(db, ctx.workspaceId, kind, id)).includes(ctx.principalId))
    throw Error("NOT_FOUND");
}
export async function addResource(
  db: PoolClient,
  workspace: string,
  kind: string,
  id: string,
  audience: string[],
) {
  await db.query("INSERT INTO resources VALUES($1,$2,$3)", [
    workspace,
    kind,
    id,
  ]);
  for (const principal of audience) {
    await db.query("INSERT INTO resource_readers VALUES($1,$2,$3,$4)", [
      workspace,
      kind,
      id,
      principal,
    ]);
  }
}
export async function audit(
  db: PoolClient,
  ctx: Context,
  operation: string,
  id: string,
) {
  await db.query(
    "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,$2,$3,$4)",
    [ctx.workspaceId, ctx.principalId, operation, id],
  );
  const kind = operation.startsWith("source.")
    ? "source"
    : operation.startsWith("page.")
      ? "page"
      : undefined;
  await appendOperationalAudit(db, ctx, {
    operation,
    ...(kind ? { resource: { kind, id } } : {}),
  });
}

/** Internal canonical state only; never send this aggregate to a client. */
export async function loadState(
  db: PoolClient,
  workspace: string,
  scope?: { pageIds: string[]; sourceIds: string[] },
): Promise<State> {
  const pages = await db.query(
    scope
      ? "SELECT data FROM pages WHERE workspace_id=$1 AND id=ANY($2::text[]) ORDER BY id"
      : "SELECT data FROM pages WHERE workspace_id=$1 ORDER BY id",
    scope ? [workspace, scope.pageIds] : [workspace],
  );
  const versions = await db.query(
    scope
      ? "SELECT page_id,data FROM versions WHERE workspace_id=$1 AND page_id=ANY($2::text[]) ORDER BY number"
      : "SELECT page_id,data FROM versions WHERE workspace_id=$1 ORDER BY number",
    scope ? [workspace, scope.pageIds] : [workspace],
  );
  const scopedSourceIds = scope
    ? [
        ...new Set([
          ...scope.sourceIds,
          ...versions.rows.flatMap((v) =>
            Array.isArray(v.data.sourceIds) ? v.data.sourceIds : [],
          ),
        ]),
      ]
    : undefined;
  if (scopedSourceIds && scopedSourceIds.length > 128)
    throw Error("QUESTION_HISTORY_LIMIT");
  if (scopedSourceIds) {
    const sizes = (
      await db.query(
        "SELECT octet_length(data::text) AS bytes FROM sources WHERE workspace_id=$1 AND id=ANY($2::text[]) LIMIT 129",
        [workspace, scopedSourceIds],
      )
    ).rows as { bytes: number }[];
    if (
      sizes.length > 128 ||
      sizes.some((row) => row.bytes > 262144) ||
      sizes.reduce((sum, row) => sum + row.bytes, 0) > 2097152
    )
      throw Error("QUESTION_HISTORY_LIMIT");
  }
  const sources = await db.query(
    scope
      ? "SELECT data FROM sources WHERE workspace_id=$1 AND id=ANY($2::text[]) ORDER BY id"
      : "SELECT data FROM sources WHERE workspace_id=$1 ORDER BY id",
    scope ? [workspace, scopedSourceIds] : [workspace],
  );
  const batches = scope
    ? { rows: [] }
    : await db.query(
        "SELECT data FROM batches WHERE workspace_id=$1 ORDER BY id",
        [workspace],
      );
  const space = await db.query(
    "SELECT n.kind FROM access_spaces s JOIN access_namespaces n ON n.id=s.namespace_id WHERE s.workspace_id=$1",
    [workspace],
  );
  return {
    ...(space.rows[0]?.kind === "personal"
      ? { serverPersonalSpace: true }
      : {}),
    schemaVersion: 1,
    role: "reviewer",
    pages: pages.rows.map((r) => ({
      ...r.data,
      versions: versions.rows
        .filter((v) => v.page_id === r.data.id)
        .map((v) => v.data),
    })) as Page[],
    sources: sources.rows.map((r) => r.data) as Source[],
    changes: [],
    runs: [],
    audit: [],
    shares: [],
    schedule: { daily: "", weekly: "", enabled: false },
    knowledge: {
      batches: batches.rows.map((r) => r.data) as Batch[],
      answers: [],
      issues: [],
    },
  };
}
