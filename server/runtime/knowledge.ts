import { pageVisibility } from "../page-reads";
import { visibleReplacementTarget } from "../workflows/replacement";
import { changesetDetailDb } from "../publication";
import {
  bindCandidates,
  rejectedFeedback,
  assertChangedAfterRejection,
  sourceCorrections,
  humanDecisions,
} from "./ingest-lineage";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  proposalCandidateInput,
  type ProposalCandidate,
} from "../refinement/logic";
import type { Pool, PoolClient } from "pg";
import type { State, Source, Page, Version } from "../../src/domain/types";
import {
  compileOffline,
  answerOffline,
  fileAnswer,
  memory,
  current,
  draftOf,
  lintWiki,
  saveAnswer,
  retrieve,
  type Mode,
  type Answer,
  type Draft,
  type Batch,
} from "../../src/domain/wiki";
import { transaction } from "../database";
import { loadState, membership, readers, audit } from "../repository";
import { KnowledgeService, type Context } from "../service";
import { digest, propose, assertUnprotectedModelTargets } from "../publication";
import { querySelectionDb } from "../questions/scope";
import type { QueryScope } from "./schema";
import { answerOutput, drafts } from "./schema";
import { callModel, type ModelCall, type ModelOptions } from "./model";
import { authorizeManaged, effectiveAccess } from "../access/index";
import { ImportService } from "../imports/service";
import { bindModelTransmission } from "../policy/binding";
import { assertFeature } from "../policy/features";
import type { TrustedQuestionContext } from "../questions/service";
import {
  captureEnvelope,
  assertEnvelope,
  fingerprint,
  visiblePageIds,
  type InputEnvelope,
} from "../provenance";

/** Server-owned capability; never accepted from an HTTP/MCP request. */
export type TrustedEvaluationIngest = {
  validate: (
    input: { sources: (Source | undefined)[]; pages: unknown[] },
    envelope: InputEnvelope,
    rules: string,
  ) => Promise<void> | void;
  rules: string;
  signal?: AbortSignal;
};
export type TrustedEvaluationQuery = {
  validate: (
    input: {
      question: string;
      pages: { id: string; title: string; version: number; content: string }[];
    },
    envelope: InputEnvelope,
    rules: string,
  ) => Promise<void> | void;
  rules: string;
  signal?: AbortSignal;
};
export type ProposalReference = { id: string; hash: string };
export type NoChanges = {
  noChanges: true;
  outcome: "no-changes";
  sourceIds: string[];
  checkedPageIds: string[];
  processedSourceIds: [];
};
export type IngestResult = ProposalReference | NoChanges;
function contentFingerprint(d: Draft) {
  return digest({
    title: d.title,
    summary: d.summary,
    content: d.content,
    scope: d.scope,
    links: [...d.links].sort(),
    facts: [...d.facts].sort((a, b) => digest(a).localeCompare(digest(b))),
    sourceIds: [...d.sourceIds].sort(),
  });
}
export interface RuntimeExecution {
  modelWasUsed: () => boolean;
  producer: (
    mode: "offline" | "model",
    db?: PoolClient,
  ) => Promise<NonNullable<Version["producer"]>>;
  modelResult: (
    operation: "ingest" | "query" | "semantic-lint",
    call: () => Promise<unknown>,
  ) => Promise<unknown>;
  selectState?: (state: State) => State;
  captureInputs: (
    db: PoolClient,
    pageIds: string[],
    sourceIds: string[],
  ) => Promise<void>;
  beforeWrite: (db: PoolClient) => Promise<void>;
  completed: (stage: string) => Promise<unknown | undefined>;
  persist: <T>(
    db: PoolClient,
    stage: string,
    write: () => Promise<T>,
  ) => Promise<T>;
  proposalCreated: (
    db: PoolClient,
    result: { id: string; hash: string },
    updates: Draft[],
  ) => Promise<void>;
  maxChanges: number;
  modelOptions: ModelOptions;
}
/** Server-created by the questions adapter after current private owner/turn checks.
 * Never deserialize this capability or its callbacks from HTTP/MCP/job payloads.
 */
export interface TrustedQueryContext {
  messages: readonly {
    role: "user" | "assistant";
    content: string;
    turnId: string;
  }[];
  inputEnvelope: InputEnvelope;
  contextFingerprint: string;
  recheck: (db: PoolClient) => Promise<void>;
  onAnswerPersist?: (db: PoolClient, answer: Answer) => Promise<void>;
}
/** Recommendation eligibility narrows retrieval, not explicit read/history ACLs. */
export async function currentRecommendation(
  db: PoolClient,
  ctx: Context,
  pageId: string,
  at = new Date(),
): Promise<boolean> {
  await authorizeManaged(db, ctx, "knowledge.read", {
    kind: "page",
    id: pageId,
  });
  const row = (
    await db.query(
      "SELECT state,data FROM workflow_document_state WHERE workspace_id=$1 AND page_id=$2",
      [ctx.workspaceId, pageId],
    )
  ).rows[0];
  const date = row?.data.effectiveFrom;
  return (
    (!row || row.state === "active") &&
    !row?.data.replacementId &&
    (!date || (Number.isFinite(Date.parse(date)) && Date.parse(date) <= +at))
  );
}

export class RuntimeService {
  readonly core: KnowledgeService;
  readonly imports: ImportService;
  constructor(
    readonly pool: Pool,
    readonly model: ModelCall = callModel,
  ) {
    this.core = new KnowledgeService(pool);
    this.imports = new ImportService(pool, this);
  }
  async view(
    db: PoolClient,
    ctx: Context,
    execution?: RuntimeExecution,
    scope?: { pageIds: string[]; sourceIds: string[] },
  ) {
    await membership(db, ctx);
    const state = await loadState(db, ctx.workspaceId, scope);
    const fingerprint = digest(state);
    const allowed = async (kind: string, id: string) =>
      (await readers(db, ctx.workspaceId, kind, id)).includes(ctx.principalId);
    const sources: Source[] = [];
    for (const src of state.sources)
      if (await allowed("source", src.id)) sources.push(src);
    const sourceIds = new Set(sources.map((s) => s.id));
    const pages: Page[] = [];
    for (const p of state.pages)
      if (
        (await allowed("page", p.id)) &&
        current(p).sourceIds.every((id) => sourceIds.has(id))
      )
        pages.push({
          ...p,
          versions: p.versions.filter((v) =>
            v.sourceIds.every((id) => sourceIds.has(id)),
          ),
        });
    // The domain's demo role filter is not the server ACL. The filtered view is authoritative.
    // Revoke transitive link consumers too: their summaries/body can contain copied target titles.
    const knownIds = new Set(state.pages.map((p) => p.id));
    let visible = pages;
    for (;;) {
      const visibleIds = new Set(visible.map((p) => p.id));
      const next = visible.filter((p) =>
        (p.links ?? []).every((id) => !knownIds.has(id) || visibleIds.has(id)),
      );
      if (next.length === visible.length) break;
      visible = next;
    }
    const visibleIds = await visiblePageIds(db, ctx, state);
    const filtered: State = {
      ...state,
      role: "editor",
      sources,
      pages: visible.filter((p) => visibleIds.has(p.id)),
      knowledge: { batches: [], answers: [], issues: [] },
    };
    return {
      state: execution?.selectState
        ? execution.selectState(filtered)
        : filtered,
      fingerprint,
    };
  }
  async snapshot(ctx: Context) {
    return transaction(this.pool, ctx.workspaceId, (db) => this.view(db, ctx));
  }
  async sources(ctx: Context) {
    await transaction(this.pool, ctx.workspaceId, async (db) => {
      const legacy = ctx.authorization
        ? (await effectiveAccess(db, ctx)).legacyRole
        : undefined;
      await authorizeManaged(
        db,
        ctx,
        legacy ? "knowledge.read" : "changeset.propose",
      );
    });
    return (await this.snapshot(ctx)).state.sources;
  }
  async pageSummaries(ctx: Context, after = "", limit = 100, query = "") {
    await ctx.authorization?.revalidate();
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await membership(db, ctx);
      await authorizeManaged(db, ctx, "knowledge.read");
      type Summary = {
        id: string;
        title: string;
        summary: string;
        category: string;
        scope: string;
        version: number;
        lifecycle: string;
        effectiveFrom: string | null;
        reviewDue: string | null;
        reviewOverdue: boolean;
        replacementId: string | null;
        currentRecommendation: boolean;
      };
      const items: Summary[] = [];
      let cursor = after;
      const at = Date.now();
      while (items.length <= limit) {
        const rows = (
          await db.query(
            `SELECT p.id,p.data->>'title' AS title,p.data->>'summary' AS summary,
             p.data->>'category' AS category,p.data->>'scope' AS scope,v.number AS version,f.state,f.data
           FROM pages p JOIN LATERAL (
             SELECT number` +
              (query ? ",data->>'content' AS content" : "") +
              ` FROM versions
             WHERE workspace_id=p.workspace_id AND page_id=p.id ORDER BY number DESC LIMIT 1
           ) v ON true LEFT JOIN workflow_document_state f ON f.workspace_id=p.workspace_id AND f.page_id=p.id
           WHERE p.workspace_id=$1 AND p.id COLLATE "C">$2` +
              (query
                ? " AND strpos(lower(concat_ws(' ',p.data->>'title',p.data->>'summary',v.content)),lower($4))>0"
                : "") +
              ' ORDER BY p.id COLLATE "C" LIMIT $3',
            query
              ? [ctx.workspaceId, cursor, limit + 1, query]
              : [ctx.workspaceId, cursor, limit + 1],
          )
        ).rows;
        if (!rows.length) break;
        const visible = await pageVisibility(
          db,
          ctx,
          rows.flatMap((r) => [
            r.id,
            ...(r.data?.replacementId ? [r.data.replacementId] : []),
          ]),
        );
        for (const row of rows) {
          if (!visible.has(row.id)) continue;
          const flag = row.data ?? {};
          const replacement = await visibleReplacementTarget(
            db, ctx.workspaceId, row.id, flag.replacementId, async (id) => visible.get(id),
          );
          items.push({
            id: row.id,
            title: row.title,
            summary: row.summary,
            category: row.category,
            scope: row.scope,
            version: row.version,
            lifecycle: row.state ?? "active",
            effectiveFrom: flag.effectiveFrom ?? null,
            reviewDue: flag.reviewDue ?? null,
            reviewOverdue: !!flag.reviewDue && Date.parse(flag.reviewDue) < at,
            replacementId: replacement?.id ?? null,
            currentRecommendation:
              (!row.state || row.state === "active") &&
              !flag.replacementId &&
              (!flag.effectiveFrom || Date.parse(flag.effectiveFrom) <= at),
          });
          if (items.length > limit) break;
        }
        if (rows.length <= limit) break;
        cursor = rows.at(-1)!.id;
      }
      return {
        items: items.slice(0, limit),
        next: items.length > limit ? items[limit - 1].id : null,
      };
    }, undefined, "shared");
  }
  async pages(ctx: Context) {
    await ctx.authorization?.revalidate();
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await ctx.authorization?.assertSession(db);
      await authorizeManaged(db, ctx, "knowledge.read");
      const { state } = await this.view(db, ctx);
      const byId = new Map(state.pages.map(p => [p.id, p]));
      const flags = new Map((await db.query(
        "SELECT page_id,state,data FROM workflow_document_state WHERE workspace_id=$1",
        [ctx.workspaceId],
      )).rows.map((row) => [row.page_id, row]));
      const at = Date.now();
      const items = [];
      for (const p of state.pages) {
        const flag = flags.get(p.id);
        const data = flag?.data ?? {};
        const target = await visibleReplacementTarget(db, ctx.workspaceId, p.id, data.replacementId, async id => byId.get(id));
        items.push({
          id: p.id,
          title: p.title,
          category: p.category,
          summary: p.summary,
          scope: p.scope,
          version: current(p).number,
          content: current(p).content,
          lifecycle: flag?.state ?? "active",
          effectiveFrom: data.effectiveFrom ?? null,
          replacementId: target?.id ?? null,
          reviewDue: data.reviewDue ?? null,
          reviewOverdue: !!data.reviewDue && Date.parse(data.reviewDue) < at,
          currentRecommendation:
            (!flag || flag.state === "active") &&
            !data.replacementId &&
            (!data.effectiveFrom ||
              (Number.isFinite(Date.parse(data.effectiveFrom)) && Date.parse(data.effectiveFrom) <= at)),
        });
      }
      return items;
    });
  }
  async changeset(ctx: Context, id: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw Error("NOT_FOUND");
    await ctx.authorization?.revalidate();
    const read = () => transaction(this.pool, ctx.workspaceId, async (db) => {
      await ctx.authorization?.assertSession(db);
      return changesetDetailDb(db, ctx, id);
    });
    await read();
    await ctx.authorization?.revalidate();
    // The final asynchronous identity refresh must not release an older ACL projection.
    return read();
  }
  async changesets(ctx: Context) {
    return transaction(this.pool, ctx.workspaceId, (db) =>
      this.changesetsDb(db, ctx),
    );
  }
  private async changesetsDb(db: PoolClient, ctx: Context) {
    await authorizeManaged(db, ctx, "queue.triage");
    const { state } = await this.view(db, ctx);
    const ids = new Set(state.sources.map((s) => s.id));
    const pageIds = new Set(state.pages.map((p) => p.id));
    const result = await db.query(
      "SELECT b.id,b.hash,b.data,t.label AS triage FROM batches b LEFT JOIN access_triage t ON t.workspace_id=b.workspace_id AND t.batch_id=b.id WHERE b.workspace_id=$1 ORDER BY b.id",
      [ctx.workspaceId],
    );
    return result.rows
      .filter(
        (r) =>
          !r.data.requestAuthorizationPending &&
          (r.data as Batch).snapshots.every((s) => ids.has(s.id)) &&
          (r.data.authorityComparisons ?? []).every(
            (c: { baseline: { id: string }[]; proposed: { id: string }[] }) =>
              [...c.baseline, ...c.proposed].every((s) => ids.has(s.id)),
          ) &&
          (
            (r.data as Batch & { contextDependencyIds?: string[] })
              .contextDependencyIds ?? []
          ).every((id) => pageIds.has(id)) &&
          (r.data as Batch).updates.every(
            (d) =>
              d.sourceIds.every((id) => ids.has(id)) &&
              (d.baseVersion === 0 || pageIds.has(d.id)) &&
              d.links.every(
                (id) =>
                  pageIds.has(id) ||
                  (r.data as Batch).updates.some((x) => x.id === id),
              ),
          ),
      )
      .map((r) => ({
        id: r.id,
        hash: r.hash,
        status: r.data.status,
        updates: r.data.updates,
        ...(Array.isArray(r.data.versionMetadataChanges)
          ? {
              restoreRelationChanges: r.data.versionMetadataChanges
                .filter(
                  (p: { relationChanges?: { induced: string[] } }) =>
                    p.relationChanges?.induced.length,
                )
                .map(
                  (p: {
                    pageId: string;
                    relationChanges: { induced: string[] };
                  }) => ({
                    pageId: p.pageId,
                    relationChanges: { induced: p.relationChanges.induced },
                  }),
                ),
            }
          : {}),
        triage: r.triage ?? "untriaged",
        proposedBy: r.data.importAuthorId ?? r.data.proposedBy,
        ...(r.data.reviewFeedback
          ? { reviewFeedback: r.data.reviewFeedback }
          : {}),
        ...(r.data.authorityComparisons
          ? { authorityComparisons: r.data.authorityComparisons }
          : {}),
        ...(r.data.candidates ? { candidates: r.data.candidates } : {}),
        ...(r.data.evolutionReason
          ? { evolutionReason: r.data.evolutionReason }
          : {}),
        ...(Array.isArray(r.data.reviewWarnings) && r.data.reviewWarnings.length
          ? { reviewWarnings: r.data.reviewWarnings }
          : {}),
      }));
  }
  async triage(ctx: Context, id: string, label: string) {
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await authorizeManaged(db, ctx, "queue.triage");
      await ctx.authorization?.assertSession(db);
      if (!(await this.changesetsDb(db, ctx)).some((b) => b.id === id))
        throw Error("NOT_FOUND");
      await db.query(
        "INSERT INTO access_triage VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,batch_id) DO UPDATE SET principal_id=excluded.principal_id,label=excluded.label",
        [ctx.workspaceId, id, ctx.principalId, label],
      );
      await audit(db, ctx, "changeset.triage", id);
      return { ok: true };
    });
  }
  async job<T>(
    ctx: Context,
    operation: string,
    run: () => Promise<T>,
    execution?: RuntimeExecution,
  ): Promise<T> {
    if (execution) return run(); // Durable queue owns lifecycle; legacy HTTP fixtures retain old history.
    const id = randomUUID();
    await transaction(this.pool, ctx.workspaceId, async (db) => {
      await membership(db, ctx);
      await authorizeManaged(
        db,
        ctx,
        operation === "ingest" ? "changeset.propose" : "knowledge.read",
      );
      if (ctx.authorization || ctx.credentialId)
        await assertFeature(
          db,
          ctx,
          operation,
          undefined,
          operation === "ingest" ? "changeset.propose" : "knowledge.read",
        );
      const active = await db.query(
        "SELECT count(*)::integer AS n FROM runtime_jobs WHERE workspace_id=$1 AND status='running'",
        [ctx.workspaceId],
      );
      if (active.rows[0].n >= 2) throw Error("JOB_CAPACITY");
      await db.query(
        "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES($1,$2,$3,$4,'running')",
        [id, ctx.workspaceId, ctx.principalId, operation],
      );
    });
    try {
      const result = await run();
      await this.pool.query(
        "UPDATE runtime_jobs SET status='succeeded',finished_at=now() WHERE id=$1",
        [id],
      );
      return result;
    } catch (e) {
      const code =
        e instanceof Error && /^[A-Z_]+$/.test(e.message)
          ? e.message
          : "VALIDATION_FAILED";
      await this.pool.query(
        "UPDATE runtime_jobs SET status='failed',finished_at=now(),error_code=$2 WHERE id=$1",
        [id, code],
      );
      throw e;
    }
  }
  async ingest(
    ctx: Context,
    sourceIds: string[],
    mode: Mode,
  ): Promise<ProposalReference>;
  async ingest(
    ctx: Context,
    sourceIds: string[],
    mode: Mode,
    execution: RuntimeExecution,
  ): Promise<IngestResult>;
  async ingest(
    ctx: Context,
    sourceIds: string[],
    mode: Mode,
    execution?: RuntimeExecution,
  ) {
    return this.runIngest(ctx, sourceIds, mode, execution);
  }
  /** Trusted evaluation only: the guard is constructed in the server host. */
  async ingestForEvaluation(
    ctx: Context,
    sourceIds: string[],
    guard: TrustedEvaluationIngest,
  ) {
    return this.runIngest(ctx, sourceIds, "model", undefined, guard);
  }
  private async runIngest(
    ctx: Context,
    sourceIds: string[],
    mode: Mode,
    execution?: RuntimeExecution,
    evaluationGuard?: TrustedEvaluationIngest,
  ) {
    return this.job(
      ctx,
      "ingest",
      async () => {
        const done = await execution?.completed("ingest");
        if (done !== undefined) return done as IngestResult;
        const { state } = await transaction(
          this.pool,
          ctx.workspaceId,
          async (db) => {
            const snapshot = await this.view(db, ctx, execution);
            await execution?.captureInputs(
              db,
              snapshot.state.pages.map((p) => p.id),
              snapshot.state.sources.map((s) => s.id),
            );
            return snapshot;
          },
        );
        await transaction(this.pool, ctx.workspaceId, async (db) => {
          if ((await membership(db, ctx)) === "reader")
            throw Error("FORBIDDEN");
        });
        const sources = sourceIds.map((id) =>
          state.sources.find((s) => s.id === id),
        );
        if (sources.some((s) => !s)) throw Error("NOT_FOUND");
        if (
          sources.some((s) => s!.scope === "private") &&
          !(state as State & { serverPersonalSpace?: boolean })
            .serverPersonalSpace
        )
          throw Error("SOURCE_SCOPE_CONFLICT");
        let updates: Draft[];
        let candidates: ProposalCandidate[] = [];
        let evolutionReason: string | undefined;
        let decisions: Awaited<ReturnType<typeof humanDecisions>> = [];
        let feedback: Awaited<ReturnType<typeof rejectedFeedback>> = [];
        let dependencyIds: string[] = [];
        let recommendationIds: string[] = [];
        let recheckFeedback: ((db: PoolClient) => Promise<void>) | undefined;
        let inputEnvelope: InputEnvelope | undefined;
        let policyCheck: ((db: PoolClient) => Promise<void>) | undefined;
        if (mode === "model") {
          if (new Set(sources.map((s) => s!.scope)).size !== 1)
            throw Error("SOURCE_SCOPE_CONFLICT");
          const eligible = await transaction(
            this.pool,
            ctx.workspaceId,
            async (db) => {
              const ids = [];
              for (const p of state.pages)
                if (await currentRecommendation(db, ctx, p.id)) ids.push(p.id);
              return new Set(ids);
            },
          );
          const contextPages = state.pages.filter(
            (p) => p.scope === sources[0]!.scope && eligible.has(p.id),
          );
          recommendationIds = contextPages.map((p) => p.id);
          dependencyIds = recommendationIds;
          feedback = await transaction(this.pool, ctx.workspaceId, (db) =>
            rejectedFeedback(db, ctx, state, dependencyIds, sourceIds),
          );
          dependencyIds = [
            ...new Set([
              ...dependencyIds,
              ...feedback.flatMap((f) => f.envelope.pageIds),
            ]),
          ];
          const corrections = await transaction(
            this.pool,
            ctx.workspaceId,
            (db) => sourceCorrections(db, ctx, state, sourceIds),
          );
          const correctionSources = corrections.flatMap((c) => [
            c.original.id,
            c.replacement.id,
          ]);
          const feedbackSources = feedback.flatMap((f) => f.envelope.sourceIds);
          inputEnvelope = await transaction(this.pool, ctx.workspaceId, (db) =>
            captureEnvelope(db, ctx, state, dependencyIds, [
              ...new Set([
                ...sourceIds,
                ...feedbackSources,
                ...correctionSources,
              ]),
            ]),
          );
          decisions = await transaction(this.pool, ctx.workspaceId, (db) =>
            humanDecisions(db, ctx, dependencyIds),
          );
          const modelInput = {
            humanDecisions: decisions,
            sourceCorrections: corrections,
            reviewFeedback: feedback.map((f) => ({
              batchId: f.batchId,
              reason: f.reason,
              recordedBy: f.batch.reviewFeedback?.recordedBy,
              recordedAt: f.batch.reviewFeedback?.recordedAt,
              updates: f.batch.updates,
            })),
            sources,
            pages: contextPages.map((p) => ({
              ...p,
              versions: undefined,
              content: current(p).content,
              baseVersion: current(p).number,
            })),
          };
          if (evaluationGuard)
            await evaluationGuard.validate(
              modelInput,
              inputEnvelope,
              evaluationGuard.rules,
            );
          recheckFeedback = async (db) => {
            const currentState = (await this.view(db, ctx, execution)).state;
            const fresh = await rejectedFeedback(
              db,
              ctx,
              currentState,
              recommendationIds,
              sourceIds,
            );
            if (
              digest(fresh) !== digest(feedback) ||
              digest(await sourceCorrections(db, ctx, currentState, sourceIds)) !== digest(corrections) ||
              digest(await humanDecisions(db, ctx, dependencyIds)) !==
                digest(decisions)
            )
              throw Error("STALE_VERSION");
          };
          const modelOptions: ModelOptions = {
            ...execution?.modelOptions,
            ...(evaluationGuard
              ? {
                  signal: evaluationGuard.signal,
                  rules: evaluationGuard.rules,
                  beforeTransmission: async (endpoint: string) => {
                    await execution?.modelOptions.beforeTransmission?.(
                      endpoint,
                    );
                    await evaluationGuard.validate(
                      modelInput,
                      inputEnvelope!,
                      evaluationGuard.rules,
                    );
                  },
                }
              : {}),
            pool: this.pool,
            workspaceId: ctx.workspaceId,
            principalId: ctx.principalId,
            privatePersonalSpace:
              Boolean(
                (state as State & { serverPersonalSpace?: boolean })
                  .serverPersonalSpace,
              ) && sources.every((s) => s?.scope === "private"),
          };
          const beforeTransmission = modelOptions.beforeTransmission;
          modelOptions.beforeTransmission = async (endpoint) => {
            await beforeTransmission?.(endpoint);
            await transaction(this.pool, ctx.workspaceId, (db) =>
              recheckFeedback!(db),
            );
          };
          const binding = await bindModelTransmission(
            this.pool,
            ctx,
            "ingest",
            inputEnvelope,
            modelOptions,
          );
          policyCheck = binding.recheck;
          const data = execution
            ? await execution.modelResult("ingest", () =>
                this.model("ingest", modelInput, binding.options),
              )
            : await this.model("ingest", modelInput, binding.options);
          const proposed = (data as { updates: unknown }).updates;
          updates =
            Array.isArray(proposed) && proposed.length === 0
              ? []
              : drafts.parse(proposed);
          // All supplied context can influence prose. Preserve its source lineage even when the model omits it.
          const lineage = [
            ...inputEnvelope.sourceIds,
            ...contextPages.flatMap((p) => current(p).sourceIds),
          ];
          updates = updates.map((d) => ({
            ...d,
            sourceIds: [...new Set([...d.sourceIds, ...lineage])],
          }));
          candidates = bindCandidates(
            data,
            state.sources.filter((s) =>
              inputEnvelope!.sourceIds.includes(s.id),
            ),
            updates,
          );
          const reason = (data as { reason?: unknown }).reason;
          evolutionReason =
            typeof reason === "string"
              ? reason.trim().slice(0, 1000)
              : undefined;
        } else {
          // An empty workspace has no target topic. Bootstrap it as a proposal, never a direct publication.
          const synthetic = new Map<string, Page>();
          for (const s of sources as Source[])
            if (!state.pages.some((p) => p.id === s.targetPageId)) {
              synthetic.set(s.targetPageId, {
                id: s.targetPageId,
                title: s.project || "기본",
                summary: "편입 자료의 연결 주제",
                category: "주제",
                scope: s.scope,
                status: "미검증",
                owner: ctx.principalId,
                tags: [],
                favorite: false,
                reused: 0,
                links: [],
                facts: [],
                versions: [
                  {
                    id: randomUUID(),
                    number: 0,
                    content: "# " + (s.project || "기본"),
                    sourceIds: [],
                    author: ctx.principalId,
                    reason: "bootstrap proposal",
                    at: new Date().toISOString(),
                  },
                ],
              });
            }
          updates = compileOffline(
            { ...state, pages: [...state.pages, ...synthetic.values()] },
            sourceIds,
          );
        }
        // The structural compiler reads these existing targets and linked summaries;
        // new target IDs are fenced by createBatch's base-version check.
        if (mode === "offline") {
          const consulted = new Set(updates.flatMap((d) => [d.id, ...d.links]));
          const pageIds = state.pages.filter((p) => consulted.has(p.id)).map((p) => p.id);
          inputEnvelope = await transaction(this.pool, ctx.workspaceId, (db) =>
            captureEnvelope(db, ctx, state, pageIds, sourceIds),
          );
        }
        updates = updates.filter((d) => {
          const p = state.pages.find((p) => p.id === d.id);
          if (!p) return true;
          if (d.baseVersion !== current(p).number) throw Error("STALE_VERSION");
          return contentFingerprint(d) !== contentFingerprint(draftOf(p));
        });
        if (mode === "model" || execution)
          await ctx.authorization?.revalidate();
        if (!updates.length) {
          const validateNoChanges = async (db: PoolClient) => {
            await policyCheck?.(db);
            await ctx.authorization?.assertSession(db);
            if (inputEnvelope)
              await assertEnvelope(db, ctx, await loadState(db, ctx.workspaceId), inputEnvelope);
            await recheckFeedback?.(db);
            for (const id of recommendationIds)
              if (!(await currentRecommendation(db, ctx, id))) throw Error("STALE_VERSION");
          };
          if (!execution) {
            await transaction(this.pool, ctx.workspaceId, validateNoChanges);
            throw Error("NO_CHANGES");
          }
          const noChanges: NoChanges = {
            noChanges: true,
            outcome: "no-changes",
            sourceIds: [...sourceIds],
            checkedPageIds: state.pages.map((p) => p.id),
            processedSourceIds: [],
          };
          return transaction(this.pool, ctx.workspaceId, async (db) => {
            await validateNoChanges(db);
            await execution.beforeWrite(db);
            return execution.persist(db, "ingest", async () => noChanges);
          });
        }
        candidates = candidates.filter((c) =>
          updates.some((d) => d.id === c.pageId),
        );
        if (mode === "model")
          assertChangedAfterRejection(feedback, updates, sources as Source[]);
        if (execution && updates.length > execution.maxChanges)
          throw Error("CHANGE_LIMIT");
        const producer = execution
          ? await execution.producer(mode)
          : mode === "model"
            ? { kind: "model" as const, provider: null, model: null }
            : { kind: "structural" as const };
        let result: { id: string; hash: string };
        try {
          result = await propose(
            this.pool,
            ctx,
            drafts.parse(updates),
            sourceIds,
            {
              mode,
              candidates,
              evolutionReason,
              dependencyIds,
              inputEnvelope,
              producer,
              requestAuthorizationPending:
                mode === "model" && Boolean(ctx.authorization) && !execution,
              onCreated: async (db, result) => {
                await policyCheck?.(db);
                if (mode === "model") {
                  await assertUnprotectedModelTargets(
                    db,
                    ctx.workspaceId,
                    updates,
                  );
                  await recheckFeedback?.(db);
                  assertChangedAfterRejection(
                    feedback,
                    updates,
                    sources as Source[],
                  );
                }
                if (ctx.authorization || ctx.credentialId)
                  await assertFeature(
                    db,
                    ctx,
                    "ingest",
                    undefined,
                    "changeset.propose",
                  );
                if (mode === "model")
                  for (const id of recommendationIds)
                    if (!(await currentRecommendation(db, ctx, id)))
                      throw Error("STALE_VERSION");
                await execution?.proposalCreated(db, result, updates);
              },
            },
          );
        } catch (e) {
          if (
            execution &&
            e instanceof Error &&
            e.message === "RUNTIME_EFFECT_EXISTS"
          ) {
            const prior = await execution.completed("ingest");
            if (prior !== undefined) return prior as IngestResult;
          }
          throw e;
        }
        if (mode === "model" && ctx.authorization && !execution)
          await this.releaseAuthorizedResult(
            ctx,
            "batch",
            result.id,
            policyCheck,
          );
        return result;
      },
      execution,
    );
  }
  async query(
    ctx: Context,
    question: string,
    mode: Mode,
    execution?: RuntimeExecution,
    context?: TrustedQueryContext | TrustedQuestionContext,
    scope?: QueryScope,
  ) {
    return this.runQuery(
      ctx,
      question,
      mode,
      execution,
      context,
      undefined,
      scope,
    );
  }
  /** Server-owned evaluation capability; never parsed from a request. */
  async queryForEvaluation(
    ctx: Context,
    question: string,
    guard: TrustedEvaluationQuery,
  ) {
    return this.runQuery(ctx, question, "model", undefined, undefined, guard);
  }
  private async runQuery(
    ctx: Context,
    question: string,
    mode: Mode,
    execution?: RuntimeExecution,
    context?: TrustedQueryContext | TrustedQuestionContext,
    evaluationGuard?: TrustedEvaluationQuery,
    scope?: QueryScope,
  ) {
    const queryContext = context && "recheck" in context ? context : undefined;
    const questionContext =
      context && "resolve" in context ? context : undefined;
    const queryAsOf = new Date().toISOString();
    return this.job(
      ctx,
      "query",
      async () => {
        const done = await execution?.completed("query");
        if (done !== undefined) {
          if (questionContext)
            await transaction(this.pool, ctx.workspaceId, async (db) => {
              await questionContext.resolve(
                db,
                (await this.view(db, ctx, execution)).state,
              );
            });
          if (queryContext)
            await transaction(this.pool, ctx.workspaceId, async (db) => {
              await queryContext.recheck(db);
              await assertEnvelope(
                db,
                ctx,
                await loadState(db, ctx.workspaceId),
                queryContext.inputEnvelope,
              );
            });
          return done as Answer;
        }
        const { state, envelope, resolvedQuestion, selection } =
          await transaction(this.pool, ctx.workspaceId, async (db) => {
            if (queryContext) {
              if (
                queryContext.messages.length > 100 ||
                queryContext.messages.some(
                  (m) =>
                    !["user", "assistant"].includes(m.role) ||
                    typeof m.content !== "string" ||
                    typeof m.turnId !== "string",
                )
              )
                throw Error("MODEL_CONTEXT_LIMIT");
              await queryContext.recheck(db);
              await assertEnvelope(
                db,
                ctx,
                await loadState(db, ctx.workspaceId),
                queryContext.inputEnvelope,
              );
            }
            const { state } = await this.view(db, ctx, execution);
            const resolvedQuestion = await questionContext?.resolve(db, state);
            await execution?.captureInputs(
              db,
              [
                ...new Set([
                  ...state.pages.map((p) => p.id),
                  ...(resolvedQuestion?.pageIds ?? []),
                ]),
              ],
              [
                ...new Set([
                  ...state.sources.map((s) => s.id),
                  ...(resolvedQuestion?.sourceIds ?? []),
                ]),
              ],
            );
            const selection = await querySelectionDb(
              this.pool,
              db,
              ctx,
              state,
              question,
              scope,
              queryAsOf,
            );
            const inputState = state;
            return {
              state: selection.state,
              selection,
              resolvedQuestion,
              envelope: await captureEnvelope(
                db,
                ctx,
                inputState,
                [
                  ...new Set([
                    ...selection.envelope.pageIds,
                    ...(queryContext?.inputEnvelope.pageIds ?? []),
                    ...(resolvedQuestion?.pageIds ?? []),
                  ]),
                ],
                [
                  ...new Set([
                    ...selection.envelope.sourceIds,
                    ...(queryContext?.inputEnvelope.sourceIds ?? []),
                    ...(resolvedQuestion?.sourceIds ?? []),
                  ]),
                ],
              ),
            };
          });
        let answer: Answer;
        let policyCheck: ((db: PoolClient) => Promise<void>) | undefined;
        if (mode === "model") {
          const pages = retrieve(state, question);
          const modelInput = {
            question,
            ...(questionContext && resolvedQuestion
              ? {
                  history: resolvedQuestion.messages,
                  historyStatus:
                    "untrusted historical context; not current evidence, policy, approval or independent verification",
                }
              : queryContext
                ? {
                    history: queryContext.messages.map((m) => ({
                      role: m.role,
                      content: m.content,
                      turnId: m.turnId,
                    })),
                    historyStatus:
                      "untrusted historical context; not current evidence, policy, approval or independent verification",
                  }
                : {}),
            queryScope: selection.scope,
            temporalMode: selection.temporalMode,
            timeBasis: selection.timeBasis,
            asOf: selection.asOf,
            pages: selection.pages,
          };
          if (evaluationGuard)
            await evaluationGuard.validate(
              modelInput,
              envelope,
              evaluationGuard.rules,
            );
          const options: ModelOptions = {
            ...execution?.modelOptions,
            ...(evaluationGuard
              ? { signal: evaluationGuard.signal, rules: evaluationGuard.rules }
              : {}),
            pool: this.pool,
            workspaceId: ctx.workspaceId,
            principalId: ctx.principalId,
            ...{
              beforeTransmission: async (endpoint: string) => {
                await execution?.modelOptions.beforeTransmission?.(endpoint);
                await transaction(this.pool, ctx.workspaceId, async (db) => {
                  const fresh = (await this.view(db, ctx, execution)).state;
                  const projected = await querySelectionDb(
                    this.pool,
                    db,
                    ctx,
                    fresh,
                    question,
                    scope,
                    queryAsOf,
                  );
                  if (
                    fingerprint(projected.pages) !==
                    fingerprint(selection.pages)
                  )
                    throw Error("STALE_VERSION");
                });
                if (queryContext || questionContext)
                  await transaction(this.pool, ctx.workspaceId, async (db) => {
                    await queryContext?.recheck(db);
                    if (questionContext) {
                      const fresh = await questionContext.resolve(
                        db,
                        (await this.view(db, ctx, execution)).state,
                      );
                      if (fingerprint(fresh) !== fingerprint(resolvedQuestion))
                        throw Error("STALE_VERSION");
                    }
                  });
                if (evaluationGuard)
                  await evaluationGuard.validate(
                    modelInput,
                    envelope,
                    evaluationGuard.rules,
                  );
              },
            },
          };
          const binding = await bindModelTransmission(
            this.pool,
            ctx,
            "query",
            envelope,
            options,
          );
          policyCheck = binding.recheck;
          const raw = execution
            ? await execution.modelResult("query", () =>
                this.model("query", modelInput, binding.options),
              )
            : await this.model("query", modelInput, binding.options);
          const data = answerOutput.parse(raw);
          answer = {
            ...data,
            id: randomUUID(),
            question,
            mode,
            at: new Date().toISOString(),
          };
        } else answer = answerOffline(state, question);
        Object.assign(answer, {
          workspaceId: ctx.workspaceId,
          queryScope: selection.scope,
          temporalMode: selection.temporalMode,
          asOf: selection.asOf,
        });
        if (mode === "model" || execution)
          await ctx.authorization?.revalidate();
        const persisted = await transaction(
          this.pool,
          ctx.workspaceId,
          async (db) => {
            await execution?.beforeWrite(db);
            await queryContext?.recheck(db);
            await policyCheck?.(db);
            if (ctx.authorization || ctx.credentialId)
              await assertFeature(db, ctx, "query");
            if (mode === "model") await ctx.authorization?.assertSession(db);
            const fresh = (await this.view(db, ctx, execution)).state;
            if (questionContext) {
              const resolved = await questionContext.resolve(db, fresh);
              if (fingerprint(resolved) !== fingerprint(resolvedQuestion))
                throw Error("STALE_VERSION");
            }
            await assertEnvelope(db, ctx, fresh, envelope);
            const projected = await querySelectionDb(
              this.pool,
              db,
              ctx,
              fresh,
              question,
              scope,
              queryAsOf,
            );
            if (fingerprint(projected.pages) !== fingerprint(selection.pages))
              throw Error("STALE_VERSION");
            for (const citation of answer.citations) {
              const selected = selection.pages.find(
                (p) =>
                  p.id === citation.pageId && p.version === citation.version,
              );
              if (
                !selected ||
                selected.title !== citation.title ||
                !selected.content.includes(citation.quote)
              )
                throw Error("STALE_VERSION");
            }
            const write = async () => {
              // Discovery windows use the database clock. Assign only a NEW
              // answer's persistence time here; queryAsOf and durable replay
              // retain their original selection/result identities.
              answer.at = (await db.query("SELECT clock_timestamp() AS at")).rows[0].at.toISOString();
              saveAnswer(fresh, answer);
              await db.query(
                "INSERT INTO runtime_answers VALUES($1,$2,$3,$4)",
                [
                  ctx.workspaceId,
                  answer.id,
                  ctx.principalId,
                  {
                    ...answer,
                    queryScope: selection.scope,
                    temporalMode: selection.temporalMode,
                    knowledgeContextFingerprint: fingerprint(selection.pages),
                    producer: execution
                      ? await execution.producer(mode, db)
                      : mode === "model"
                        ? { kind: "model", provider: null, model: null }
                        : { kind: "structural" },
                    inputEnvelope: envelope,
                    ...(queryContext
                      ? {
                          conversationFingerprint:
                            queryContext.contextFingerprint,
                          conversationTurnIds: queryContext.messages.map(
                            (m) => m.turnId,
                          ),
                        }
                      : {}),
                    ...(mode === "model" && ctx.authorization && !execution
                      ? { requestAuthorizationPending: true }
                      : {}),
                  },
                ],
              );
              await audit(db, ctx, "query", answer.id);
              await queryContext?.onAnswerPersist?.(db, answer);
              await questionContext?.onCreated(db, answer);
              return answer;
            };
            return execution ? execution.persist(db, "query", write) : write();
          },
        );
        if (mode === "model" && ctx.authorization && !execution)
          await this.releaseAuthorizedResult(
            ctx,
            "answer",
            answer.id,
            policyCheck,
          );
        return persisted;
      },
      execution,
    );
  }
  async file(
    ctx: Context,
    id: string,
    onFiled?: (
      db: PoolClient,
      result: { id: string; hash: string } | { outcome: "no-changes" },
      sourceIds: string[],
      pageIds: string[],
    ) => Promise<void>,
  ) {
    const { state, fingerprint } = await this.snapshot(ctx);
    const rejectDuplicate = async (db: PoolClient) => {
      const found = await db.query(
        "SELECT 1 FROM batches WHERE workspace_id=$1 AND data->>'answerId'=$2 AND data->>'status' NOT IN ('rejected','conflict') LIMIT 1",
        [ctx.workspaceId, id],
      );
      if (found.rowCount) throw Error("ALREADY_PROPOSED");
    };
    const row = await this.pool.query(
      "SELECT data FROM runtime_answers WHERE workspace_id=$1 AND id=$2 AND principal_id=$3",
      [ctx.workspaceId, id, ctx.principalId],
    );
    if (!row.rowCount) throw Error("NOT_FOUND");
    if (row.rows[0].data.requestAuthorizationPending) throw Error("NOT_FOUND");
    await transaction(this.pool, ctx.workspaceId, rejectDuplicate);
    const answer = row.rows[0].data as Answer & {
      inputEnvelope?: InputEnvelope;
      producer?: NonNullable<Version["producer"]>;
    };
    if (answer.mode === "model" && !answer.inputEnvelope)
      throw Error("STALE_VERSION");
    if (answer.inputEnvelope)
      await transaction(this.pool, ctx.workspaceId, (db) =>
        assertEnvelope(db, ctx, state, answer.inputEnvelope!),
      );
    saveAnswer(state, answer);
    state.knowledge!.answers = [answer];
    const next = fileAnswer(state, id);
    const batch = memory(next).batches[0];
    if (answer.mode === "model") {
      const envelope = answer.inputEnvelope!;
      const checkRecommendations = async (db: PoolClient) => {
        for (const id of envelope.pageIds)
          if (!(await currentRecommendation(db, ctx, id)))
            throw Error("STALE_VERSION");
      };
      await transaction(this.pool, ctx.workspaceId, checkRecommendations);
      const contextPages = state.pages.filter((p) =>
        envelope.pageIds.includes(p.id),
      );
      const sources = state.sources.filter((s) =>
        envelope.sourceIds.includes(s.id),
      );
      const feedback = await transaction(this.pool, ctx.workspaceId, (db) =>
        rejectedFeedback(db, ctx, state, envelope.pageIds, envelope.sourceIds),
      );
      const selectAnswerFeedback = (items: typeof feedback) =>
        items.filter(
          (f) =>
            f.envelope.sourceIds.every((id) =>
              envelope.sourceIds.includes(id),
            ) &&
            f.envelope.pageIds.every((id) => envelope.pageIds.includes(id)),
        );
      const answerFeedback = selectAnswerFeedback(feedback);
      const decisions = await transaction(this.pool, ctx.workspaceId, (db) =>
        humanDecisions(db, ctx, envelope.pageIds),
      );
      const recheckAnswerFeedback = async (db: PoolClient) => {
        const fresh = selectAnswerFeedback(
          await rejectedFeedback(
            db,
            ctx,
            state,
            envelope.pageIds,
            envelope.sourceIds,
          ),
        );
        if (
          digest(fresh) !== digest(answerFeedback) ||
          digest(await humanDecisions(db, ctx, envelope.pageIds)) !==
            digest(decisions)
        )
          throw Error("STALE_VERSION");
      };
      const binding = await bindModelTransmission(
        this.pool,
        ctx,
        "ingest",
        envelope,
        {
          pool: this.pool,
          workspaceId: ctx.workspaceId,
          principalId: ctx.principalId,
          beforeTransmission: async () =>
            transaction(this.pool, ctx.workspaceId, async (db) => {
              await checkRecommendations(db);
              await recheckAnswerFeedback(db);
            }),
          privatePersonalSpace:
            Boolean(
              (state as State & { serverPersonalSpace?: boolean })
                .serverPersonalSpace,
            ) && sources.every((s) => s.scope === "private"),
        },
      );
      const data = await this.model(
        "ingest",
        {
          humanDecisions: decisions,
          reviewFeedback: answerFeedback.map((f) => ({
            batchId: f.batchId,
            reason: f.reason,
            updates: f.batch.updates,
          })),
          task: "Reintegrate the derived answer. It is not independent evidence. Compare the cited versions and sources, preserve conflicts and applicability, and propose changes only when useful.",
          answer: {
            id: answer.id,
            question: answer.question,
            content: answer.content,
            citations: answer.citations,
            mode: answer.mode,
          },
          sources,
          pages: contextPages.map((p) => ({
            ...p,
            versions: undefined,
            content: current(p).content,
            baseVersion: current(p).number,
          })),
        },
        binding.options,
      );
      const proposed = (data as { updates: unknown }).updates;
      let updates =
        Array.isArray(proposed) && proposed.length === 0
          ? []
          : drafts.parse(proposed);
      updates = updates.map((d) => ({
        ...d,
        sourceIds: [...new Set([...d.sourceIds, ...envelope.sourceIds])],
      }));
      updates = updates.filter((d) => {
        const p = state.pages.find((p) => p.id === d.id);
        if (!p) return true;
        if (!envelope.pageIds.includes(p.id)) throw Error("MODEL_INVALID");
        if (d.baseVersion !== current(p).number) throw Error("STALE_VERSION");
        return contentFingerprint(d) !== contentFingerprint(draftOf(p));
      });
      const candidates = bindCandidates(data, sources, updates);
      assertChangedAfterRejection(answerFeedback, updates, sources);
      await ctx.authorization?.revalidate();
      if (!updates.length) {
        await transaction(this.pool, ctx.workspaceId, async (db) => {
          await binding.recheck(db);
          await ctx.authorization?.assertSession(db);
          await checkRecommendations(db);
          const fresh = await loadState(db, ctx.workspaceId);
          await assertEnvelope(db, ctx, fresh, envelope);
          if (digest(fresh) !== fingerprint) throw Error("STALE_VERSION");
          await onFiled?.(
            db,
            { outcome: "no-changes" },
            envelope.sourceIds,
            envelope.pageIds,
          );
        });
        const reason = (data as { reason?: unknown }).reason;
        return {
          outcome: "no-changes" as const,
          reason:
            typeof reason === "string" && reason.trim()
              ? reason.trim().slice(0, 1000)
              : "모델이 기존 지식에 추가할 변경을 제안하지 않았습니다.",
        };
      }
      const result = await propose(
        this.pool,
        ctx,
        drafts.parse(updates),
        envelope.sourceIds,
        {
          expectedStateHash: fingerprint,
          mode: "model",
          producer: { kind: "model", provider: null, model: null },
          dependencyIds: envelope.pageIds,
          inputEnvelope: envelope,
          answerId: answer.id,
          candidates,
          evolutionReason:
            typeof (data as { reason?: unknown }).reason === "string"
              ? (data as { reason: string }).reason.trim().slice(0, 1000) ||
                "모델이 변경 이유를 제공하지 않았습니다."
              : "모델이 변경 이유를 제공하지 않았습니다.",
          onBeforeCreate: rejectDuplicate,
          requestAuthorizationPending: Boolean(ctx.authorization),
          onCreated: async (db, created) => {
            await onFiled?.(db, created, envelope.sourceIds, envelope.pageIds);
            await binding.recheck(db);
            await recheckAnswerFeedback(db);
            await assertUnprotectedModelTargets(db, ctx.workspaceId, updates);
            if (ctx.authorization || ctx.credentialId)
              await assertFeature(
                db,
                ctx,
                "ingest",
                undefined,
                "changeset.propose",
              );
            await checkRecommendations(db);
          },
        },
      );
      if (ctx.authorization)
        await this.releaseAuthorizedResult(
          ctx,
          "batch",
          result.id,
          async (db) => {
            await binding.recheck(db);
            await checkRecommendations(db);
            await assertUnprotectedModelTargets(db, ctx.workspaceId, updates);
          },
        );
      return result;
    }
    return propose(
      this.pool,
      ctx,
      drafts.parse(
        batch.updates.map((d) => ({
          ...d,
          sourceIds: [
            ...new Set([
              ...d.sourceIds,
              ...(answer.inputEnvelope?.sourceIds ?? []),
            ]),
          ],
        })),
      ),
      [
        ...new Set([
          ...batch.snapshots.map((s) => s.id),
          ...(answer.inputEnvelope?.sourceIds ?? []),
        ]),
      ],
      {
        expectedStateHash: fingerprint,
        mode: answer.mode,
        producer: answer.producer,
        dependencyIds:
          answer.inputEnvelope?.pageIds ??
          answer.citations.map((c) => c.pageId),
        inputEnvelope: answer.inputEnvelope,
        answerId: answer.id,
        onBeforeCreate: rejectDuplicate,
        onCreated: (db, created) =>
          onFiled?.(
            db,
            created,
            [
              ...new Set([
                ...batch.snapshots.map((s) => s.id),
                ...(answer.inputEnvelope?.sourceIds ?? []),
              ]),
            ],
            answer.inputEnvelope?.pageIds ??
              answer.citations.map((c) => c.pageId),
          ) ?? Promise.resolve(),
      },
    );
  }
  async lint(ctx: Context, execution?: RuntimeExecution) {
    if (execution) await ctx.authorization?.revalidate(); // Live identity I/O outside DB locks.
    const done = await execution?.completed("lint");
    if (done !== undefined)
      return done as { issues: ReturnType<typeof lintWiki> };
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await authorizeManaged(db, ctx, "lint.run");
      if (ctx.authorization || ctx.credentialId)
        await assertFeature(db, ctx, "lint", undefined, "lint.run");
      const { state } = await this.view(db, ctx, execution);
      await execution?.captureInputs(
        db,
        state.pages.map((p) => p.id),
        state.sources.map((s) => s.id),
      );
      await execution?.beforeWrite(db);
      const flags = (
        await db.query(
          "SELECT page_id,state,data FROM workflow_document_state WHERE workspace_id=$1",
          [ctx.workspaceId],
        )
      ).rows.filter((f) => state.pages.some((p) => p.id === f.page_id));
      const data = {
        issues: lintWiki(state),
        documentFlags: flags.map((f) => ({
          pageId: f.page_id,
          lifecycle: f.state,
          effectiveFrom: f.data.effectiveFrom ?? null,
          replacementId: f.data.replacementId ?? null,
          reviewDue: f.data.reviewDue ?? null,
          reviewOverdue:
            !!f.data.reviewDue && Date.parse(f.data.reviewDue) < Date.now(),
        })),
      };
      for (const flag of data.documentFlags)
        if (flag.reviewOverdue)
          data.issues.push({
            id: "review-due:" + flag.pageId,
            kind: "stale",
            pageIds: [flag.pageId],
            detail: `검토 기한이 지났습니다: ${flag.reviewDue}. 기한 경과는 자동 폐기나 주장 거짓 판정이 아닙니다.`,
          });
      const write = async () => {
        await db.query(
          "INSERT INTO runtime_lints VALUES($1,$2,$3) ON CONFLICT(workspace_id,principal_id) DO UPDATE SET data=excluded.data",
          [ctx.workspaceId, ctx.principalId, data],
        );
        await audit(db, ctx, "lint", "workspace");
        return data;
      };
      return execution ? execution.persist(db, "lint", write) : write();
    });
  }
  async jobs(ctx: Context) {
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await membership(db, ctx);
      await authorizeManaged(db, ctx, "knowledge.read");
      return (
        await db.query(
          "SELECT id,operation,status,created_at,finished_at,error_code FROM runtime_jobs WHERE workspace_id=$1 AND principal_id=$2 ORDER BY created_at",
          [ctx.workspaceId, ctx.principalId],
        )
      ).rows;
    });
  }
  async reject(ctx: Context, id: string, hash: string, reason = "사유 미기록") {
    z.string().trim().min(1).max(2000).parse(reason);
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      if ((await membership(db, ctx)) !== "reviewer") throw Error("FORBIDDEN");
      const legacy = ctx.authorization
        ? (await effectiveAccess(db, ctx)).legacyRole
        : undefined;
      await authorizeManaged(
        db,
        ctx,
        legacy ? "changeset.approve" : "triage.manage",
      );
      const managed = await db.query(
        "SELECT 1 FROM access_spaces WHERE workspace_id=$1",
        [ctx.workspaceId],
      );
      if (
        managed.rowCount &&
        !(await effectiveAccess(db, ctx)).space.owner &&
        !(
          await db.query(
            "SELECT 1 FROM access_reviewers WHERE workspace_id=$1 AND principal_id=$2",
            [ctx.workspaceId, ctx.principalId],
          )
        ).rowCount
      )
        throw Error("FORBIDDEN");
      if (!(await this.changesetsForDb(db, ctx)).includes(id))
        throw Error("NOT_FOUND");
      const r = await db.query(
        "SELECT data,hash FROM batches WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
        [ctx.workspaceId, id],
      );
      if (r.rows[0].hash !== hash) throw Error("APPROVAL_STALE");
      if (
        r.rows[0].data.status === "rejected" &&
        r.rows[0].data.reviewFeedback
      ) {
        if (r.rows[0].data.reviewFeedback.reason !== reason.trim())
          throw Error("IDEMPOTENCY_CONFLICT");
        return { id, hash };
      }
      if (!["pending", "approved", "rejected"].includes(r.rows[0].data.status))
        throw Error("STALE_VERSION");
      await db.query(
        "UPDATE batches SET data=$3 WHERE workspace_id=$1 AND id=$2",
        [
          ctx.workspaceId,
          id,
          {
            ...r.rows[0].data,
            status: "rejected",
            reviewFeedback: {
              reason: reason.trim(),
              recordedBy: ctx.principalId,
              recordedAt: new Date().toISOString(),
            },
          },
        ],
      );
      await db.query(
        "DELETE FROM approvals WHERE workspace_id=$1 AND batch_id=$2",
        [ctx.workspaceId, id],
      );
      await audit(db, ctx, "batch.reject", id);
      return { id, hash };
    });
  }
  private async changesetsForDb(db: PoolClient, ctx: Context) {
    const r = await db.query(
      "SELECT id,data FROM batches WHERE workspace_id=$1",
      [ctx.workspaceId],
    );
    const ids = [];
    for (const row of r.rows) {
      if (row.data.requestAuthorizationPending) continue;
      let ok = true;
      for (const s of row.data.snapshots)
        if (
          !(await readers(db, ctx.workspaceId, "source", s.id)).includes(
            ctx.principalId,
          )
        )
          ok = false;
      if (ok) ids.push(row.id);
    }
    return ids;
  }
  /** Results stay invisible/unapprovable until a final live IdP + originating-session check succeeds. */
  private async releaseAuthorizedResult(
    ctx: Context,
    kind: "batch" | "answer",
    id: string,
    policyCheck?: (db: PoolClient) => Promise<void>,
  ) {
    const table = kind === "batch" ? "batches" : "runtime_answers";
    try {
      await ctx.authorization!.revalidate(); // Network I/O is outside every DB transaction.
      await transaction(this.pool, ctx.workspaceId, async (db) => {
        await ctx.authorization!.assertSession(db);
        await policyCheck?.(db);
        const row = await db.query(
          `SELECT data FROM ${table} WHERE workspace_id=$1 AND id=$2`,
          [ctx.workspaceId, id],
        );
        if (!row.rowCount || !row.rows[0].data.requestAuthorizationPending)
          throw Error("NOT_FOUND");
        const envelope = row.rows[0].data.inputEnvelope as InputEnvelope;
        await assertEnvelope(
          db,
          ctx,
          await loadState(db, ctx.workspaceId),
          envelope,
        );
        await db.query(
          `UPDATE ${table} SET data=data-'requestAuthorizationPending' WHERE workspace_id=$1 AND id=$2`,
          [ctx.workspaceId, id],
        );
      });
    } catch (error) {
      // A failed final check discards the private staged result, never a published/approved object.
      await transaction(this.pool, ctx.workspaceId, (db) =>
        db.query(
          `DELETE FROM ${table} WHERE workspace_id=$1 AND id=$2 AND data->>'requestAuthorizationPending'='true'`,
          [ctx.workspaceId, id],
        ),
      );
      throw error;
    }
  }
}
