import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { Context } from "../service";
import { authorizeActionDb, effectiveAccess } from "../access/index";
import { fingerprint } from "../provenance";
import { appendOperationalAudit } from "../operations/service";
import { selectErasureRows, type ProductRow } from "../operations/erasure";
import { canonicalGraph, resourceId as id, type Resource } from "./canonical-lineage";
import { attachmentLineageKey } from "./legal-holds";
import { inventory, unknownPrivateReference } from "./inventory";
import { webhookReceiptTable } from "../integrations/webhook-lifecycle";
import { sharedRoomMentions, verifiedSharedRooms, type SharedRoomProofs, type SharedRoomInspection } from "./shared-room-proof";
import { allContentReferences } from "../../scripts/k8s/operations-storage-graph.mjs";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const selectionItem = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("attachment-version"),
      slotId: id,
      revision: z.number().int().positive(),
    })
    .strict(),
  z.object({ kind: z.literal("runtime-answer"), id }).strict(),
  z.object({ kind: z.literal("runtime-job"), id }).strict(),
]);
export const selectionSchema = z
  .object({ selection: z.array(selectionItem).min(1).max(100) })
  .strict()
  .superRefine((d, ctx) => {
    if (
      new Set(d.selection.map((x) => fingerprint(x))).size !==
      d.selection.length
    )
      ctx.addIssue({ code: "custom", message: "DUPLICATE_SELECTION" });
  });
export const planPruningInput=z.object({selection:z.array(selectionItem).min(1).max(100),previewHash:hash,policyRevision:z.number().int().nonnegative()}).strict();
export const reviewPruningInput=z.object({planId:id,previewHash:hash,decision:z.enum(["approve","reject"])}).strict();
export const executePruningInput=z.object({planId:id,previewHash:hash}).strict();
type Selection = z.infer<typeof selectionItem>;
type Candidate = {
  selection: Selection;
  eligible: boolean;
  reasons: string[];
  ownerId: string;
  resource?: Resource;
  blobId?: string;
  contentHash?: string;
  artifactId: string;
  identityHash?: string;
  lineage: Resource[];
  retainedBy: { table: string; id: string }[];
};
const opaqueTables = new Set([
  "board_posts",
  "board_comments",
  "question_turns",
  "question_feedback",
  "question_feedback_work",
  "agent_outcomes",
  "agent_personal_pages",
  "agent_personal_revisions",
  "agent_requests",
  "imports",
]);
function targetRow(r: ProductRow, s: Selection) {
  return s.kind === "attachment-version"
    ? r.table === "storage_attachment_versions" &&
        r.data.slot_id === s.slotId &&
        Number(r.data.revision) === s.revision
    : r.table ===
        (s.kind === "runtime-answer" ? "runtime_answers" : "runtime_jobs") &&
        r.data.id === s.id;
}
/** Bodies remain inside PostgreSQL. IDs in private bodies are conservatively treated as references. */
async function hasPrivateMention(
  db: PoolClient, rows: ProductRow[], tokens: string[], excluded: Set<ProductRow>, gitSources: string[],
) {
  const locatorsByTable = new Map<string, string[]>();
  for (const row of rows) {
    // Webhook receipts participate through their public source/job binding.
    // Reading these rows as JSON would also inspect private connector fields.
    if (row.table === webhookReceiptTable || excluded.has(row)) continue;
    const locators = locatorsByTable.get(row.table);
    if (locators) locators.push(row.locator);
    else locatorsByTable.set(row.table, [row.locator]);
  }
  for (const [table, locators] of locatorsByTable) {
    const content = table === "sources"
      ? "CASE WHEN t.id=ANY($3::text[]) THEN jsonb_set(to_jsonb(t),'{data}',t.data - ARRAY['gitProvenance','title']) ELSE to_jsonb(t) END"
      : "to_jsonb(t)";
    const found = await db.query(
      `SELECT 1 FROM "${table}" t WHERE t.ctid::text=ANY($1::text[])
       AND EXISTS(SELECT 1 FROM unnest($2::text[]) token WHERE position(token in (${content})::text)>0)
       LIMIT 1`,
      table === "sources" ? [locators, tokens, gitSources] : [locators, tokens],
    );
    if (found.rowCount) return true;
  }
  return false;
}
/** Hash the entire typed record in PostgreSQL without materializing private content. */
async function runtimeIdentity(
  db: PoolClient,
  workspaceId: string,
  s: Exclude<Selection, { kind: "attachment-version" }>,
) {
  const table =
    s.kind === "runtime-answer" ? "runtime_answers" : "runtime_jobs";
  const canonical =
    s.kind === "runtime-job"
      ? "to_jsonb(t) || jsonb_build_object('created_at',t.created_at AT TIME ZONE 'UTC','finished_at',t.finished_at AT TIME ZONE 'UTC')"
      : "to_jsonb(t)";
  return (
    await db.query(
      `SELECT encode(sha256(convert_to((${canonical})::text,'UTF8')),'hex') AS hash FROM "${table}" t WHERE workspace_id=$1 AND id=$2`,
      [workspaceId, s.id],
    )
  ).rows[0]?.hash as string | undefined;
}
async function currentPolicy(db: PoolClient, workspaceId: string) {
  const r = (
    await db.query(
      "SELECT revision,policy FROM content_retention_policies WHERE workspace_id=$1",
      [workspaceId],
    )
  ).rows[0];
  return r ?? { revision: 0, policy: null };
}
async function assertAccess(
  db: PoolClient,
  ctx: Context,
  c: Pick<Candidate, "lineage">,
) {
  for (const r of c.lineage) {
    await authorizeActionDb(db, ctx, "knowledge.read", r);
    if (r.kind === "page")
      for (const v of (
        await db.query(
          "SELECT number FROM versions WHERE workspace_id=$1 AND page_id=$2",
          [ctx.workspaceId, r.id],
        )
      ).rows)
        await authorizeActionDb(db, ctx, "knowledge.read", {
          ...r,
          version: v.number,
        });
  }
}
// Use one projection for owner discovery, explicit administrative review, and
// signed replay. Only resource identifiers and the original JSON type leave SQL.
const answerMetadata = `
  data->'at' AS retained_at,
  (NOT (data ? 'requestAuthorizationPending') OR data->'requestAuthorizationPending'='false'::jsonb) AS authorized,
  jsonb_typeof(data->'citations') AS citation_type,
  jsonb_build_object(
    'pageIds', data->'inputEnvelope'->'pageIds',
    'sourceIds', data->'inputEnvelope'->'sourceIds',
    'citations', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'pageId', c->'pageId', 'version', c->'version')), '[]'::jsonb)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(data->'citations')='array'
        THEN data->'citations' ELSE '[]'::jsonb END) c)
  ) AS lineage`;
const answerLineage = z.object({
  pageIds: z.array(id),
  sourceIds: z.array(id),
  citations: z.array(
    z.object({ pageId: id, version: z.number().int().positive() }),
  ),
});
async function verifiedAnswerLineage(
  db: PoolClient,
  ctx: Context,
  row: { citation_type: unknown; authorized: unknown; lineage: unknown },
  recovery: boolean,
): Promise<Resource[] | undefined> {
  const parsed = answerLineage.safeParse(row.lineage);
  if (
    row.citation_type !== "array" ||
    row.authorized !== true ||
    !parsed.success
  )
    return undefined;
  const { citations, pageIds, sourceIds } = parsed.data;
  const missing = await db.query(
    `
    SELECT 1 FROM unnest($2::text[]) p(id) WHERE NOT EXISTS (
      SELECT 1 FROM pages WHERE workspace_id=$1 AND id=p.id)
    UNION ALL
    SELECT 1 FROM unnest($3::text[]) s(id) WHERE NOT EXISTS (
      SELECT 1 FROM sources WHERE workspace_id=$1 AND id=s.id)
    LIMIT 1`,
    [ctx.workspaceId, pageIds, sourceIds],
  );
  if (missing.rowCount) return undefined;
  for (const citation of citations) {
    const found = await db.query(
      "SELECT 1 FROM versions WHERE workspace_id=$1 AND page_id=$2 AND number=$3",
      [ctx.workspaceId, citation.pageId, citation.version],
    );
    if (!found.rowCount) return undefined;
    if (!recovery)
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "page",
        id: citation.pageId,
        version: citation.version,
      });
  }
  const pages = new Set([...pageIds, ...citations.map((c) => c.pageId)]);
  return [
    ...Array.from(pages, (id) => ({ kind: "page" as const, id })),
    ...sourceIds.map((id) => ({ kind: "source" as const, id })),
  ];
}
export async function readableAnswerIds(db: PoolClient, ctx: Context, rows: ProductRow[], graph = canonicalGraph(rows)) {
  const visible = new Set<string>();
  const answers = await db.query(
    `SELECT id,${answerMetadata} FROM runtime_answers WHERE workspace_id=$1 AND principal_id=$2`,
    [ctx.workspaceId, ctx.principalId],
  );
  for (const answer of answers.rows) {
    try {
      const lineage = await verifiedAnswerLineage(db, ctx, answer, false);
      if (!lineage) continue;
      const complete = graph.closure(lineage);
      if (!complete) continue;
      await assertAccess(db, ctx, { lineage: complete });
      visible.add(answer.id);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["NOT_FOUND", "FORBIDDEN"].includes(error.message)
      )
        throw error;
    }
  }
  return visible;
}
async function readableCanonicalRows(
  db: PoolClient, ctx: Context, rows: ProductRow[],
  graph: ReturnType<typeof canonicalGraph>, recovery: boolean,
) {
  const {nodes, closure} = graph;
  const authorized = new Set<string>();
  for (const [key, node] of nodes) {
    if (!closure([node.resource])) continue;
    // Signed recovery is not an operator read. Its existing internal reference
    // check still scans canonical content and enforces holds/identity/CAS, with
    // no preview DTO exposed and no manufactured reader grants. Unknown private
    // classes remain opaque even in recovery.
    if (recovery) {
      authorized.add(key);
      continue;
    }
    try {
      await assertAccess(db, ctx, { lineage: [node.resource] });
      authorized.add(key);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["NOT_FOUND", "FORBIDDEN"].includes(error.message)
      )
        throw error;
    }
  }
  const readable = (key: string) => {
    const resource = nodes.get(key)?.resource;
    const lineage = resource && closure([resource]);
    return (
      lineage !== undefined && lineage.every(r => authorized.has(`${r.kind}:${r.id}`))
    );
  };
  return new Set(
    rows.filter((row) => {
      if (row.table === "sources") return readable(`source:${row.data.id}`);
      if (row.table === "pages") return readable(`page:${row.data.id}`);
      if (row.table === "versions") return readable(`page:${row.data.page_id}`);
      // Private filenames follow the same current resource ceiling as downloads.
      if (row.table === "storage_blobs")
        return readable(`${row.data.parent_kind}:${row.data.parent_id}`);
      return false;
    }),
  );
}
// Only fixed object properties are structural. Keys in identifier maps are
// values in the product contract. An unclassified shape stays opaque.
const slotContentShapes = {
  sources: {
    objects: {
      "": ["id","title","tool","project","content","scope","verification","createdAt","processed","targetPageId","authorPrincipalId","projectVerified","collection","external","manualProvenance","manualDisclosureId","manualRevision","importId","importOwnerId","importRunId","importRecordKeys","importWithdrawn"],
      manualProvenance: ["sourceIds","pageIds"],
      collection: ["format","kind","omitted"],
      external: ["id","version","sessionId"],
    },
    arrays: ["manualProvenance.sourceIds","manualProvenance.pageIds","importRecordKeys"],
    maps: ["collection.omitted"], numbers: ["manualRevision","external.version"],
    booleans: ["processed","projectVerified","importWithdrawn"],
  },
  pages: {
    objects: {
      "": ["id","title","summary","category","scope","status","owner","tags","favorite","reused","links","verifiedAt","facts"],
      "facts[]": ["key","context","value","sourceId","quote"],
    },
    arrays: ["tags","links","facts"], maps: [], numbers: ["reused"], booleans: ["favorite"],
  },
  workflow_shared_rooms: {
    objects: { "": ["content"] }, arrays: [], maps: [], numbers: [], booleans: [],
  },
  versions: {
    objects: {
      "": ["id","number","content","author","reason","at","sourceIds","pageIds","linkReferences","batchId","proposedBy","publishedBy","responsibleUserId","producer","provenance","dependencyVersions"],
      "linkReferences[]": ["targetPageId","label","sourceBlockId"],
      producer: ["kind","principalId","provider","model"],
      provenance: ["sourceIds","pageIds"],
    },
    arrays: ["sourceIds","pageIds","linkReferences","provenance.sourceIds","provenance.pageIds"],
    maps: ["dependencyVersions"], numbers: ["number"], booleans: [],
  },
} as const;

// Preserve relational privacy during signed replay as well as interactive
// review. Inspect possible link destinations, never surrounding prose/labels.
// Allow a continued destination within the same Markdown block/blockquote.
const markdownDestination = String.raw`\](?:\(|:)[[:blank:]]*(?:(?:\r\n?|\n)[[:blank:]]*(?:>[[:blank:]]*)*)?(?:<([^>\r\n]*)|([^[:space:]<>]+))`;
const automaticUrl = String.raw`(?:^|[^A-Za-z0-9_])((?:https?://|www[.])[^[:space:]<>"']+)`;
const ambiguousDestination = String.raw`[\\]|&(#[xX]?[[:xdigit:]]|[A-Za-z][A-Za-z0-9]*([^A-Za-z0-9=]|$))`;

/** Inspect current-readable canonical values inside PostgreSQL once per set of
 * slots. Include historical versions. Private content and arbitrary map keys
 * never leave the database; only requested slot IDs may be returned. */
async function canonicalSlotBlockers(db: PoolClient, workspaceId: string, readable: Set<ProductRow>, slotIds: string[], gitSources: string[]) {
  const blocked = new Set<string>();
  if (!slotIds.length) return blocked;
  for (const [table, shape] of Object.entries(slotContentShapes)) {
    const locators = [...readable].filter(r => r.table === table).map(r => r.locator);
    if (!locators.length) continue;
    const content = table === "sources"
      ? "CASE WHEN t.id=ANY($8::text[]) THEN t.data - ARRAY['gitProvenance','title'] ELSE t.data END"
      : table === "workflow_shared_rooms"
        ? "jsonb_build_object('content',t.data->'content')"
        : "t.data";
    const parameters = [workspaceId,locators,JSON.stringify(shape),slotIds,ambiguousDestination,markdownDestination,automaticUrl];
    if (table === "sources") parameters.push(gitSources);
    const found = await db.query<{ slot: string }>(`
      WITH RECURSIVE nodes(path, value) AS (
        SELECT ''::text, ${content} FROM "${table}" t WHERE t.workspace_id=$1 AND t.ctid::text=ANY($2::text[])
        UNION ALL
        SELECT child.path, child.value FROM nodes n CROSS JOIN LATERAL (
          SELECT concat_ws('.',nullif(n.path,''),e.key), e.value FROM jsonb_each(
            CASE WHEN $3::jsonb->'objects' ? n.path AND jsonb_typeof(n.value)='object' THEN n.value ELSE '{}'::jsonb END) e
          UNION ALL
          SELECT n.path || '[]', e.value FROM jsonb_array_elements(
            CASE WHEN $3::jsonb->'arrays' ? n.path AND jsonb_typeof(n.value)='array' THEN n.value ELSE '[]'::jsonb END) e
        ) child(path,value)
      ), opaque AS (
        SELECT 1 FROM nodes n WHERE CASE
          WHEN n.value='null'::jsonb AND n.path<>'' THEN false
          WHEN $3::jsonb->'objects' ? n.path THEN jsonb_typeof(n.value)<>'object' OR EXISTS (
            SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(n.value)='object' THEN n.value ELSE '{}'::jsonb END) k
            WHERE NOT ($3::jsonb->'objects'->n.path ? k))
          WHEN $3::jsonb->'arrays' ? n.path THEN jsonb_typeof(n.value)<>'array'
          WHEN $3::jsonb->'maps' ? n.path THEN jsonb_typeof(n.value)<>'object' OR EXISTS (
            SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(n.value)='object' THEN n.value ELSE '{}'::jsonb END) e
            WHERE jsonb_typeof(e.value)<>'number')
          WHEN $3::jsonb->'numbers' ? n.path THEN jsonb_typeof(n.value)<>'number'
          WHEN $3::jsonb->'booleans' ? n.path THEN jsonb_typeof(n.value)<>'boolean'
          ELSE jsonb_typeof(n.value)<>'string' END
      ), strings AS (
        SELECT value #>> '{}' AS text FROM nodes WHERE jsonb_typeof(value)='string'
        UNION ALL
        SELECT k FROM nodes n CROSS JOIN LATERAL jsonb_object_keys(
          CASE WHEN $3::jsonb->'maps' ? n.path AND jsonb_typeof(n.value)='object' THEN n.value ELSE '{}'::jsonb END) k
      ), ambiguous_strings AS (
        SELECT text FROM strings WHERE text ~ $5
      ), destinations AS (
        SELECT m[1] AS angle_destination,m[2] AS bare_destination FROM ambiguous_strings
          CROSS JOIN LATERAL regexp_matches(text,$6,'g') m
        UNION ALL
        SELECT NULL,m[1] FROM ambiguous_strings CROSS JOIN LATERAL regexp_matches(text,$7,'gi') m
      ), addresses AS (
        SELECT COALESCE(angle_destination, CASE WHEN position('(' in bare_destination)>0
          THEN bare_destination ELSE split_part(bare_destination,')',1) END) AS address FROM destinations
      ), paths AS (
        -- Only the path can route to an attachment. A literal ? starts the
        -- query. Keep &#... intact because its # is part of a character
        -- reference in a potentially transformed path, not a URL fragment.
        SELECT regexp_replace(regexp_replace(split_part(address,'?',1),'(?<!&)#.*$',''),
          '^(https?://|//|www[.])[A-Za-z0-9.:-]+(?=/|$)','','i') AS path FROM addresses
      )
      SELECT slot FROM unnest($4::text[]) slot WHERE EXISTS(SELECT 1 FROM opaque)
        OR EXISTS(SELECT 1 FROM paths WHERE path ~ $5)
        OR EXISTS(SELECT 1 FROM strings WHERE text ~ ('(^|[^A-Za-z0-9_-])_{0,3}' || slot || '_{0,3}([^A-Za-z0-9_-]|$)'))`,
      parameters,
    );
    for (const {slot} of found.rows) blocked.add(slot);
  }
  return blocked;
}

/** Recognize only the connector's generated, single-source success receipt.
 * Keep caller-chosen idempotency keys and result JSON in PostgreSQL. The key
 * identifies a retry; the only product binding in this envelope is the source.
 * Additional columns, keys or bindings must remain opaque until classified. */
async function registeredSourceReceipts(
  db: PoolClient, workspaceId: string, readable: Set<ProductRow>,
) {
  const readableIds = [...readable]
    .filter(row => row.table === "sources")
    .map(row => String(row.data.id));
  const result = await db.query<{ locator: string; source_id: string }>(
    `SELECT a.ctid::text AS locator, s.id AS source_id
     FROM agent_requests a JOIN sources s ON s.workspace_id=a.workspace_id
       AND s.id=a.result->>'source_id'
     WHERE a.workspace_id=$1 AND s.id=ANY($2::text[])
       AND a.operation='artifact' AND a.key ~ '^[a-zA-Z0-9_-]{1,100}$'
       AND a.fingerprint ~ '^[a-f0-9]{64}$'
       AND (to_jsonb(a) - ARRAY['workspace_id','principal_id','operation','key',
                                'fingerprint','result','resources','created_at'])='{}'::jsonb
       AND EXISTS(SELECT 1 FROM audit e WHERE e.workspace_id=a.workspace_id
           AND e.operation='source.register' AND e.principal_id=a.principal_id AND e.resource_id=s.id)
       AND s.data->>'id'=s.id AND s.data->>'tool'='local-selected-file'
       AND s.id='artifact-' || left(encode(sha256(convert_to(
         concat('[',to_json(a.workspace_id),',',to_json(a.principal_id),',',to_json(a.key),']'),
         'UTF8')), 'hex'),48)
       AND a.result=jsonb_build_object('schemaVersion','1.0','source_id',s.id,
                                      'status','registered','published',false)
       AND a.resources=jsonb_build_array(jsonb_build_object('kind','source','id',s.id))`,
    [workspaceId, readableIds],
  );
  return new Map(result.rows.map(r => [r.locator, r.source_id]));
}
// Sync rows contain typed Git identity and ACL evidence. They are not document
// text. Only classify a file after its mapping and its actual readable source
// agree in this graph snapshot. Unclassified rows remain anonymous blockers.
const gitOid = z.string().regex(/^[a-f0-9]{40}$/);
const gitSourceId = z.string().regex(/^git-[a-f0-9]{64}$/);
const gitCheckpoint = z
  .object({
    connectionId: id,
    commit: gitOid,
    syncedAt: z.iso.datetime().optional(),
    retiredPathsSkipped: z.number().int().nonnegative(),
    activePaths: z.number().int().nonnegative(),
    observedPaths: z.number().int().nonnegative(),
    status: z.enum(["review-required", "unchanged"]),
    created: z.array(gitSourceId),
    withdrawn: z.array(gitSourceId),
    restricted: z.array(gitSourceId),
    published: z.literal(false),
    reviewState: z.enum([
      "human-ingest-and-review-required",
      "withdrawn-context-requires-human-review",
      "unchanged",
    ]),
  })
  .strict();
const gitMapping = z
  .object({
    currentSourceId: gitSourceId,
    sourceIds: z.array(gitSourceId).length(1),
    sha256: hash,
    ceiling: z.array(id).min(1).max(100),
    withdrawn: z.literal(false),
  })
  .strict();
async function verifiedGitRows(
  db: PoolClient,
  ctx: Context,
  rows: ProductRow[],
  readable: Set<ProductRow>,
  recovery: boolean,
) {
  const claimed = new Set(
    (
      await db.query<{ id: string }>(
        `
    SELECT id FROM sources WHERE workspace_id=$1 AND (data ? 'gitProvenance'
      OR (data->>'tool'='git' AND id ~ '^git-[a-f0-9]{64}$'))`,
        [ctx.workspaceId],
      )
    ).rows.map((r) => r.id),
  );
  const metadata = new Set<ProductRow>(),
    sources = new Set<string>();
  const checkpointSources = new Map<ProductRow, string[]>();
  const connections = new Map<string, ProductRow>();
  const readableSources = new Set(
    [...readable].filter((r) => r.table === "sources").map((r) => r.data.id),
  );
  for (const row of rows) {
    if (row.table !== "source_sync_connections") continue;
    const c = row.data;
    if (
      !id.safeParse(c.id).success ||
      !hash.safeParse(c.configuration_hash).success ||
      !hash.safeParse(c.repository_hash).success
    )
      continue;
    if (c.commit_id === null && JSON.stringify(c.data) === "{}") {
      metadata.add(row);
      continue;
    }
    const checkpoint = gitCheckpoint.safeParse(c.data);
    if (
      !checkpoint.success ||
      checkpoint.data.commit !== c.commit_id ||
      checkpoint.data.connectionId !== c.id ||
      (!recovery && !checkpoint.data.syncedAt)
    )
      continue;
    connections.set(String(c.id), row);
    checkpointSources.set(row, [
      ...checkpoint.data.created,
      ...checkpoint.data.withdrawn,
      ...checkpoint.data.restricted,
    ]);
  }
  const files = new Map<string, ProductRow>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (row.table !== "source_sync_files") continue;
    const file = row.data,
      connection = connections.get(String(file.connection_id));
    const parsed = gitMapping.safeParse(file.data);
    if (
      !connection ||
      !parsed.success ||
      file.repository_hash !== connection.data.repository_hash
    )
      continue;
    const m = parsed.data;
    if (
      m.sourceIds[0] !== m.currentSourceId ||
      !readableSources.has(m.currentSourceId) ||
      (!recovery && !m.ceiling.includes(ctx.principalId))
    )
      continue;
    if (files.has(m.currentSourceId)) duplicates.add(m.currentSourceId);
    files.set(m.currentSourceId, row);
  }
  for (const duplicate of duplicates) files.delete(duplicate);

  // Verify deterministic identities against the original UTF-8 bytes. All
  // paths, body text and private provenance stay in PostgreSQL. Current HEAD
  // can advance while an unchanged file retains its original commit and ID.
  const matched = files.size
    ? await db.query<{ id: string }>(
        `
    SELECT s.id FROM sources s CROSS JOIN LATERAL (SELECT s.data->'gitProvenance' AS p) g
    JOIN source_sync_files f ON f.workspace_id=s.workspace_id AND f.connection_id=p->>'connectionId'
      AND f.data->>'currentSourceId'=s.id
    JOIN source_sync_connections c ON c.workspace_id=f.workspace_id AND c.id=f.connection_id
    WHERE s.workspace_id=$1 AND s.id=ANY($2::text[])
      AND s.data->>'id'=s.id AND s.data->>'tool'='git' AND s.data->'title'=p->'path'
      AND (s.data - ARRAY['id','title','content','tool','project','scope','verification','createdAt','processed','targetPageId','gitProvenance'])='{}'::jsonb
      AND jsonb_typeof(s.data->'project')='string' AND s.data->>'scope' IN ('private','team')
      AND jsonb_typeof(s.data->'verification')='string' AND jsonb_typeof(s.data->'createdAt')='string'
      AND jsonb_typeof(s.data->'processed')='boolean' AND s.data->>'targetPageId' ~ '^[a-zA-Z0-9_-]{1,100}$'
      AND jsonb_typeof(s.data->'content')='string'
      AND p=jsonb_build_object('connectionId',c.id,'repositoryHash',c.repository_hash,
        'configurationHash',c.configuration_hash,'pathHash',f.external_path_hash,
        'commit',p->>'commit','ref',p->>'ref','path',p->>'path','blob',p->>'blob',
        'sha256',f.data->>'sha256','freshnessMaxAgeMs',p->'freshnessMaxAgeMs')
      AND p->>'commit' ~ '^[a-f0-9]{40}$' AND p->>'blob' ~ '^[a-f0-9]{40}$'
      AND p->>'ref' ~ '^refs/heads/[a-zA-Z0-9_/-]+$' AND length(p->>'path') BETWEEN 1 AND 300 AND p->>'path' ~ '^[a-zA-Z0-9_./-]+$'
      AND NOT (regexp_split_to_array(lower(p->>'path'),'/') && ARRAY['','.','..','.git'])
      AND jsonb_typeof(p->'freshnessMaxAgeMs')='number'
      AND (p->'freshnessMaxAgeMs') BETWEEN '60000'::jsonb AND '3600000'::jsonb
      AND (p->>'freshnessMaxAgeMs') ~ '^[0-9]+$'
      AND f.data->>'sha256'=encode(sha256(convert_to(s.data->>'content','UTF8')),'hex')
      AND f.external_path_hash=encode(sha256(convert_to(p->>'path','UTF8')),'hex')
      AND f.path_hash=encode(sha256(convert_to(c.id,'UTF8') || decode('00','hex')
        || convert_to(p->>'path','UTF8')),'hex')
      AND s.id='git-'||encode(sha256(convert_to(c.id,'UTF8') || decode('00','hex')
        || convert_to(p->>'path','UTF8') || decode('00','hex') || convert_to(p->>'commit','UTF8')
        || decode('00','hex') || convert_to(f.data->>'sha256','UTF8')),'hex')
      AND NOT EXISTS (SELECT 1 FROM source_sync_retirements r WHERE r.workspace_id=s.workspace_id
        AND r.repository_hash=f.repository_hash AND (r.kind='connection' OR r.path_hash=f.external_path_hash))
      AND NOT EXISTS (SELECT 1 FROM workflow_source_state x WHERE x.workspace_id=s.workspace_id
        AND x.source_id=s.id AND x.state<>'active')`,
        [ctx.workspaceId, [...files.keys()]],
      )
    : { rows: [] };
  for (const { id } of matched.rows) {
    metadata.add(files.get(id)!);
    sources.add(id);
  }
  for (const [checkpoint, ids] of checkpointSources) {
    if (
      ids.every(
        (id) =>
          sources.has(id) &&
          files.get(id)?.data.connection_id === checkpoint.data.id,
      )
    )
      metadata.add(checkpoint);
  }
  const unknown = new Set(
    rows.filter(
      (row) =>
        row.table === "sources" &&
        claimed.has(String(row.data.id)) &&
        !sources.has(String(row.data.id)),
    ),
  );
  return { metadata, sources, unknown };
}

const webhookReceiptProjection = z.object({
  id: z.string().uuid(), source_id: id, job_id: id.nullable(),
}).strict();
const webhookIngestProjection = z.object({
  sourceIds: z.array(id).min(1).max(200), pageIds: z.array(id).max(200),
}).strict();

/** A receipt binds only its source and ingest job. An unbound or unresolved
 * enqueue remains uncertain irrespective of the private receipt contents. */
export function verifiedWebhookBindings(
  rows: ProductRow[], workspaceId: string, readable: Set<ProductRow>,
) {
  const bindings = new Map<string, {sourceId: string; jobId: string}>();
  const receipts = rows.filter(row => row.table === webhookReceiptTable);
  if (!receipts.length) return bindings;
  const sources = new Set<string>();
  const jobs = new Map<string, ProductRow>();
  const projectedSource = z.object({id});
  for (const row of rows) {
    if (row.data.workspace_id !== workspaceId) continue;
    if (row.table === "durable_jobs") jobs.set(String(row.data.id), row);
    if (row.table !== "sources" || !readable.has(row)) continue;
    const parsed = projectedSource.safeParse(row.data.data);
    if (parsed.success && parsed.data.id === row.data.id) sources.add(parsed.data.id);
  }
  for (const row of receipts) {
    const receipt = webhookReceiptProjection.safeParse(row.data);
    if (!receipt.success || !receipt.data.job_id || !sources.has(receipt.data.source_id)) continue;
    const job = jobs.get(receipt.data.job_id);
    if (job?.data.kind !== "ingest") continue;
    // An ingest envelope can also include other visible sources and pages.
    const input = webhookIngestProjection.safeParse(job.data.input);
    if (input.success && input.data.sourceIds.includes(receipt.data.source_id)) {
      bindings.set(row.locator, {sourceId: receipt.data.source_id, jobId: receipt.data.job_id});
    }
  }
  return bindings;
}
/** Only currently readable attachment parents may justify room inspection for
 * a list. Stop conservatively after 100 candidates; later visible attachments
 * stay opaque until a narrower request proves them. */
export async function hasReadableAttachmentForList(db:PoolClient,ctx:Context) {
  const table=(await db.query("SELECT to_regclass('public.storage_attachment_versions') AS name")).rows[0]?.name;
  if(!table)return true; // The normal inventory handles schema drift fail-closed.
  const rows=(await db.query(`SELECT DISTINCT s.parent_kind,s.parent_id FROM storage_attachment_versions v
    JOIN storage_attachment_slots s ON s.workspace_id=v.workspace_id AND s.id=v.slot_id
    JOIN resource_readers r ON r.workspace_id=s.workspace_id AND r.kind=s.parent_kind AND r.resource_id=s.parent_id AND r.principal_id=$2
    WHERE v.workspace_id=$1 ORDER BY s.parent_kind,s.parent_id LIMIT 100`,[ctx.workspaceId,ctx.principalId])).rows;
  if(!rows.length)return false;
  // Match the final projection: direct parent access is insufficient if any
  // historical link, exact-version dependency or ancestor is no longer
  // readable. The inventory contains only its established safe projections.
  const graph=canonicalGraph((await inventory(db,ctx.workspaceId)).filter(r=>r.table!=="content_retention_plans"));
  for(const row of rows) {
    const kind=z.enum(["source","page"]).safeParse(row.parent_kind),parent=id.safeParse(row.parent_id);
    if(!kind.success||!parent.success)continue;
    const lineage=graph.closure([{kind:kind.data,id:parent.data}]);
    if(!lineage)continue;
    try {await assertAccess(db,ctx,{lineage});return true;}
    catch(error){if(!(error instanceof Error)||!["NOT_FOUND","FORBIDDEN"].includes(error.message))throw error;}
  }
  return false;
}

/** Capture only states visible to this actor while the existing exclusive
 * transaction is held. Worker evaluation happens after this transaction. */
export async function captureSharedRoomInspections(db:PoolClient,ctx:Context) {
  const rows=(await inventory(db,ctx.workspaceId)).filter(r=>r.table!=="content_retention_plans");
  if(!rows.some(r=>r.table==="workflow_shared_rooms")||!rows.some(r=>r.table==="storage_attachment_versions"))return [];
  const canonical=canonicalGraph(rows);
  const readable=await readableCanonicalRows(db,ctx,rows,canonical,false);
  const items:SharedRoomInspection[]=[];
  await verifiedSharedRooms(db,ctx,rows,readable,canonical,false,undefined,items);
  return items;
}
async function pruningGraph(db: PoolClient, ctx: Context, recovery = false, needRooms = true, proofs?:SharedRoomProofs) {
  const rows = (await inventory(db, ctx.workspaceId)).filter(
      (r) => r.table !== "content_retention_plans",
    ),
    // Physical purge checks global CAS references under its exclusive gate.
    // Logical retirement and its approval are bound to the selected space.
    storage = await allContentReferences(db, ctx.workspaceId);
  const policy = await currentPolicy(db, ctx.workspaceId),
    holds = (
      await db.query(
        "SELECT * FROM operations_legal_holds WHERE workspace_id=$1 AND active ORDER BY id",
        [ctx.workspaceId],
      )
    ).rows;
  const classHolds = (
    await db.query(
      "SELECT content_class FROM content_retention_holds WHERE workspace_id=$1 ORDER BY content_class",
      [ctx.workspaceId],
    )
  ).rows;
  const shares = (
    await db.query(
      "SELECT * FROM access_shares WHERE workspace_id=$1 ORDER BY id",
      [ctx.workspaceId],
    )
  ).rows;
  const acl = (
    await db.query(
      "SELECT * FROM resource_readers WHERE workspace_id=$1 ORDER BY kind,resource_id,principal_id",
      [ctx.workspaceId],
    )
  ).rows;
  const accessPolicy = (
    await db.query("SELECT * FROM access_spaces WHERE workspace_id=$1", [
      ctx.workspaceId,
    ])
  ).rows;
  // Current source authorization casts this field to timestamptz. Validate
  // both the connector format and the database input domain without casting.
  // For example, ISO 8601 permits a year zero, but timestamptz does not.
  let hasGitTimestamp = false;
  for (const row of rows) {
    if (row.table !== "source_sync_connections") continue;
    const checkpoint = row.data.data;
    if (checkpoint && typeof checkpoint === "object" && "syncedAt" in checkpoint) {
      hasGitTimestamp = true;
      if (!z.iso.datetime().safeParse(checkpoint.syncedAt).success)
        throw Error("RETENTION_GRAPH_UNSUPPORTED");
    }
  }
  if (hasGitTimestamp) {
    const invalid = await db.query(
      `SELECT 1 FROM source_sync_connections WHERE workspace_id=$1 AND data ? 'syncedAt'
       AND NOT pg_catalog.pg_input_is_valid(data->>'syncedAt','timestamp with time zone') LIMIT 1`,
      [ctx.workspaceId],
    );
    if (invalid.rowCount) throw Error("RETENTION_GRAPH_UNSUPPORTED");
  }
  const canonical = canonicalGraph(rows);
  const readableCanonical = await readableCanonicalRows(db, ctx, rows, canonical, recovery);
  const readableStorageParents = new Set<string>();
  for (const row of readableCanonical) {
    if (row.table === "pages") readableStorageParents.add(`page:${row.data.id}`);
    if (row.table === "sources") readableStorageParents.add(`source:${row.data.id}`);
  }
  const readableStorage = storage.filter(ref =>
    ref.owner_kind === "resource" && readableStorageParents.has(`${ref.parent_kind}:${ref.owner_id}`),
  );
  const git = await verifiedGitRows(db, ctx, rows, readableCanonical, recovery);
  const sharedRooms = needRooms && rows.some(r=>r.table==="storage_attachment_versions")
    ? await verifiedSharedRooms(db,ctx,rows,readableCanonical,canonical,recovery,proofs)
    : new Map<ProductRow,Set<string>>();
  const sourceByReceipt = rows.some(r => r.table === "agent_requests")
    ? await registeredSourceReceipts(db, ctx.workspaceId, readableCanonical)
    : new Map<string, string>();
  const registrationOrigins = new Map<string, Set<string>>();
  for (const sourceId of new Set(sourceByReceipt.values())) {
    const origin = canonical.closure([{ kind: "source", id: sourceId }]);
    if (origin) registrationOrigins.set(sourceId, new Set(origin.map(r => `${r.kind}:${r.id}`)));
  }
  const registrations = new Map<ProductRow, Set<string>>();
  for (const row of rows) {
    if (row.table !== "agent_requests") continue;
    const sourceId = sourceByReceipt.get(row.locator);
    const origin = sourceId && registrationOrigins.get(sourceId);
    if (origin) registrations.set(row, origin);
  }
  return {
    webhookBindings: verifiedWebhookBindings(rows, ctx.workspaceId, readableCanonical),
    gitMetadata: git.metadata, gitSources: [...git.sources], unknownGitSources: git.unknown,
    slotCache: new Map<string, boolean>(),
    rows,
    storage: readableStorage,
    opaqueStorage: readableStorage.length !== storage.length,
    policy,
    holds,
    classHolds,
    shares,
    acl,
    accessPolicy,
    readableAnswers: await readableAnswerIds(db, ctx, rows, canonical),
    canonical,
    readableCanonical,
    sharedRooms,
    registrations,
  };
}
/** Exact supported artifact classes only. All unknown schemas and unlineaged private consumers fail closed. */
export async function previewPruning(
  db: PoolClient,
  ctx: Context,
  input: unknown,
  recovery = false,
  graph?: Awaited<ReturnType<typeof pruningGraph>>,
  proofs?: SharedRoomProofs,
) {
  if (!recovery) await authorizeActionDb(db, ctx, "space.admin");
  const d = selectionSchema.parse(input);
  const {
    rows,
    storage,
    opaqueStorage,
    policy,
    holds,
    classHolds,
    shares,
    acl,
    accessPolicy,
    readableAnswers,
    readableCanonical,
    sharedRooms,
    registrations,
    slotCache, gitMetadata, gitSources, unknownGitSources, webhookBindings,
    canonical,
  } = graph ?? (await pruningGraph(db, ctx, recovery, d.selection.some(s=>s.kind==="attachment-version"), proofs));
  const slotIds = [...new Set(d.selection.flatMap(s => s.kind === "attachment-version" ? [s.slotId] : []))];
  const missingSlots = slotIds.filter(slotId => !slotCache.has(slotId));
  if (missingSlots.length) {
    const blockers = await canonicalSlotBlockers(db, ctx.workspaceId, new Set([...readableCanonical,...sharedRooms.keys()]), missingSlots, gitSources);
    for (const slotId of missingSlots) slotCache.set(slotId, blockers.has(slotId));
  }
  const chosen = rows.filter((r) => d.selection.some((s) => targetRow(r, s)));
  const records: Candidate[] = [];
  for (const s of d.selection) {
    const row = rows.find((r) => targetRow(r, s));
    if (!row) throw Error("NOT_FOUND");
    const reasons: string[] = [],
      lineage: Resource[] = [];
    let retainedAt: unknown = row.data.created_at;
    let blobId: string | undefined,
      contentHash: string | undefined,
      resource: Resource | undefined;
    let ownerId = String(row.data.principal_id ?? ""),
      artifactId = s.kind === "attachment-version" ? "" : s.id;
    let excluded = [row],
      tokens = s.kind === "attachment-version" ? [s.slotId] : [s.id];
    if (s.kind === "attachment-version") {
      const slot = rows.find(
          (r) =>
            r.table === "storage_attachment_slots" && r.data.id === s.slotId,
        ),
        blob = rows.find(
          (r) => r.table === "storage_blobs" && r.data.id === row.data.blob_id,
        );
      if (
        !slot ||
        !blob ||
        slot.data.parent_kind !== blob.data.parent_kind ||
        slot.data.parent_id !== blob.data.parent_id
      )
        throw Error("RETENTION_GRAPH_UNSUPPORTED");
      resource = {
        kind: z.enum(["page", "source"]).parse(slot.data.parent_kind),
        id: id.parse(slot.data.parent_id),
      };
      lineage.push(resource);
      ownerId = String(blob.data.created_by);
      retainedAt = blob.data.created_at;
      blobId = String(blob.data.id);
      contentHash = String(blob.data.sha256);
      artifactId = `${s.slotId}/${s.revision}/${blobId}`;
      tokens = [blobId, contentHash];
      excluded = [row, blob, slot];
      if (
        slot.data.head_id === blobId ||
        Number(slot.data.revision) <= s.revision
      )
        reasons.push("CURRENT_VERSION");
      if (
        (
          await db.query(
            "SELECT 1 FROM storage_tickets WHERE workspace_id=$1 AND blob_id=$2 AND NOT revoked LIMIT 1",
            [ctx.workspaceId, blobId],
          )
        ).rowCount
      )
        reasons.push("ACTIVE_DOWNLOAD_TICKET");
      const readableVersions = selectErasureRows(rows, resource).filter(
        r => r.table === "versions" && readableCanonical.has(r),
      );
      if (
        resource.kind === "source" &&
        readableVersions.length
      )
        reasons.push("RETAINED_SOURCE_EVIDENCE");
      if (
        shares.some((sh) =>
          readableVersions.some(
            (r) =>
              r.data.page_id === sh.page_id &&
              Number(r.data.number) === sh.version,
          ),
        )
      )
        reasons.push("FIXED_SHARED_ANCESTRY");
      if (
        rows.some(
          (r) =>
            r.table === "storage_blobs" &&
            r !== blob &&
            readableCanonical.has(r) &&
            r.data.sha256 === contentHash,
        ) ||
        storage.some(
          (ref) =>
            ref.sha256 === contentHash &&
            (ref.parent_kind !== resource!.kind ||
              ref.owner_id !== resource!.id),
        )
      )
        reasons.push("SHARED_LIVE_BLOB");
    } else if (s.kind === "runtime-answer") {
      const answer = (
        await db.query(
          `SELECT ${answerMetadata} FROM runtime_answers WHERE workspace_id=$1 AND id=$2`,
          [ctx.workspaceId, s.id],
        )
      ).rows[0];
      retainedAt = answer.retained_at;
      const verified = await verifiedAnswerLineage(db, ctx, answer, recovery);
      if (!verified) {
        if (!recovery) throw Error("NOT_FOUND");
        reasons.push("UNKNOWN_LINEAGE");
      }
      else lineage.push(...verified);
      excluded = chosen.filter(
        (r) => r.table === "runtime_answers" || r.table === "runtime_jobs",
      );
    } else {
      if (!["succeeded", "failed"].includes(String(row.data.status)))
        reasons.push("RUNNING_JOB");
      if (
        row.data.result_id &&
        !d.selection.some(
          (other) =>
            other.kind === "runtime-answer" && other.id === row.data.result_id,
        )
      )
        reasons.push("RETAINED_RESULT");
      // Its explicitly co-selected answer is removed in the same transaction,
      // rather than a retained private consumer of the terminal job.
      excluded = chosen.filter(
        (r) => r.table === "runtime_jobs" || r.table === "runtime_answers",
      );
    }
    const minimumClass =
      s.kind === "attachment-version"
        ? resource?.kind === "source"
          ? "sourceVersions"
          : "publishedVersions"
        : "runtimeResults";
    const minimum = policy.policy?.[minimumClass];
    if (typeof minimum === "number") {
      const at = new Date(String(retainedAt)).getTime();
      if (!Number.isFinite(at)) reasons.push("AGE_UNAVAILABLE");
      else if (Date.now() - at < minimum * 86400000)
        reasons.push("MINIMUM_RETENTION_PERIOD");
    }
    const complete = canonical.closure(lineage);
    if (complete) lineage.splice(0, lineage.length, ...complete);
    else {
      if (!recovery) throw Error("NOT_FOUND");
      reasons.push("UNKNOWN_REFERENCE");
    }
    const selectedLineage = new Set(lineage.map((r) => `${r.kind}:${r.id}`));
    const excludedRows = new Set([...excluded, ...gitMetadata]);
    if (s.kind === "attachment-version" && complete) {
      // Only independently proven rooms and their non-content presence rows
      // may avoid the generic opaque blocker. Never scan private session IDs.
      for (const [room,origin] of sharedRooms) {
        if (![...selectedLineage].some(key=>origin.has(key))) {
          excludedRows.add(room);
          for (const row of rows) if(row.table==="workflow_shared_presence" && row.data.room_id===room.data.id) excludedRows.add(row);
        }
      }
      // Leave the source and its history in the ordinary reference scan. Only
      // its strictly typed retry receipt can be independent of this attachment.
      const selectedKeys = [...selectedLineage];
      for (const [receipt, origin] of registrations) {
        if (!selectedKeys.some(key => origin.has(key))) excludedRows.add(receipt);
      }
    }
    const unknown = rows.filter((r) => {
      if (excludedRows.has(r)) return false;
      if (r.table === webhookReceiptTable) {
        const binding = webhookBindings.get(r.locator);
        return !binding || selectedLineage.has(`source:${binding.sourceId}`) ||
          (s.kind === "runtime-job" && s.id === binding.jobId);
      }
      if (unknownGitSources.has(r)) return true;
      if (r.table === "source_sync_files" || r.table === "source_sync_connections") return true;
      if (readableCanonical.has(r)) return false;
      if (
        r.table === "runtime_answers" &&
        readableAnswers.has(String(r.data.id))
      )
        return false;
      // A new private projection is opaque by default. Adding it to inventory
      // must never silently enable body-dependent operator decisions.
      return (
        Object.hasOwn(r.data, "private_payload_sha256") ||
        opaqueTables.has(r.table) ||
        unknownPrivateReference(r)
      );
    });
    // Classify before any body-sensitive decision. No need to inspect unknown
    // bodies: their presence always yields the same bounded blocker category.
    if (unknown.length || (s.kind === "attachment-version" && (opaqueStorage || slotCache.get(s.slotId))) ||
        await sharedRoomMentions(db,ctx.workspaceId,[...sharedRooms.keys()].filter(r=>excludedRows.has(r)),tokens) ||
        await hasPrivateMention(db, rows, tokens, excludedRows, gitSources))
      reasons.push("UNKNOWN_REFERENCE");
    if (
      holds.some(
        (h) =>
          h.resource_kind === "workspace" ||
          selectedLineage.has(`${h.resource_kind}:${h.resource_id}`) ||
          selectErasureRows(rows, {
            kind: h.resource_kind,
            id: h.resource_id,
          }).includes(row),
      ) ||
      classHolds.some((h) => h.content_class === minimumClass)
    )
      reasons.push("LEGAL_HOLD");
    const c: Candidate = {
      selection: s,
      eligible: !reasons.length,
      reasons: [...new Set(reasons)],
      ownerId,
      resource,
      blobId,
      contentHash,
      artifactId,
      lineage,
      // Blocker categories above are bounded. Consumer IDs, table names and
      // counts are private metadata, including when the caller is an Owner.
      retainedBy: [],
      ...(s.kind === "attachment-version"
        ? {}
        : { identityHash: await runtimeIdentity(db, ctx.workspaceId, s) }),
    };
    if (!recovery) await assertAccess(db, ctx, c);
    records.push(c);
  }
  // Intent/review rows are not product evidence. Their own state transitions do
  // not invalidate the graph; all product content and current ACL/policy do.
  const graphRows = rows.filter((r) => r.table !== "content_retention_plans");
  const selectedHashes = new Set(records.flatMap(r => r.contentHash ? [r.contentHash] : []));
  const graphHash = fingerprint({
    selection: d.selection,
    rows: graphRows,
    storage: storage.filter(ref => selectedHashes.has(ref.sha256)),
    policy,
    holds,
    classHolds,
    shares,
    acl,
    accessPolicy,
    records,
  });
  return {
    hash: graphHash,
    policyRevision: Number(policy.revision),
    records,
    total: records.length,
    eligible: records.filter((r) => r.eligible).length,
    allCopiesErased: false as const,
  };
}
export async function guardPlanPruning(db:PoolClient,ctx:Context,input:unknown) {
  if (!(await effectiveAccess(db, ctx)).space.owner) throw Error("OWNER_REQUIRED");
  const d=planPruningInput.parse(input);
  selectionSchema.parse({selection:d.selection});
  return d;
}
export async function planPruning(
  db: PoolClient,
  ctx: Context,
  input: unknown,
  proofs?: SharedRoomProofs,
) {
  const d=await guardPlanPruning(db,ctx,input);
  const p = await previewPruning(db, ctx, { selection: d.selection }, false, undefined, proofs);
  if (p.hash !== d.previewHash || p.policyRevision !== d.policyRevision)
    throw Error("RETENTION_PREVIEW_STALE");
  if (p.records.some((r) => !r.eligible))
    throw Error("RETENTION_SELECTION_BLOCKED");
  const planId = randomUUID();
  await db.query(
    "INSERT INTO content_retention_plans(workspace_id,id,requested_by,selection,preview_hash,policy_revision,state) VALUES($1,$2,$3,$4,$5,$6,'pending')",
    [
      ctx.workspaceId,
      planId,
      ctx.principalId,
      JSON.stringify(d.selection),
      p.hash,
      p.policyRevision,
    ],
  );
  await appendOperationalAudit(db, ctx, {
    operation: "retention.pruning.plan",
  });
  return {
    id: planId,
    previewHash: p.hash,
    policyRevision: p.policyRevision,
    state: "pending",
  };
}
async function loadPlan(db: PoolClient, ctx: Context, planId: string) {
  const p = (
    await db.query(
      "SELECT * FROM content_retention_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
      [ctx.workspaceId, planId],
    )
  ).rows[0];
  if (!p) throw Error("NOT_FOUND");
  return p;
}
export async function guardReviewPruning(db:PoolClient,ctx:Context,input:unknown) {
  await authorizeActionDb(db,ctx,"space.admin");
  const d=reviewPruningInput.parse(input),p=await loadPlan(db,ctx,d.planId);
  if(p.state!=="pending")throw Error("RETENTION_REVIEW_REQUIRED");
  if(p.requested_by===ctx.principalId)throw Error("INDEPENDENT_REVIEW_REQUIRED");
  if(new Date(p.expires_at).getTime()<=Date.now())throw Error("RETENTION_PLAN_EXPIRED");
  return {d,p};
}
export async function reviewPruning(
  db: PoolClient,
  ctx: Context,
  input: unknown,
  proofs?: SharedRoomProofs,
) {
  const {d,p}=await guardReviewPruning(db,ctx,input);
  const preview = await previewPruning(db, ctx, { selection: p.selection }, false, undefined, proofs);
  if (preview.records.some((r) => r.ownerId === ctx.principalId))
    throw Error("INDEPENDENT_REVIEW_REQUIRED");
  if (preview.hash !== p.preview_hash || d.previewHash !== p.preview_hash)
    throw Error("RETENTION_PREVIEW_STALE");
  if (preview.records.some((r) => !r.eligible))
    throw Error("RETENTION_SELECTION_BLOCKED");
  await db.query(
    "UPDATE content_retention_plans SET state=$3,reviewed_by=$4,review_hash=$5 WHERE workspace_id=$1 AND id=$2",
    [
      ctx.workspaceId,
      p.id,
      d.decision === "approve" ? "approved" : "rejected",
      ctx.principalId,
      p.preview_hash,
    ],
  );
  await appendOperationalAudit(db, ctx, {
    operation: `retention.pruning.${d.decision}`,
  });
  return {
    id: p.id,
    state: d.decision === "approve" ? "approved" : "rejected",
    previewHash: p.preview_hash,
  };
}
async function removeCandidates(
  db: PoolClient,
  workspaceId: string,
  records: Candidate[],
) {
  for (const c of records) {
    const s = c.selection;
    if (s.kind === "attachment-version") {
      if (
        !(
          await db.query(
            "DELETE FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id=$2 AND revision=$3 AND blob_id=$4 RETURNING revision",
            [workspaceId, s.slotId, s.revision, c.blobId],
          )
        ).rowCount
      )
        throw Error("RETENTION_PREVIEW_STALE");
      await db.query(
        "DELETE FROM storage_tickets WHERE workspace_id=$1 AND blob_id=$2 AND revoked",
        [workspaceId, c.blobId],
      );
      if (
        !(
          await db.query(
            "DELETE FROM storage_blobs WHERE workspace_id=$1 AND id=$2 AND sha256=$3 RETURNING id",
            [workspaceId, c.blobId, c.contentHash],
          )
        ).rowCount
      )
        throw Error("RETENTION_PREVIEW_STALE");
    } else {
      const table =
        s.kind === "runtime-answer" ? "runtime_answers" : "runtime_jobs";
      if (
        !(
          await db.query(
            `DELETE FROM "${table}" WHERE workspace_id=$1 AND id=$2 RETURNING id`,
            [workspaceId, s.id],
          )
        ).rowCount
      )
        throw Error("RETENTION_PREVIEW_STALE");
    }
  }
}
export async function guardExecutePruning(db:PoolClient,ctx:Context,input:unknown) {
  await authorizeActionDb(db,ctx,"space.admin");
  if(!(await effectiveAccess(db,ctx)).space.owner)throw Error("OWNER_REQUIRED");
  const d=executePruningInput.parse(input),p=await loadPlan(db,ctx,d.planId);
  if (p.requested_by !== ctx.principalId) throw Error("FORBIDDEN");
  if (
    !p.reviewed_by ||
    p.review_hash !== d.previewHash ||
    p.preview_hash !== d.previewHash ||
    !["approved", "executed"].includes(p.state)
  )
    throw Error("RETENTION_REVIEW_REQUIRED");
  await authorizeActionDb(
    db,
    { workspaceId: ctx.workspaceId, principalId: p.reviewed_by },
    "space.admin",
  );
  if(p.state!=="executed"&&new Date(p.expires_at).getTime()<=Date.now())throw Error("RETENTION_PLAN_EXPIRED");
  return {d,p};
}
export async function executePruning(db:PoolClient,ctx:Context,input:unknown,proofs?:SharedRoomProofs) {
  const {d,p}=await guardExecutePruning(db,ctx,input);
  if(p.state==="executed")return p.receipt;
  const preview = await previewPruning(db, ctx, { selection: p.selection }, false, undefined, proofs);
  if (
    preview.hash !== p.preview_hash ||
    preview.policyRevision !== p.policy_revision
  )
    throw Error("RETENTION_PREVIEW_STALE");
  if (preview.records.some((r) => !r.eligible))
    throw Error("RETENTION_SELECTION_BLOCKED");
  for (const c of preview.records)
    await assertAccess(
      db,
      { workspaceId: ctx.workspaceId, principalId: p.reviewed_by },
      c,
    );
  for (const c of preview.records)
    await db.query(
      "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash,purge_lineage,purge_size) VALUES($1,$2,$3,$4,$5,$6,$7,$8,(SELECT size FROM storage_blobs WHERE workspace_id=$1 AND id=$9 AND sha256=$10))",
      [
        ctx.workspaceId,
        c.selection.kind,
        c.artifactId,
        JSON.stringify(c.contentHash ? [c.contentHash] : []),
        p.preview_hash,
        ctx.principalId,
        c.identityHash ?? null,
        c.selection.kind === "attachment-version"
          ? JSON.stringify(c.lineage)
          : null,
        c.blobId ?? null,
        c.contentHash ?? null,
      ],
    );
  await removeCandidates(db, ctx.workspaceId, preview.records);
  const physicalPurgePending = preview.records.filter(
    (r) => r.contentHash,
  ).length;
  const receipt = {
    id: randomUUID(),
    status: physicalPurgePending ? "blocked" : "completed",
    deleted: preview.records.length,
    physicalPurgePending,
    allCopiesErased: false,
    previewHash: p.preview_hash,
    policyRevision: p.policy_revision,
    reviewedBy: p.reviewed_by,
    errorCode: physicalPurgePending ? "PHYSICAL_BLOB_PURGE_REQUIRED" : null,
  };
  await db.query(
    "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [
      ctx.workspaceId,
      receipt.id,
      p.preview_hash,
      p.policy_revision,
      receipt.status,
      ctx.principalId,
      receipt,
    ],
  );
  await db.query(
    "UPDATE content_retention_plans SET state='executed',receipt=$3 WHERE workspace_id=$1 AND id=$2",
    [ctx.workspaceId, p.id, receipt],
  );
  await appendOperationalAudit(db, ctx, {
    operation: "retention.pruning.execute",
  });
  return receipt;
}
/** Restrict stored selections with the same current authority used for direct preview.
 * Never infer access from who previously submitted a plan or produced a receipt. */
export function currentSelectionVisibility(
  db: PoolClient,
  ctx: Context,
  existing?: Awaited<ReturnType<typeof pruningGraph>>,
) {
  let graph = existing;
  const cache = new Map<string, boolean>();
  return async (raw: unknown) => {
    const parsed = selectionSchema.safeParse({ selection: raw });
    if (!parsed.success) return false;
    // Visibility needs current authority, not content-dependent eligibility.
    graph ??= await pruningGraph(db, ctx, false, false);
    for (const selection of parsed.data.selection) {
      const key = JSON.stringify(selection);
      if (!cache.has(key)) {
        try {
          await previewPruning(
            db,
            ctx,
            { selection: [selection] },
            false,
            graph,
          );
          cache.set(key, true);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !["NOT_FOUND", "FORBIDDEN"].includes(error.message)
          )
            throw error;
          cache.set(key, false);
        }
      }
      if (!cache.get(key)) return false;
    }
    return true;
  };
}
export async function listPruning(db: PoolClient, ctx: Context, proofs?:SharedRoomProofs) {
  await authorizeActionDb(db, ctx, "space.admin");
  const graph = await pruningGraph(db, ctx, false, true, proofs),
    rows = graph.rows,
    selection: Selection[] = [];
  for (const r of rows) {
    if (r.table === "storage_attachment_versions")
      selection.push({
        kind: "attachment-version",
        slotId: String(r.data.slot_id),
        revision: Number(r.data.revision),
      });
    if (
      r.table === "runtime_answers" &&
      graph.readableAnswers.has(String(r.data.id))
    )
      selection.push({ kind: "runtime-answer", id: String(r.data.id) });
    if (r.table === "runtime_jobs" && r.data.principal_id === ctx.principalId)
      selection.push({ kind: "runtime-job", id: String(r.data.id) });
  }
  const items = [];
  const slots = new Map(
    rows
      .filter((row) => row.table === "storage_attachment_slots")
      .map((row) => [String(row.data.id), row]),
  );
  const parentAccess = new Map<string, boolean>();
  for (const s of selection)
    try {
      if (s.kind === "attachment-version") {
        const slot = slots.get(s.slotId);
        if (!slot) continue;
        const resource = {
          kind: z.enum(["source", "page"]).parse(slot.data.parent_kind),
          id: id.parse(slot.data.parent_id),
        };
        const key = resource.kind + ":" + resource.id;
        if (!parentAccess.has(key)) {
          try {
            await assertAccess(db, ctx, { lineage: [resource] });
            parentAccess.set(key, true);
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !["NOT_FOUND", "FORBIDDEN"].includes(error.message)
            )
              throw error;
            parentAccess.set(key, false);
          }
        }
        if (!parentAccess.get(key)) continue;
      }
      const p = await previewPruning(db, ctx, { selection: [s] }, false, graph);
      items.push(...p.records);
      if (items.length > 100) break;
    } catch (e) {
      if (
        !(e instanceof Error) ||
        !["NOT_FOUND", "FORBIDDEN"].includes(e.message)
      )
        throw e;
    }
  const canSee = currentSelectionVisibility(db, ctx, graph);
  const plans = [];
  // inventory already bounds the complete workspace graph, including plan rows.
  const history = (
    await db.query(
      "SELECT id,requested_by,preview_hash,policy_revision,state,reviewed_by,created_at,expires_at,selection FROM content_retention_plans WHERE workspace_id=$1 ORDER BY created_at DESC,id DESC",
      [ctx.workspaceId],
    )
  ).rows;
  for (const p of history) {
    const involved =
      p.requested_by === ctx.principalId || p.reviewed_by === ctx.principalId;
    if (p.state === "executed" && !involved) continue;
    if (await canSee(p.selection)) plans.push(p);
    else if (p.state === "executed" && involved)
      plans.push({ ...p, selection: [] });
    if (plans.length === 100) break;
  }
  return { items: items.slice(0, 100), plans, truncated: items.length > 100 };
}
/** Called only in restore quarantine after importing the current signed artifact ledger. */
export async function replayGranularPruning(
  db: PoolClient,
  workspaceId: string,
) {
  if (
    !(
      await db.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted AND classid=0 AND objid=822025 AND mode='ExclusiveLock'",
      )
    ).rowCount
  )
    throw Error("RETENTION_EXCLUSIVE_GATE_REQUIRED");
  const retired = (
    await db.query(
      "SELECT artifact_kind,artifact_id,hashes,identity_hash,purge_lineage,purge_size FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_kind IN('attachment-version','runtime-answer','runtime-job') ORDER BY artifact_kind,artifact_id",
      [workspaceId],
    )
  ).rows;
  const selection: Selection[] = [];
  for (const a of retired) {
    if (a.artifact_kind === "attachment-version") {
      const [slotId, revision, blobId] = String(a.artifact_id).split("/");
      const existing = (
        await db.query(
          "SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id=$2 AND revision=$3",
          [workspaceId, slotId, Number(revision)],
        )
      ).rows[0];
      const blob = (
        await db.query(
          "SELECT sha256,size FROM storage_blobs WHERE workspace_id=$1 AND id=$2",
          [workspaceId, blobId],
        )
      ).rows[0];
      if (!existing && !blob) continue;
      if (
        !existing ||
        existing.blob_id !== blobId ||
        !blob ||
        !a.hashes.includes(blob.sha256) ||
        (a.purge_size != null && a.purge_size !== blob.size)
      )
        throw Error("RETENTION_REPLAY_REFERENCE_CONFLICT");
      selection.push(
        selectionItem.parse({
          kind: a.artifact_kind,
          slotId,
          revision: Number(revision),
        }),
      );
    } else {
      const candidate = selectionItem.parse({
        kind: a.artifact_kind,
        id: a.artifact_id,
      }) as Exclude<Selection, { kind: "attachment-version" }>;
      const identity = await runtimeIdentity(db, workspaceId, candidate);
      if (!identity) continue;
      // Legacy ID-only retirements cannot authorize deletion of a restored row.
      if (!a.identity_hash || identity !== a.identity_hash)
        throw Error("RETENTION_REPLAY_REFERENCE_CONFLICT");
      selection.push(candidate);
    }
  }
  if (!selection.length) return;
  if (selection.length > 100) throw Error("RETENTION_GRAPH_BOUND");
  const preview = await previewPruning(
    db,
    { workspaceId, principalId: "signed-recovery-ledger" },
    { selection },
    true,
  );
  const signed = new Map(
    retired
      .filter((a) => a.artifact_kind === "attachment-version")
      .map((a) => [a.artifact_id, a.purge_lineage]),
  );
  for (const record of preview.records) {
    if (!record.eligible) throw Error("RETENTION_REPLAY_REFERENCE_CONFLICT");
    if (record.selection.kind !== "attachment-version") continue;
    const original = signed.get(record.artifactId);
    // A historical ID and matching file hash cannot authorize retirement of
    // another parent's attachment. Preserve the restored row and quarantine
    // when an old ledger has no independent evidence of its original parent.
    const binding = attachmentLineageKey(original);
    if (!binding || binding !== attachmentLineageKey(record.lineage))
      throw Error("RETENTION_REPLAY_REFERENCE_CONFLICT");
  }
  await removeCandidates(db, workspaceId, preview.records);
}
