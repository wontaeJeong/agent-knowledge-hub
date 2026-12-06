import * as granular from "./granular";
import {inspectPreparedSharedRooms, type SharedRoomProofs} from "./shared-room-proof";
import {captureRetentionTransaction} from "./capture-admission";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { MUTATION_GATE } from "../operations/gate";
import { authorizeActionDb } from "../access/index";
import type { Context } from "../service";
import type { WorkflowAuthorizer } from "../workflows/service";
import { membership } from "../repository";
import { fingerprint } from "../provenance";
import { appendOperationalAudit } from "../operations/service";
import { selectErasureRows } from "../operations/erasure";
import { contains, inventory, unknownPrivateReference } from "./inventory";
import { allContentReferences } from "../../scripts/k8s/operations-storage-graph.mjs";
import { draftRetirementId, replayRetentionTombstones } from "./drafts";

function assertRequestActive(ctx:Context) {if(ctx.requestSignal?.aborted)throw Error("REQUEST_ABORTED");}

const period = z.number().int().min(1).max(36500).nullable();
const policySchema = z
  .object({
    enabled: z.boolean(),
    drafts: period,
    publishedVersions: period,
    sourceVersions: period,
    runtimeResults: period,
    trashGraceDays: period.optional().default(null),
    draftOwners: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)).max(100).nullable().optional().default(null),
  })
  .strict();
export type RetentionPolicy = z.infer<typeof policySchema>;
type Kind = Exclude<keyof RetentionPolicy, "enabled" | "trashGraceDays" | "draftOwners">;
interface RecordPreview {
  kind: Kind;
  id: string;
  ownerId?: string;
  revision?: number;
  pageId?: string;
  version?: number;
  sourceId?: string;
  blobId?: string;
  contentHash?: string;
  eligible: boolean;
  reasons: string[];
  retainedBy: { table: string; id: string }[];
}
const defaultPolicy: RetentionPolicy = {
  enabled: false,
  drafts: null,
  publishedVersions: null,
  sourceVersions: null,
  runtimeResults: null,
  trashGraceDays: null,
  draftOwners: null,
};
/** Lock the exclusive mutation gate before workspace rows, so preview and
 * effect observe a stable graph against every supported writer. */
async function retentionTransaction<T>(pool: Pool, workspaceId: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db=await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='15s'");
    await db.query("SELECT pg_advisory_xact_lock($1)",[MUTATION_GATE]);
    if (!(await db.query("SELECT 1 FROM workspaces WHERE id=$1 FOR UPDATE",[workspaceId])).rowCount) throw Error("NOT_FOUND");
    const result=await work(db); await db.query("COMMIT"); return result;
  } catch (error) {await db.query("ROLLBACK");throw error;} finally {db.release();}
}
export class ContentRetentionService {
  readonly clock: () => number;
  constructor(
    readonly pool: Pool,
    readonly authorize: WorkflowAuthorizer,
    readonly options: {
      clock?: () => number;
      /** Trusted host service guard: checks current directory/service admission and operational enablement. Never a browser identity. */
      workerGuard?: (db: PoolClient, workspaceId: string, ctx?: Context) => Promise<boolean>;
      serviceName?: string;
    } = {},
  ) {
    this.clock = options.clock ?? Date.now;
  }
  private async authorizedTransaction<T>(ctx:Context,work:(db:PoolClient)=>Promise<T>) {
    assertRequestActive(ctx);
    return retentionTransaction(this.pool,ctx.workspaceId,async db=>{
      assertRequestActive(ctx);
      await membership(db,ctx);
      await ctx.authorization?.assertSession(db);
      await this.authorize(db,ctx,"space.admin");
      const result=await work(db);assertRequestActive(ctx);return result;
    });
  }
  private async authorizedCapture<T>(ctx:Context,work:(db:PoolClient)=>Promise<T>) {
    return captureRetentionTransaction(this.pool,ctx.workspaceId,async db=>{
      await membership(db,ctx);
      await ctx.authorization?.assertSession(db);
      await this.authorize(db,ctx,"space.admin");
      return work(db);
    },ctx.requestSignal);
  }
  private async run<T>(
    ctx: Context,
    work: (db: PoolClient) => Promise<T>,
    recheckRead = false,
  ) {
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    const result=await this.authorizedTransaction(ctx,work);
    await ctx.authorization?.revalidate();
    // Only opt-in read projections may run again after an asynchronous identity
    // refresh. Mutations return the receipt of their single committed operation.
    return recheckRead ? this.authorizedTransaction(ctx,work) : result;
  }
  private async runPruningMutation<T>(ctx:Context,work:(db:PoolClient)=>Promise<T>) {
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    const result=await this.authorizedCapture(ctx,work);
    await ctx.authorization?.revalidate();return result;
  }
  private async readPruningWithoutSharedProofs<T>(ctx:Context,work:(db:PoolClient)=>Promise<T>) {
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    await this.authorizedTransaction(ctx,async()=>undefined);
    await ctx.authorization?.revalidate();
    return this.authorizedCapture(ctx,work);
  }
  private async readWithSharedProofs<T>(ctx:Context,work:(db:PoolClient,proofs:SharedRoomProofs)=>Promise<T>,onlyIfAttachments=false) {
    // Preserve the two identity refreshes: authenticate before admission,
    // capture, inspect outside the gate, then refresh immediately before the
    // final transaction which rechecks all current authority and bindings.
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    // Check the same current session and space.admin policy before a caller
    // can occupy distributed capture admission; capture and final recheck it.
    await this.authorizedTransaction(ctx,async()=>undefined);
    // Every list uses the same bounded admission regardless of hidden rows.
    // The potentially expensive canonical check happens only after that
    // admission, not inside the preceding blocking authorization transaction.
    const items=await this.authorizedCapture(ctx,async db=>{
      if(onlyIfAttachments && !(await granular.hasReadableAttachmentForList(db,ctx)))return [];
      return granular.captureSharedRoomInspections(db,ctx);
    });
    let proofs:SharedRoomProofs;
    try {proofs=await inspectPreparedSharedRooms(items,ctx.requestSignal);} finally {items.length=0;}
    await ctx.authorization?.revalidate();
    return this.authorizedCapture(ctx,db=>work(db,proofs));
  }
  private async current(db: PoolClient, workspaceId: string) {
    const row = (
      await db.query(
        "SELECT revision,policy FROM content_retention_policies WHERE workspace_id=$1",
        [workspaceId],
      )
    ).rows[0];
    return {
      revision: row?.revision ?? 0,
      policy: row ? policySchema.parse(row.policy) : defaultPolicy,
    };
  }
  async policy(ctx: Context) {
    return this.run(ctx, (db) => this.current(db, ctx.workspaceId));
  }
  async setPolicy(ctx: Context, input: unknown) {
    const d = z
      .object({
        expectedRevision: z.number().int().nonnegative(),
        policy: policySchema,
      })
      .strict()
      .parse(input);
    return this.run(ctx, async (db) => {
      if (
        (await this.current(db, ctx.workspaceId)).revision !==
        d.expectedRevision
      )
        throw Error("STALE_VERSION");
      await db.query(
        "INSERT INTO content_retention_policies(workspace_id,revision,policy,approved_by) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id) DO UPDATE SET revision=excluded.revision,policy=excluded.policy,approved_by=excluded.approved_by,updated_at=now()",
        [ctx.workspaceId, d.expectedRevision + 1, d.policy, ctx.principalId],
      );
      await appendOperationalAudit(db, ctx, { operation: "retention.policy" });
      return { revision: d.expectedRevision + 1, policy: d.policy };
    });
  }
  private async preview(db: PoolClient, workspaceId: string, viewer?: Context, includeAllRecords = false) {
    const current = await this.current(db, workspaceId);
    const rows = await inventory(db, workspaceId);
    // Private receipt, session and workflow consumers affect the deletion decision
    // and its consent hash. Only independently readable knowledge appears in the DTO.
    const visible = new Set<(typeof rows)[number]>();
    const readableResources = new Set<string>();
    const readableAnswers = viewer && rows.some(row => row.table === "runtime_answers")
      ? await granular.readableAnswerIds(db,viewer,rows) : new Set<string>();
    if (viewer) for (const row of rows) {
      if (!["sources", "pages", "versions"].includes(row.table)) continue;
      const version = row.table === "versions";
      try {
        await authorizeActionDb(db, viewer, "knowledge.read", {
          kind: row.table === "sources" ? "source" : "page",
          id: String(version ? row.data.page_id : row.data.id),
          ...(version ? {version:Number(row.data.number)} : {}),
        });
        visible.add(row);
        if (!version) readableResources.add((row.table === "sources" ? "source:" : "page:") + row.data.id);
      } catch (error) {
        if (!(error instanceof Error) || !["NOT_FOUND","FORBIDDEN"].includes(error.message)) throw error;
      }
    }
    const storage = (await allContentReferences(db)).filter(
      (r: { workspace_id: string }) => r.workspace_id === workspaceId,
    );
    const holds = (
      await db.query(
        "SELECT * FROM operations_legal_holds WHERE workspace_id=$1 AND active ORDER BY id",
        [workspaceId],
      )
    ).rows;
    const shares = (await db.query("SELECT page_id,version FROM access_shares WHERE workspace_id=$1",[workspaceId])).rows;
    const classHolds = (
      await db.query(
        "SELECT content_class FROM content_retention_holds WHERE workspace_id=$1 ORDER BY content_class",
        [workspaceId],
      )
    ).rows;
    const records: RecordPreview[] = [];
    const displayed: RecordPreview[] = [];
    const cutoff = this.clock();
    for (const row of rows) {
      let kind: Kind, at: unknown;
      if (row.table === "workflow_drafts") {
        kind = "drafts";
        at = row.data.updated_at;
      } else if (row.table === "versions") {
        kind = "publishedVersions";
        at = (row.data.data as { at?: string })?.at;
      } else if (row.table === "sources") {
        kind = "sourceVersions";
        at = (row.data.data as { createdAt?: string })?.createdAt;
      } else if (row.table === "storage_snapshots") {
        kind = "sourceVersions";
        at = row.data.created_at;
      } else if (
        ["runtime_answers", "runtime_lints", "runtime_jobs"].includes(row.table)
      ) {
        kind = "runtimeResults";
        at = row.data.created_at;
      } else continue;
      const id = String(
        row.data.id ?? `${row.data.page_id}:${row.data.number}`,
      );
      const age = cutoff - new Date(String(at)).getTime();
      const days = current.policy[kind];
      const reasons: string[] = [];
      if (!current.policy.enabled) reasons.push("POLICY_DISABLED");
      if (kind === "drafts" && current.policy.draftOwners && !current.policy.draftOwners.includes(String(row.data.owner_id))) reasons.push("OWNER_OUTSIDE_POLICY");
      if (days === null) reasons.push("RETAIN_FOREVER");
      else if (!Number.isFinite(age)) reasons.push("AGE_UNAVAILABLE");
      else if (age < days * 86400000) reasons.push("NOT_DUE");
      const resource =
        kind === "sourceVersions"
          ? { kind: "source" as const, id: row.table === "storage_snapshots" ? String(row.data.source_id) : id }
          : kind === "publishedVersions"
            ? { kind: "page" as const, id: String(row.data.page_id) }
            : undefined;
      const dependencies = row.table === "storage_snapshots" ? rows.filter(r => {
        if (r === row || (r.table === "sources" && r.data.id === row.data.source_id) || (r.table === "storage_snapshots" && r.data.source_id === row.data.source_id) || (r.table === "storage_blobs" && r.data.parent_kind === "source" && r.data.parent_id === row.data.source_id && (r.data.id === row.data.blob_id || r.data.sha256 !== row.data.content_hash))) return false;
        return contains(r.data, String(row.data.source_id)) || contains(r.data, String(row.data.blob_id)) || contains(r.data, String(row.data.content_hash));
      }) : kind === "publishedVersions" ? rows.filter((r) => {
        if (r === row) return false;
        if (r.table === "pages" && r.data.id === row.data.page_id) return false;
        if (r.table === "versions" && r.data.page_id === row.data.page_id) return contains(r.data.data, String(row.data.page_id));
        return contains(r.data, String(row.data.page_id));
      }) : resource
        ? selectErasureRows(rows, resource).filter((r) => r !== row)
        : rows.filter((r) => {
            if (r === row) return false;
            if (kind === "drafts" && unknownPrivateReference(r)) return true;
            if (kind === "drafts" && ["board_posts","board_comments","question_turns","question_feedback","agent_outcomes","agent_personal_pages","agent_personal_revisions","agent_requests","imports"].includes(r.table)) return true;
            // These copies belong to this exact private draft and are retired in the
            // same transaction, not independent retained consumers. Keep them in the
            // graph for source/history protection and lawful erasure discovery.
            if (
              kind === "drafts" &&
              r.data.owner_id === row.data.owner_id &&
              (([
                "workflow_draft_revision_history",
                "workflow_draft_save_mutations",
              ].includes(r.table) &&
                r.data.draft_id === id) ||
                (r.table === "workflow_draft_recovery_grants" &&
                  (r.data.binding as { id?: string })?.id === id))
            )
              return false;
            return contains(r.data, id);
          });
      const legal =
        classHolds.some((h) => h.content_class === kind) ||
        holds.some((h) =>
          h.resource_kind === "workspace"
            ? !String(h.id).startsWith("retention-class-") ||
              h.id === `retention-class-${kind}`
            : selectErasureRows(rows, {
                kind: h.resource_kind,
                id: h.resource_id,
              }).includes(row),
        );
      if (legal) reasons.push("LEGAL_HOLD");
      if (dependencies.length) reasons.push("RETAINED_REFERENCE");
      if (kind === "publishedVersions") {
        const pageId = String(row.data.page_id), version = Number(row.data.number);
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(pageId) || !Number.isSafeInteger(version)) reasons.push("UNKNOWN_IDENTITY");
        if (rows.some(r => r.table === "versions" && r.data.page_id === pageId && Number(r.data.number) > version) === false) reasons.push("CURRENT_VERSION");
        if (shares.some(s => s.page_id === pageId && s.version === version)) reasons.push("RETAINED_REFERENCE");
        if (rows.some(r => unknownPrivateReference(r) || r.table === "board_posts" || r.table === "board_comments" || (["question_turns","question_feedback","agent_outcomes","agent_personal_pages","agent_personal_revisions","agent_requests"].includes(r.table) && !contains(r.data, pageId)))) reasons.push("UNKNOWN_REFERENCE");
      } else if (row.table === "storage_snapshots") {
        const sourceId=String(row.data.source_id), blobId=String(row.data.blob_id), hash=String(row.data.content_hash);
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(sourceId) || !/^[a-f0-9]{64}$/.test(hash)) reasons.push("UNKNOWN_IDENTITY");
        const newer=rows.some(r => r.table === "storage_snapshots" && r.data.source_id === sourceId && (new Date(String(r.data.created_at)).getTime() > new Date(String(row.data.created_at)).getTime() || (r.data.created_at === row.data.created_at && String(r.data.id) > String(row.data.id))));
        if (!newer) reasons.push("CURRENT_VERSION");
        const blob=(await db.query("SELECT parent_kind,parent_id,sha256 FROM storage_blobs WHERE workspace_id=$1 AND id=$2",[workspaceId,blobId])).rows[0];
        if (!blob || blob.parent_kind !== "source" || blob.parent_id !== sourceId || blob.sha256 !== hash) reasons.push("UNKNOWN_REFERENCE");
        const live=(await db.query(`SELECT 1 FROM storage_attachment_slots WHERE workspace_id=$1 AND head_id=$2 UNION ALL SELECT 1 FROM storage_attachment_versions WHERE workspace_id=$1 AND blob_id=$2 UNION ALL SELECT 1 FROM storage_attachment_links WHERE workspace_id=$1 AND blob_id=$2 UNION ALL SELECT 1 FROM storage_tickets WHERE workspace_id=$1 AND blob_id=$2 AND NOT revoked UNION ALL SELECT 1 FROM storage_snapshots WHERE workspace_id=$1 AND blob_id=$2 AND id<>$3 LIMIT 1`,[workspaceId,blobId,id])).rowCount;
        if (live || storage.some((ref: {sha256:string;owner_id:string}) => ref.sha256===hash && ref.owner_id!==sourceId)) reasons.push("RETAINED_REFERENCE");
        if (rows.some(r => unknownPrivateReference(r) || r.table === "board_posts" || r.table === "board_comments" || (["question_turns","question_feedback","agent_outcomes","agent_personal_pages","agent_personal_revisions","agent_requests"].includes(r.table) && !contains(r.data,sourceId)))) reasons.push("UNKNOWN_REFERENCE");
      } else if (kind !== "drafts") reasons.push("IMMUTABLE_HISTORY_REQUIRES_REVIEWED_PRUNING");
      records.push({
        kind,
        id,
        ...(kind === "publishedVersions" ? { pageId: String(row.data.page_id), version: Number(row.data.number) } : {}),
        ...(row.table === "storage_snapshots" ? {sourceId:String(row.data.source_id),blobId:String(row.data.blob_id),contentHash:String(row.data.content_hash)} : {}),
        ...(kind === "drafts"
          ? {
              ownerId: String(row.data.owner_id),
              revision: Number(row.data.revision),
            }
          : {}),
        eligible: reasons.length === 0,
        reasons,
        retainedBy: dependencies.filter(r=>visible.has(r)).map((r) => ({
          table: r.table,
          id: String(r.data.id ?? r.data.page_id ?? r.locator),
        })),
      });
      // Administrators retain the existing draft management metadata. Private runtime
      // results and archived source snapshots follow the current resource/owner check.
      if (!viewer || visible.has(row) || row.table === "workflow_drafts" ||
          (row.table === "storage_snapshots" && readableResources.has("source:" + row.data.source_id)) ||
          (row.table === "runtime_answers" && readableAnswers.has(id)) ||
          (["runtime_jobs","runtime_lints"].includes(row.table) && row.data.principal_id === viewer.principalId))
        displayed.push(records[records.length-1]);
    }
    const counts = {
      eligible: displayed.filter((r) => r.eligible).length,
      blocked: displayed.filter((r) => !r.eligible).length,
      drafts: displayed.filter((r) => r.kind === "drafts").length,
      publishedVersions: displayed.filter((r) => r.kind === "publishedVersions")
        .length,
      sourceVersions: displayed.filter((r) => r.kind === "sourceVersions").length,
      runtimeResults: displayed.filter((r) => r.kind === "runtimeResults").length,
      storageReferences: viewer ? storage.filter(ref => ref.owner_kind === "resource" && readableResources.has(ref.parent_kind + ":" + ref.owner_id)).length : storage.length,
    };
    // Includes actual reference rows, including newly arrived/out-of-order jobs.
    // Excludes wall-clock milliseconds: only eligibility boundary transitions matter.
    const hash = fingerprint({
      current,
      rows,
      storage,
      holds,
      classHolds,
      shares,
      records: records.map(({retainedBy: _display, ...record}) => record),
    });
    return {
      hash,
      policyRevision: current.revision,
      policy: current.policy,
      counts,
      records: includeAllRecords ? records : displayed,
    };
  }
  async previewRetention(ctx: Context) {
    return this.run(ctx, (db) => this.preview(db, ctx.workspaceId, ctx), true);
  }
  private async assertCandidateAccess(db: PoolClient, ctx: Context | undefined, preview: Awaited<ReturnType<ContentRetentionService["preview"]>>) {
    const eligible = preview.records.filter(r=>r.eligible);
    if (!ctx && eligible.length) throw Error("RETENTION_RESOURCE_IDENTITY_REQUIRED");
    const rows = eligible.some(r=>r.kind === "drafts") ? await inventory(db, ctx!.workspaceId) : [];
    for (const r of eligible) {
      if (r.kind === "drafts") {
        if (!ctx) throw Error("RETENTION_RESOURCE_IDENTITY_REQUIRED");
        const copies = rows.filter(x => x.data.owner_id === r.ownerId && ((x.table === "workflow_drafts" && x.data.id === r.id) || (["workflow_draft_revision_history", "workflow_draft_save_mutations"].includes(x.table) && x.data.draft_id === r.id) || (x.table === "workflow_draft_recovery_grants" && (x.data.binding as {id?:string})?.id === r.id)));
        const pending: string[] = [], sources = new Set<string>();
        for (const copy of copies) {
          const data = (copy.data.data ?? copy.data.result ?? copy.data.binding) as {pageId?:string;sourceIds?:string[];dependencyVersions?:Record<string,number>};
          if (data?.pageId) pending.push(data.pageId);
          for (const id of data?.sourceIds ?? []) sources.add(id);
          pending.push(...Object.keys(data?.dependencyVersions ?? {}));
        }
        const seen = new Set<string>();
        while (pending.length) {
          const id = pending.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          await authorizeActionDb(db,ctx,"knowledge.read",{kind:"page",id});
          const versions=rows.filter(x=>x.table==="versions" && x.data.page_id===id);
          if (!versions.length) throw Error("NOT_FOUND");
          for (const version of versions) {
            await authorizeActionDb(db,ctx,"knowledge.read",{kind:"page",id,version:Number(version.data.number)});
            const data=version.data.data as {sourceIds?:string[];pageIds?:string[];provenance?:{sourceIds?:string[];pageIds?:string[]};dependencyVersions?:Record<string,number>};
            for (const source of [...(data.sourceIds ?? []),...(data.provenance?.sourceIds ?? [])]) sources.add(source);
            pending.push(...(data.pageIds ?? []),...(data.provenance?.pageIds ?? []),...Object.keys(data.dependencyVersions ?? {}));
          }
        }
        for (const id of sources) await authorizeActionDb(db,ctx,"knowledge.read",{kind:"source",id});
      }
      if (r.kind === "publishedVersions" && r.pageId && r.version) {
        if (!ctx) throw Error("RETENTION_RESOURCE_IDENTITY_REQUIRED");
        await authorizeActionDb(db,ctx,"knowledge.read",{kind:"page",id:r.pageId,version:r.version});
      }
      if (r.kind === "sourceVersions" && r.sourceId) {
        if (!ctx) throw Error("RETENTION_RESOURCE_IDENTITY_REQUIRED");
        await authorizeActionDb(db,ctx,"knowledge.read",{kind:"source",id:r.sourceId});
      }
    }
  }
  private async execute(
    db: PoolClient,
    workspaceId: string,
    actor: string,
    preview: Awaited<ReturnType<ContentRetentionService["preview"]>>,
  ) {
    let deleted = 0, physicalPurgePending = 0;
    for (const r of preview.records.filter((r) => r.eligible)) {
      if (r.kind === "sourceVersions" && r.sourceId && r.blobId && r.contentHash) {
        await db.query("INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,'source-snapshot',$2,$3,$4,$5) ON CONFLICT DO NOTHING",[workspaceId,`${r.sourceId}/${r.contentHash}`,JSON.stringify([r.contentHash]),preview.hash,actor]);
        const removed=await db.query("DELETE FROM storage_snapshots WHERE workspace_id=$1 AND id=$2 AND blob_id=$3 RETURNING id",[workspaceId,r.id,r.blobId]);
        if (!removed.rowCount) throw Error("RETENTION_PREVIEW_STALE");
        await db.query("DELETE FROM storage_tickets WHERE workspace_id=$1 AND blob_id=$2 AND revoked",[workspaceId,r.blobId]);
        if (!(await db.query("DELETE FROM storage_blobs WHERE workspace_id=$1 AND id=$2 RETURNING id",[workspaceId,r.blobId])).rowCount) throw Error("RETENTION_PREVIEW_STALE");
        deleted++; physicalPurgePending++; continue;
      }
      if (r.kind === "publishedVersions") {
        const artifactId = `${r.pageId}/${r.version}`;
        await db.query("INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,'published-version',$2,'[]',$3,$4) ON CONFLICT DO NOTHING", [workspaceId,artifactId,preview.hash,actor]);
        const removed = await db.query("DELETE FROM versions WHERE workspace_id=$1 AND page_id=$2 AND number=$3 RETURNING number",[workspaceId,r.pageId,r.version]);
        if (!removed.rowCount) throw Error("RETENTION_PREVIEW_STALE");
        deleted++;
        continue;
      }
      const removed = await db.query(
        "DELETE FROM workflow_drafts WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 AND revision=$4 RETURNING id",
        [workspaceId, r.ownerId, r.id, r.revision],
      );
      if (!removed.rowCount) throw Error("RETENTION_PREVIEW_STALE");
      await db.query(
        "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,'draft',$2,'[]',$3,$4) ON CONFLICT DO NOTHING",
        [workspaceId, draftRetirementId(r.ownerId!, r.id), preview.hash, actor],
      );
      await db.query(
        "DELETE FROM workflow_draft_revision_history WHERE workspace_id=$1 AND owner_id=$2 AND draft_id=$3",
        [workspaceId, r.ownerId, r.id],
      );
      await db.query(
        "DELETE FROM workflow_draft_save_mutations WHERE workspace_id=$1 AND owner_id=$2 AND draft_id=$3",
        [workspaceId, r.ownerId, r.id],
      );
      await db.query(
        "DELETE FROM workflow_draft_recovery_grants WHERE workspace_id=$1 AND owner_id=$2 AND binding->>'id'=$3",
        [workspaceId, r.ownerId, r.id],
      );
      deleted++;
    }
    const receipt = {
      id: randomUUID(),
      status: deleted && !physicalPurgePending ? ("completed" as const) : ("blocked" as const),
      deleted,
      physicalPurgePending,
      allCopiesErased: false,
      blocked: preview.counts.blocked,
      previewHash: preview.hash,
      policyRevision: preview.policyRevision,
    };
    await db.query(
      "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [
        workspaceId,
        receipt.id,
        preview.hash,
        preview.policyRevision,
        receipt.status,
        actor,
        receipt,
      ],
    );
    await appendOperationalAudit(
      db,
      { workspaceId, principalId: actor },
      { operation: "retention.execute" },
    );
    return receipt;
  }
  async executeRetention(ctx: Context, input: unknown) {
    const d = z
      .object({
        previewHash: z.string().regex(/^[a-f0-9]{64}$/),
        policyRevision: z.number().int().positive(),
      })
      .strict()
      .parse(input);
    let authorized = false;
    try {
      return await this.run(ctx, async (db) => {
        authorized = true;
        const preview = await this.preview(db, ctx.workspaceId, ctx, true);
        if (preview.policyRevision !== d.policyRevision)
          throw Error("STALE_VERSION");
        if (preview.hash !== d.previewHash)
          throw Error("RETENTION_PREVIEW_STALE");
        await this.assertCandidateAccess(db,ctx,preview);
        return this.execute(db, ctx.workspaceId, ctx.principalId, preview);
      });
    } catch (e) {
      // Business changes and tombstones roll back together. Record the failed
      // attempt separately only after fresh authorization; never log raw content.
      if (authorized)
        await this.run(ctx, async (db) => {
          await db.query(
            "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,'failed',$5,$6)",
            [
              ctx.workspaceId,
              randomUUID(),
              d.previewHash,
              d.policyRevision,
              ctx.principalId,
              {
                code:
                  e instanceof Error &&
                  [
                    "STALE_VERSION",
                    "RETENTION_PREVIEW_STALE",
                    "RETENTION_GRAPH_BOUND",
                  ].includes(e.message)
                    ? e.message
                    : "RETENTION_EXECUTION_FAILED",
              },
            ],
          );
        });
      throw e;
    }
  }
  async setHold(ctx: Context, input: unknown) {
    const d = z
      .object({
        contentClass: z.enum([
          "drafts",
          "publishedVersions",
          "sourceVersions",
          "runtimeResults",
        ]),
        enabled: z.boolean(),
        reason: z.string().trim().min(1).max(2000),
        expectedPolicyRevision: z.number().int().nonnegative(),
      })
      .strict()
      .parse(input);
    return this.run(ctx, async (db) => {
      if (
        (await this.current(db, ctx.workspaceId)).revision !==
        d.expectedPolicyRevision
      )
        throw Error("STALE_VERSION");
      if (d.enabled)
        await db.query(
          "INSERT INTO content_retention_holds(workspace_id,content_class,reason,placed_by) VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,content_class) DO UPDATE SET reason=excluded.reason,placed_by=excluded.placed_by",
          [ctx.workspaceId, d.contentClass, d.reason, ctx.principalId],
        );
      else
        await db.query(
          "DELETE FROM content_retention_holds WHERE workspace_id=$1 AND content_class=$2",
          [ctx.workspaceId, d.contentClass],
        );
      // An explicit release also records the decision for a legacy class row
      // which never had a mirror. A colliding resource hold stays intact.
      const sequence = await appendOperationalAudit(db, ctx, {
        operation: d.enabled
          ? "retention.hold.place"
          : "retention.hold.release",
      });
      const mirror = await db.query(
        `INSERT INTO operations_legal_holds AS h(workspace_id,id,resource_kind,resource_id,active,placed_by,class_release_sequence)
         VALUES($1,$2,'workspace',$1,$3,$4,$5)
         ON CONFLICT(workspace_id,id) DO UPDATE SET active=excluded.active,
           class_release_sequence=excluded.class_release_sequence,
           placed_by=CASE WHEN excluded.active THEN excluded.placed_by ELSE h.placed_by END
         WHERE h.resource_kind='workspace' AND h.resource_id=h.workspace_id`,
        [ctx.workspaceId, `retention-class-${d.contentClass}`, d.enabled, ctx.principalId, d.enabled ? null : sequence],
      );
      if (!mirror.rowCount) throw Error("RETENTION_HOLD_SCOPE_CONFLICT");
      return { contentClass: d.contentClass, enabled: d.enabled };
    });
  }
  /** Only a host-configured service guard may call this on the worker's already
   * fenced transaction. No network, second client or nested transaction. */
  async executeDurable(db: PoolClient, ctx: Context, expectedPolicyRevision: number) {
    if (!ctx.credentialId || !this.options.workerGuard || !(await this.options.workerGuard(db,ctx.workspaceId,ctx)))
      throw Error("RETENTION_WORKER_NOT_AUTHORIZED");
    const current=await this.current(db,ctx.workspaceId);
    if (!current.policy.enabled || current.revision!==expectedPolicyRevision) throw Error("RETENTION_POLICY_CHANGED");
    const gate=(await db.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted AND classid=0 AND objid=$1 AND mode='ExclusiveLock'",[MUTATION_GATE])).rowCount;
    if (!gate) throw Error("RETENTION_EXCLUSIVE_GATE_REQUIRED");
    const preview=await this.preview(db,ctx.workspaceId);
    await this.assertCandidateAccess(db,ctx,preview);
    return this.execute(db,ctx.workspaceId,ctx.principalId,preview);
  }
  /** Host's existing periodic coordinator calls this; no daemon, OS service or fake privileged user. */
  async retentionTick(workspaceId: string) {
    let authorized = false,
      policyRevision = 0,
      previewHash = "0".repeat(64);
    try {
      return await retentionTransaction(this.pool, workspaceId, async (db) => {
        const current = await this.current(db, workspaceId);
        if (!current.policy.enabled) return { status: "disabled" as const };
        if (
          !this.options.serviceName ||
          !this.options.workerGuard ||
          !(await this.options.workerGuard(db, workspaceId))
        )
          throw Error("RETENTION_WORKER_NOT_AUTHORIZED");
        authorized = true;
        policyRevision = current.revision;
        const preview = await this.preview(db, workspaceId);
        previewHash = preview.hash;
        await this.assertCandidateAccess(db,undefined,preview);
        return this.execute(db, workspaceId, this.options.serviceName, preview);
      });
    } catch (e) {
      if (authorized)
        await retentionTransaction(this.pool, workspaceId, async (db) => {
          if (
            !this.options.workerGuard ||
            !(await this.options.workerGuard(db, workspaceId))
          )
            throw Error("RETENTION_WORKER_NOT_AUTHORIZED");
          await db.query(
            "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,'failed',$5,$6)",
            [
              workspaceId,
              randomUUID(),
              previewHash,
              policyRevision,
              this.options.serviceName,
              {
                code: "RETENTION_EXECUTION_FAILED",
                previewAvailable: previewHash !== "0".repeat(64),
              },
            ],
          );
        });
      throw e;
    }
  }
  async receipts(ctx: Context) {
    return this.run(ctx, async db => {
      const canSee = granular.currentSelectionVisibility(db,ctx);
      const items = [];
      let before: {at:string; id:string}|undefined;
      while (items.length < 500) {
        const page = (await db.query(
          `SELECT id,preview_hash,policy_revision,status,actor,details,created_at,created_at::text AS cursor_at
           FROM content_retention_receipts WHERE workspace_id=$1 AND
           ($2::timestamptz IS NULL OR (created_at,id) < ($2::timestamptz,$3::text))
           ORDER BY created_at DESC,id DESC LIMIT 100`,
          [ctx.workspaceId,before?.at ?? null,before?.id ?? ""],
        )).rows;
        for (const {cursor_at,...receipt} of page) {
          // These immutable blocked receipts record exact selectors and per-selector
          // reasons. A previous authorization cannot release them after revocation.
          if (!receipt.details || typeof receipt.details !== "object" || Array.isArray(receipt.details)) continue;
          if ("selection" in receipt.details || "reasons" in receipt.details) {
            if (!(await canSee(receipt.details.selection))) continue;
          }
          // Historic ordinary receipts carry a workspace-wide blocked count. Current
          // readers cannot reconstruct which old candidates they could still inspect.
          const {blocked:_workspaceBlocked, ...details} = receipt.details;
          items.push({...receipt, details});
          if (items.length === 500) break;
        }
        if (page.length < 100) break;
        const last=page[page.length-1];
        before={at:last.cursor_at,id:last.id};
      }
      return {items};
    }, true);
  }
  private async prepareSharedProofs(ctx:Context,input:unknown):Promise<SharedRoomProofs> {
    if(ctx.credentialId||ctx.agent||!ctx.authorization?.sessionId)return new Set();
    const items=await this.authorizedCapture(ctx,async db=>{
      await granular.guardPlanPruning(db,ctx,input);
      return granular.captureSharedRoomInspections(db,ctx);
    });
    try {return await inspectPreparedSharedRooms(items,ctx.requestSignal);} finally {items.length=0;}
  }
  private async preparePlanProofs(ctx:Context,input:unknown,operation:"review"|"execute",onAdmitted?:()=>void):Promise<{proofs?:SharedRoomProofs;executed:boolean}> {
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    const status=async(db:PoolClient)=>{
      const {p}=operation==="review" ? await granular.guardReviewPruning(db,ctx,input) : await granular.guardExecutePruning(db,ctx,input);
      const selection=granular.selectionSchema.safeParse({selection:p.selection});
      return {executed:operation==="execute"&&p.state==="executed",hasAttachment:selection.success&&selection.data.selection.some(s=>s.kind==="attachment-version")};
    };
    // Strict DTO, current actor/state/owner and reviewer are checked before
    // any admission wait. The final transaction repeats the same guard.
    const initial=await this.authorizedTransaction(ctx,async db=>{onAdmitted?.();return status(db);});
    if(initial.executed||!initial.hasAttachment||ctx.credentialId||ctx.agent||!ctx.authorization?.sessionId)return {executed:initial.executed};
    const items=await this.authorizedCapture(ctx,async db=>{
      const current=await status(db);
      return !current.executed&&current.hasAttachment?granular.captureSharedRoomInspections(db,ctx):[];
    });
    try {return {proofs:await inspectPreparedSharedRooms(items,ctx.requestSignal),executed:false};} finally {items.length=0;}
  }
  async previewPruning(ctx: Context, input: unknown) {
    const selection=granular.selectionSchema.safeParse(input);
    if(!selection.success)return this.run(ctx,(db)=>granular.previewPruning(db,ctx,input),true);
    if(selection.data.selection.some(s=>s.kind==="attachment-version"))
      return this.readWithSharedProofs(ctx,(db,proofs)=>granular.previewPruning(db,ctx,input,false,undefined,proofs));
    return this.readPruningWithoutSharedProofs(ctx,(db)=>granular.previewPruning(db,ctx,input));
  }
  async planPruning(ctx: Context, input: unknown) {
    assertRequestActive(ctx);await ctx.authorization?.revalidate();
    const selection=await this.authorizedTransaction(ctx,db=>granular.guardPlanPruning(db,ctx,input));
    const proofs=selection.selection.some(s=>s.kind==="attachment-version") ? await this.prepareSharedProofs(ctx,input) : undefined;
    try { return await this.runPruningMutation(ctx, (db) => granular.planPruning(db, ctx, input, proofs)); }
    catch (error) {
      if (error instanceof Error && error.message === "RETENTION_SELECTION_BLOCKED")
        await this.runPruningMutation(ctx, async db => {
          const d=z.object({selection:z.unknown(),previewHash:z.string().regex(/^[a-f0-9]{64}$/),policyRevision:z.number().int().nonnegative()}).strict().parse(input);
          const selection=granular.selectionSchema.parse({selection:d.selection}).selection;
          const current=await granular.previewPruning(db,ctx,{selection},false,undefined,proofs);
          await db.query("INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,'blocked',$5,$6)",[ctx.workspaceId,randomUUID(),d.previewHash,d.policyRevision,ctx.principalId,{code:"RETENTION_SELECTION_BLOCKED",selection,reasons:current.records.map(r=>({selection:r.selection,reasons:r.reasons})),allCopiesErased:false}]);
          await appendOperationalAudit(db,ctx,{operation:"retention.pruning.blocked"});
        });
      throw error;
    }
  }
  async reviewPruning(ctx: Context, input: unknown) {
    const prepared=await this.preparePlanProofs(ctx,input,"review");
    return this.runPruningMutation(ctx, (db) => granular.reviewPruning(db, ctx, input, prepared.proofs));
  }
  async executePruning(ctx: Context, input: unknown) {
    let admitted = false;
    try {
      const prepared=await this.preparePlanProofs(ctx,input,"execute",()=>{admitted=true;});
      if(prepared.executed)return await this.run(ctx,async db=>{
        admitted=true;const {p}=await granular.guardExecutePruning(db,ctx,input);
        if(p.state!=="executed")throw Error("RETENTION_PREVIEW_STALE");
        return p.receipt;
      });
      return await this.runPruningMutation(ctx, async (db) => {
        admitted = true;
        return granular.executePruning(db, ctx, input, prepared.proofs);
      });
    } catch (error) {
      if (admitted)
        await this.run(ctx, async (db) => {
          const d = z
            .object({
              planId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
              previewHash: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict()
            .safeParse(input);
          if (!d.success) return;
          const plan = (
            await db.query(
              "SELECT state,preview_hash,policy_revision,receipt FROM content_retention_plans WHERE workspace_id=$1 AND id=$2 AND requested_by=$3",
              [ctx.workspaceId, d.data.planId, ctx.principalId],
            )
          ).rows[0];
          // Another actor, changed approval, or an inconclusive state is not
          // evidence that this exact execution failed. The global gate keeps
          // this reconciliation and any failure receipt atomic.
          if (!plan || plan.preview_hash !== d.data.previewHash) return;
          if (plan.state === "executed") {
            const saved = z.object({id:z.string().uuid(),status:z.enum(["completed","blocked"]),previewHash:z.string(),policyRevision:z.number()}).passthrough().safeParse(plan.receipt);
            if (saved.success && saved.data.previewHash === d.data.previewHash && saved.data.policyRevision === plan.policy_revision) {
              const committed = await db.query(
                "SELECT 1 FROM content_retention_receipts WHERE workspace_id=$1 AND id=$2 AND preview_hash=$3 AND policy_revision=$4 AND actor=$5 AND status=$6 AND details=$7::jsonb",
                [ctx.workspaceId,saved.data.id,d.data.previewHash,plan.policy_revision,ctx.principalId,saved.data.status,JSON.stringify(plan.receipt)],
              );
              if (committed.rowCount === 1) return; // The original transaction committed.
            }
            return; // Corrupt/missing receipt: outcome is unknown, not a failure.
          }
          if (plan.state !== "approved") return;
          const code =
            error instanceof Error && /^[A-Z_]+$/.test(error.message)
              ? error.message
              : "RETENTION_EXECUTION_FAILED";
          await db.query(
            "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,$4,'failed',$5,$6)",
            [
              ctx.workspaceId,
              randomUUID(),
              d.data.previewHash,
              plan.policy_revision,
              ctx.principalId,
              { planId: d.data.planId, code, allCopiesErased: false },
            ],
          );
        });
      throw error;
    }
  }
  async listPruning(ctx: Context) {
    return this.readWithSharedProofs(ctx,(db,proofs)=>granular.listPruning(db,ctx,proofs),true);
  }
  async replayRetirements(db: PoolClient, workspaceId: string) {
    return replayRetentionTombstones(db, workspaceId);
  }
}
