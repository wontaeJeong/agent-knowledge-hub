import { OutcomeCorrections, reconcileReportedUse } from "../workflows/outcome-corrections";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../database";
import type { Context } from "../service";
import {
  currentRecommendation,
  type RuntimeService,
} from "../runtime/knowledge";
import { VersionService } from "../workflows/versions/service";
import { assertQuestionWritesNotErased } from "../questions/erasure-fence";
import { assertRequestTeam, saveTeamRequest, teamRequest } from "../questions/document-requests";
import { semanticSearchRequest } from "../questions/semantic";
import { ScopedSearch, searchFilters } from "../questions/search";
import type { Source, Page } from "../../src/domain/types";
import { current, draftOf } from "../../src/domain/wiki";
import { membership, requireRead, loadState, audit } from "../repository";
import {
  captureEnvelope,
  inheritedProvenance,
  fingerprint,
} from "../provenance";
import { propose, digest } from "../publication";
import { querySelectionDb } from "../questions/scope";
import {
  queryScope,
  sourceInput,
  drafts as updatesSchema,
} from "../runtime/schema";
import type {
  WorkflowAuthorizer,
  WorkflowResource,
} from "../workflows/service";

const id = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,100}$/)
  .refine((v) => !["__proto__", "constructor", "prototype"].includes(v));
const text = z.string().trim().min(1).max(100000);
const key = z.string().min(1).max(200);
const sourceRef = z
  .object({
    id,
    version: z.number().int().positive(),
    location: z.string().min(1).max(500),
  })
  .strict();
const sourceRefs = z.array(sourceRef).max(100);
const versionRef = z
  .object({ page_id: id, version: z.number().int().positive() })
  .strict();
const { historical: _historical, ...searchShape } = searchFilters.shape;
const searchInput = z
  .object({
    ...searchShape,
    query: z.string().trim().min(1).max(2000),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(100000).default(0),
    include_history: z.boolean().default(false),
  })
  .strict();
const upstream = z
  .object({ spaceId: id, pageId: id, version: z.number().int().positive() })
  .strict();
const personalPage = z
  .object({
    id,
    title: z.string().trim().min(1).max(300),
    content: z.string().max(100000),
    spaceId: z.literal("personal"),
    version: z.number().int().min(0),
    localCopyAllowed: z.literal(true),
    links: z.array(id).max(100),
    sourceRefs,
    upstream: upstream.optional(),
  })
  .strict();
export const agentInputs = {
  wiki_search: searchInput,
  wiki_semantic_search: semanticSearchRequest,
  wiki_read: z
    .object({
      page_id: id,
      version: z.number().int().positive().optional(),
      section_id: z.string().max(200).optional(),
    })
    .strict(),
  wiki_get_context: z
    .object({
      task: z.string().trim().min(1).max(2000),
      project: z.string().max(200).optional(),
      environment: z.string().max(200).optional(),
      token_budget: z.number().int().min(64).max(16000),
      scope: queryScope.optional(),
    })
    .strict(),
  wiki_submit_artifact: z
    .object({ artifact: sourceInput, idempotency_key: key })
    .strict(),
  wiki_propose_change: z
    .object({
      updates: updatesSchema,
      source_refs: sourceRefs.min(1),
      idempotency_key: key,
    })
    .strict(),
  wiki_report_outcome: z
    .object({
      used_versions: z.array(versionRef).max(100),
      knowledge_status: z.literal("not_found").optional(),
      task_id: id.optional(),
      document_request: teamRequest.omit({nonce:true}).optional(),
      result: z.enum(["success", "failure", "unknown"]),
      observations: text,
      evidence: sourceRefs.default([]),
      idempotency_key: key,
    })
    .strict()
    .refine(q => q.knowledge_status === "not_found" ? q.used_versions.length === 0 : q.used_versions.length > 0)
    .refine(q => !q.document_request || q.knowledge_status === "not_found"),
  wiki_outcome_corrections: z.object({cursor:id.nullable().optional()}).strict(),
  wiki_acknowledge_correction: z.object({id}).strict(),
} as const;
type PersonalPage = z.infer<typeof personalPage>;
type Binding = WorkflowResource & { version?: number };
type Complete = (
  db: PoolClient,
  result: unknown,
  resources: Binding[],
) => Promise<void>;

/** Same domain services as web. The injected authorizer is mandatory, including bearer scope. */
export class AgentService {
  readonly searcher: ScopedSearch;
  constructor(
    readonly pool: Pool,
    readonly runtime: RuntimeService,
    readonly authorize: WorkflowAuthorizer,
    readonly importReviewSignals?: (
      ctx: Context,
      outcomeId: string,
    ) => Promise<{ imported: string[]; acknowledged?: string[] }>,
    searcher?: ScopedSearch,
    readonly submitSemantic?: (
      ctx: Context,
      filters: unknown,
      key: string,
    ) => Promise<unknown>,
  ) {
    this.searcher = searcher ?? new ScopedSearch(pool, { runtime, authorize });
  }
  private async run<T>(
    ctx: Context,
    action: string,
    work: (db: PoolClient) => Promise<T>,
  ): Promise<T> {
    await ctx.authorization?.revalidate();
    const result = await transaction(this.pool, ctx.workspaceId, async (db) => {
      await membership(db, ctx);
      await ctx.authorization?.assertSession(db);
      await this.authorize(db, ctx, action);
      return work(db);
    });
    await ctx.authorization?.revalidate();
    return result;
  }
  private async binding(
    db: PoolClient,
    ctx: Context,
    b: Binding,
    action = "knowledge.read",
  ) {
    await this.authorize(db, ctx, action, b);
    if (b.kind === "source") return requireRead(db, ctx, "source", b.id);
    const { state } = await this.runtime.view(db, ctx);
    if (!state.pages.some((p) => p.id === b.id)) throw Error("NOT_FOUND");
  }
  private async refs(
    db: PoolClient,
    ctx: Context,
    refs: z.infer<typeof sourceRefs>,
  ) {
    for (const ref of refs) {
      await this.binding(db, ctx, { kind: "source", id: ref.id });
      const row = await db.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, ref.id],
      );
      if (!row.rowCount || ref.version !== 1) throw Error("EVIDENCE_MISSING");
      if (
        ref.location !== "content" &&
        !(
          ref.location.startsWith("quote:") &&
          ref.location.length > 6 &&
          row.rows[0].data.content.includes(ref.location.slice(6))
        )
      )
        throw Error("EVIDENCE_MISSING");
    }
  }
  private async cached<T>(
    ctx: Context,
    operation: string,
    requestKey: string,
    hash: string,
    action: string,
    replayGuard?: (db: PoolClient) => Promise<void>,
  ): Promise<{ found: false } | { found: true; result: T }> {
    return this.run(ctx, action, async (db) => {
      const row = await db.query(
        "SELECT fingerprint,result,resources FROM agent_requests WHERE workspace_id=$1 AND principal_id=$2 AND operation=$3 AND key=$4",
        [ctx.workspaceId, ctx.principalId, operation, requestKey],
      );
      if (!row.rowCount) return { found: false };
      if (row.rows[0].fingerprint !== hash) throw Error("IDEMPOTENCY_CONFLICT");
      await replayGuard?.(db);
      for (const resource of row.rows[0].resources as Binding[])
        await this.binding(
          db,
          ctx,
          resource,
          operation === "outcome" ? "outcome.report" : operation === "personal.push" ? "local.copy" : "knowledge.read",
        );
      return { found: true, result: row.rows[0].result };
    });
  }
  private async mutation<T>(
    ctx: Context,
    operation: string,
    requestKey: string,
    input: unknown,
    action: string,
    work: (complete: Complete) => Promise<T>,
    replayGuard?: (db: PoolClient) => Promise<void>,
  ): Promise<T> {
    key.parse(requestKey);
    const hash = fingerprint(input);
    const existing = await this.cached<T>(
      ctx,
      operation,
      requestKey,
      hash,
      action,
      replayGuard,
    );
    if (existing.found) return existing.result;
    const complete: Complete = async (db, result, resources) => {
      await ctx.authorization?.assertSession(db);
      await this.authorize(db, ctx, action);
      for (const resource of resources) await this.binding(db, ctx, resource, operation === "outcome" ? "outcome.report" : "knowledge.read");
      await db.query(
        "INSERT INTO agent_requests(workspace_id,principal_id,operation,key,fingerprint,result,resources) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          ctx.workspaceId,
          ctx.principalId,
          operation,
          requestKey,
          hash,
          result,
          JSON.stringify(resources),
        ],
      );
    };
    try {
      const result = await work(complete);
      await ctx.authorization?.revalidate();
      return result;
    } catch (e) {
      const recovered = await this.cached<T>(
        ctx,
        operation,
        requestKey,
        hash,
        action,
        replayGuard,
      );
      if (recovered.found) return recovered.result;
      throw e;
    }
  }
  private async metadata(db: PoolClient, ctx: Context, p: Page) {
    const row = await db.query(
      "SELECT state,data FROM workflow_document_state WHERE workspace_id=$1 AND page_id=$2",
      [ctx.workspaceId, p.id],
    );
    const props = row.rows[0]?.data.properties ?? {};
    const lifecycle = row.rows[0]?.state ?? "active";
    return {
      project: typeof props.project === "string" ? props.project : null,
      environment:
        typeof props.environment === "string" ? props.environment : null,
      effectiveFrom: row.rows[0]?.data.effectiveFrom ?? null,
      reviewDue: row.rows[0]?.data.reviewDue ?? null,
      lifecycle,
      currentRecommendation: await currentRecommendation(db, ctx, p.id),
    };
  }
  async semanticSearch(ctx: Context, input: unknown) {
    const data = semanticSearchRequest.parse(input);
    if (!this.submitSemantic) throw Error("SEMANTIC_SEARCH_NOT_CONFIGURED");
    return this.submitSemantic(ctx, data.filters, data.idempotency_key);
  }
  async search(ctx: Context, input: unknown) {
    const q = searchInput.parse(input);
    const { include_history, offset, ...filters } = q;
    if (filters.cursor && offset) throw Error("INVALID_PAGINATION");
    const result = await this.searcher.search(
      ctx,
      { ...filters, historical: include_history },
      offset,
    );
    return {
      schemaVersion: "1.0",
      items: result.items.map((item) => ({
        id: item.pageId,
        title: item.title,
        summary: item.metadata?.summary ?? item.content.slice(0, 300),
        version: item.version,
        historical: item.historical,
        conditions: {
          project: item.metadata?.project ?? null,
          environment: item.metadata?.environment ?? null,
          effectiveFrom: item.metadata?.effectiveFrom ?? null,
          reviewDue: item.metadata?.reviewDate ?? null,
          lifecycle: item.metadata?.state ?? null,
          currentRecommendation: item.currentRecommendation,
        },
        verification: item.metadata?.verification ?? null,
        metadata: item.metadata,
        metadataStatus: item.metadataStatus,
        unknownMetadataKeys: item.unknownMetadataKeys,
        href: item.href,
      })),
      nextOffset: result.nextCursor ? offset + result.items.length : null,
      nextCursor: result.nextCursor,
      asof: result.asof,
    };
  }

  async read(ctx: Context, input: unknown) {
    const q = agentInputs.wiki_read.parse(input);
    return this.run(ctx, "knowledge.read", async (db) => {
      const { state } = await this.runtime.view(db, ctx),
        p = state.pages.find((p) => p.id === q.page_id);
      if (!p) throw Error("NOT_FOUND");
      const v =
        q.version === undefined
          ? current(p)
          : p.versions.find((v) => v.number === q.version);
      if (!v) throw Error("NOT_FOUND");
      let content = v.content;
      if (q.section_id) {
        const lines = content.split("\n"),
          start = lines.findIndex(
            (line) =>
              /^#{1,6}\s/.test(line) &&
              line.replace(/^#{1,6}\s+/, "").trim() === q.section_id,
          );
        if (start < 0) throw Error("NOT_FOUND");
        const level = lines[start].match(/^#+/)![0].length;
        let end = start + 1;
        while (end < lines.length) {
          const heading = lines[end].match(/^(#{1,6})\s/);
          if (heading && heading[1].length <= level) break;
          end++;
        }
        content = lines.slice(start, end).join("\n");
      }
      const provenance = inheritedProvenance(p);
      await this.refs(
        db,
        ctx,
        provenance.sourceIds.map((id) => ({
          id,
          version: 1,
          location: "content",
        })),
      );
      return {
        schemaVersion: "1.0",
        page_id: p.id,
        title: p.title,
        version: v.number,
        content,
        source_refs: provenance.sourceIds.map((id) => ({
          id,
          version: 1,
          location: "content",
        })),
        conditions: {
          ...(await this.metadata(db, ctx, p)),
          currentRecommendation:
            v.number === current(p).number &&
            (await currentRecommendation(db, ctx, p.id)),
        },
        verification: p.status,
        verifiedAt:
          v.number === current(p).number ? (p.verifiedAt ?? null) : null,
        warning: "원본 주장·파생 추론·검토 승인은 독립 실행 증거와 다릅니다.",
      };
    });
  }
  async context(ctx: Context, input: unknown) {
    const q = agentInputs.wiki_get_context.parse(input);
    const asOf = new Date().toISOString();
    return this.run(ctx, "knowledge.read", async (db) => {
      const { state } = await this.runtime.view(db, ctx);
      const selection = await querySelectionDb(
        this.pool,
        db,
        ctx,
        state,
        q.task,
        {
          ...q.scope,
          project: q.project ?? q.scope?.project,
          environment: {
            ...(q.environment ? { environment: q.environment } : {}),
            ...q.scope?.environment,
          },
        },
        asOf,
        this.authorize,
        "context",
      );
      const items: ((typeof selection.pages)[number] & {
        page_id: string;
        source_refs: unknown[];
        conditions: unknown;
      })[] = [];
      const omitted: {
        pageId: string;
        version: number;
        reason: string;
        readTool: string;
      }[] = [];
      for (const item of selection.pages) {
        const entry = {
          ...item,
          page_id: item.id,
          source_refs: selection.pageEnvelopes[
            `${item.id}:${item.version}`
          ].sourceIds.map((id) => ({
            id,
            version: 1,
            location: "content",
          })),
          conditions: {
            ...item.metadata,
            project: item.metadata?.project ?? null,
            environment: item.metadata?.environment ?? null,
            effectiveFrom: item.metadata?.effectiveFrom ?? null,
            reviewDue: item.metadata?.reviewDate ?? null,
            lifecycle: item.metadata?.state ?? null,
            currentRecommendation: item.currentRecommendation,
          },
          verification: item.metadata?.verification ?? null,
          verifiedAt: selection.scope.historical
            ? null
            : (state.pages.find((p) => p.id === item.id)?.verifiedAt ?? null),
        };
        if (
          Buffer.byteLength(JSON.stringify([...items, entry]), "utf8") >
          q.token_budget
        )
          omitted.push({
            pageId: item.id,
            version: item.version,
            reason: "budget",
            readTool: "wiki_read",
          });
        else items.push(entry);
      }
      // All data, including claim ancestors and omitted identifiers, stays in one authorized transaction.
      for (const id of selection.envelope.pageIds)
        await this.binding(db, ctx, { kind: "page", id });
      for (const id of selection.envelope.sourceIds)
        await this.binding(db, ctx, { kind: "source", id });
      return {
        schemaVersion: "1.0",
        items,
        omitted,
        insufficient: items.length === 0,
        budget: {
          requestedTokens: q.token_budget,
          evidenceUtf8Bytes: Buffer.byteLength(JSON.stringify(items)),
          accounting: "conservative-utf8-byte-bound",
          exactModelTokenCount: null,
          includesEnvelope: false,
        },
        warning:
          "적용 조건이나 과거 메타데이터가 미등록이면 적용 여부는 알 수 없습니다. 예외와 유효 기간을 확인하세요.",
        workspaceId: ctx.workspaceId,
        scope: selection.scope,
        temporalMode: selection.temporalMode,
        candidatesOmitted: selection.omitted,
      };
    });
  }
  async submitArtifact(ctx: Context, input: unknown) {
    const q = agentInputs.wiki_submit_artifact.parse(input);
    return this.mutation(
      ctx,
      "artifact",
      q.idempotency_key,
      q,
      "source.create",
      async (complete) => {
        const { readers: audience, ...artifact } = q.artifact;
        const source: Source = {
          ...artifact,
          id:
            artifact.id ??
            `artifact-${fingerprint([ctx.workspaceId, ctx.principalId, q.idempotency_key]).slice(0, 48)}`,
          verification: "미검증",
          createdAt: new Date().toISOString(),
          processed: false,
        };
        const result = {
          schemaVersion: "1.0",
          source_id: source.id,
          status: "registered",
          published: false,
        };
        await this.runtime.core.registerSource(ctx, source, audience, (db) =>
          complete(db, result, [{ kind: "source", id: source.id }]),
        );
        return result;
      },
    );
  }
  async fileAnswer(ctx: Context, input: unknown) {
    const q = z
      .object({ answerId: id, idempotency_key: key })
      .strict()
      .parse(input);
    return this.mutation(
      ctx,
      "answer.file",
      q.idempotency_key,
      q,
      "changeset.propose",
      async (complete) => {
        const result = await this.runtime.file(
          ctx,
          q.answerId,
          async (db, created, sourceIds, pageIds) => {
            await complete(
              db,
              {
                ...created,
                ...("id" in created
                  ? { status: "pending", published: false }
                  : {}),
              },
              [
                ...sourceIds.map((id) => ({ kind: "source" as const, id })),
                ...pageIds.map((id) => ({ kind: "page" as const, id })),
              ],
            );
          },
        );
        return "id" in result
          ? {
              id: result.id,
              hash: result.hash,
              status: "pending",
              published: false,
            }
          : result;
      },
    );
  }
  async proposeChange(
    ctx: Context,
    input: unknown,
    commitGuard?: (
      db: PoolClient,
      result: { id: string; hash: string; status: string; published: boolean },
    ) => Promise<void>,
    replayGuard?: (db: PoolClient) => Promise<void>,
  ) {
    const q = agentInputs.wiki_propose_change.parse(input);
    return this.mutation(
      ctx,
      "propose",
      q.idempotency_key,
      q,
      "changeset.propose",
      async (complete) => {
        const prepared = await this.run(
          ctx,
          "changeset.propose",
          async (db) => {
            await this.refs(db, ctx, q.source_refs);
            const state = await loadState(db, ctx.workspaceId),
              sources = [...new Set(q.source_refs.map((r) => r.id))];
            if (
              q.updates.some((u) =>
                u.sourceIds.some((id) => !sources.includes(id)),
              )
            )
              throw Error("EVIDENCE_MISSING");
            const pageIds = q.updates
              .filter((u) => u.baseVersion > 0)
              .map((u) => u.id);
            const envelope = await captureEnvelope(
              db,
              ctx,
              state,
              pageIds,
              sources,
            );
            return {
              envelope,
              fingerprint: digest(state),
              sources,
              resources: [
                ...envelope.pageIds.map((id) => ({
                  kind: "page" as const,
                  id,
                })),
                ...envelope.sourceIds.map((id) => ({
                  kind: "source" as const,
                  id,
                })),
              ],
            };
          },
        );
        let result:
          | { id: string; hash: string; status: string; published: boolean }
          | undefined;
        await propose(this.pool, ctx, q.updates, prepared.sources, {
          inputEnvelope: prepared.envelope,
          producer: { kind: "api-submission", principalId: ctx.principalId },
          expectedStateHash: prepared.fingerprint,
          dependencyIds: prepared.envelope.pageIds,
          onCreated: async (db, batch) => {
            result = { ...batch, status: "pending", published: false };
            await commitGuard?.(db, result);
            await complete(db, result, prepared.resources);
          },
        });
        if (!result) throw Error("TRANSACTION_INCOMPLETE");
        return result;
      },
      replayGuard,
    );
  }
  outcomeCorrection(ctx:Context,action:"mine"|"acknowledge",input:unknown){
    return new OutcomeCorrections(this.pool).act(ctx,action,input);
  }
  async reportOutcome(ctx: Context, input: unknown) {
    const q = agentInputs.wiki_report_outcome.parse(input);
    const versions = new VersionService(this.pool, this.authorize);
    const checkReferences = async (db: PoolClient) => {
      await assertQuestionWritesNotErased(db, ctx.workspaceId);
      for (const used of q.used_versions)
        await versions.assertOutcomeVersion(db, ctx, used.page_id, used.version);
      // Quoted evidence is validated against text and requires independent read authority.
      await this.refs(db, ctx, q.evidence);
    };
    const result = await this.mutation(
      ctx,
      "outcome",
      q.idempotency_key,
      q,
      "outcome.report",
      (complete) =>
        this.run(ctx, "outcome.report", async (db) => {
          const { document_request: share, ...observation } = q;
          await checkReferences(db);
          const request = share ? await saveTeamRequest(db, ctx, {
            ...share,
            nonce: fingerprint(["agent.outcome", q.idempotency_key]),
          }, "outcome.report") : null;
          const outcomeId = randomUUID(),
            result = {
              id: outcomeId,
              ...(request ? { documentRequestId: request.id } : {}),
              status: "needs_review",
              verified: false,
              published: false,
            };
          await db.query(
            "INSERT INTO agent_outcomes(workspace_id,id,principal_id,result,data) VALUES($1,$2,$3,$4,$5)",
            [
              ctx.workspaceId,
              outcomeId,
              ctx.principalId,
              q.result,
              {
                ...observation,
                verified: false,
                evidenceKind: "agent-observation",
                independentExecution: false,
              },
            ],
          );
          for (const used of q.used_versions)
            await db.query(
              "INSERT INTO agent_review_signals(workspace_id,id,page_id,outcome_id) VALUES($1,$2,$3,$4)",
              [ctx.workspaceId, randomUUID(), used.page_id, outcomeId],
            );
          await reconcileReportedUse(versions,db,ctx,outcomeId);
          await audit(db, ctx, "agent.outcome", outcomeId);
          await complete(db, result, [
            ...q.used_versions.map((v) => ({
              kind: "page" as const,
              id: v.page_id,
              version: v.version,
            })),
            ...q.evidence.map((r) => ({ kind: "source" as const, id: r.id })),
          ]);
          return result;
        }),
      async db => {
        await checkReferences(db);
        if (q.document_request) await assertRequestTeam(db, ctx, q.document_request, "outcome.report");
      },
    );
    if (!q.used_versions.length || !this.importReviewSignals) return result;
    const canImport = await this.run(ctx, "outcome.report", async db => {
      try { await this.authorize(db, ctx, "changeset.propose"); return true; }
      catch (e) { if (e instanceof Error && e.message === "FORBIDDEN") return false; throw e; }
    });
    if (!canImport) return { ...result, reviewImport: { status: "pending" } };
    try {
      const imported = await this.importReviewSignals(ctx, result.id),
        requestId = `agent_${result.id}`;
      return {
        ...result,
        reviewImport: {
          status: imported.imported.includes(requestId)
            ? "imported"
            : imported.acknowledged?.includes(requestId)
              ? "existing"
              : "pending",
          newRequestIds: imported.imported,
        },
      };
    } catch (e) {
      const code =
        e instanceof Error && /^[A-Z_]{3,60}$/.test(e.message)
          ? e.message
          : "REVIEW_IMPORT_FAILED";
      if (["UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND"].includes(code)) throw e;
      return { ...result, reviewImport: { status: "pending", code } };
    }
  }
  private async personalAccess(
    db: PoolClient,
    ctx: Context,
    p: Pick<PersonalPage, "sourceRefs" | "upstream" | "links">,
  ) {
    await this.refs(db, ctx, p.sourceRefs);
    for (const ref of p.sourceRefs)
      await this.authorize(db, ctx, "local.copy", {
        kind: "source",
        id: ref.id,
      });
    if (p.upstream) {
      if (p.upstream.spaceId !== ctx.workspaceId)
        throw Error("SOURCE_SCOPE_CONFLICT");
      await this.binding(
        db,
        ctx,
        { kind: "page", id: p.upstream.pageId },
        "local.copy",
      );
    }
    for (const linked of p.links)
      await this.binding(db, ctx, { kind: "page", id: linked }, "local.copy");
  }
  private async connectorSnapshot(ctx: Context, metadataOnly: boolean) {
    return this.run(ctx, "personal.sync", async (db) => {
      const { state } = await this.runtime.view(db, ctx);
      const shared = [];
      for (const p of state.pages) {
        try {
          await this.authorize(db, ctx, "local.copy", {
            kind: "page",
            id: p.id,
          });
        } catch (e) {
          if (
            e instanceof Error &&
            ["FORBIDDEN", "NOT_FOUND"].includes(e.message)
          )
            continue;
          throw e;
        }
        const sourceRefs = inheritedProvenance(p).sourceIds.map((id) => ({
          id,
          version: 1,
          location: "content",
        }));
        shared.push({
          id: p.id,
          title: p.title,
          content: current(p).content,
          links: p.links ?? [],
          sourceRefs,
          spaceId: ctx.workspaceId,
          version: current(p).number,
          localCopyAllowed: true as const,
        });
      }
      const rows = await db.query(
          "SELECT data FROM agent_personal_pages WHERE workspace_id=$1 AND owner_id=$2 ORDER BY id",
          [ctx.workspaceId, ctx.principalId],
        ),
        personal: PersonalPage[] = [];
      for (const r of rows.rows) {
        try {
          await this.personalAccess(db, ctx, r.data);
          personal.push(r.data);
        } catch (e) {
          if (
            e instanceof Error &&
            ["FORBIDDEN", "NOT_FOUND"].includes(e.message)
          )
            continue;
          throw e;
        }
      }
      if (metadataOnly) {
        const meta = (p: { id: string; spaceId: string; version: number }) => ({
          id: p.id,
          spaceId: p.spaceId,
          version: p.version,
        });
        return {
          shared: shared.map(meta),
          personal: personal.map(meta),
          backend: "operational-server",
        };
      }
      return { shared, personal, backend: "operational-server" };
    });
  }
  async connector(
    ctx: Context,
    action: string,
    input: unknown,
  ): Promise<unknown> {
    if (action === "snapshot" || action === "access") {
      z.object({}).strict().parse(input);
      return this.connectorSnapshot(ctx, action === "access");
    }
    if (action === "check-local") {
      const q = z
        .object({
          sourceRefs,
          links: z.array(id).max(100),
          upstream: upstream.optional(),
        })
        .strict()
        .parse(input);
      return this.run(ctx, "personal.sync", async (db) => {
        await this.personalAccess(db, ctx, q);
        return { authorized: true };
      });
    }
    if (action === "push") {
      const q = z
        .object({
          mutationId: id,
          baseVersion: z.number().int().min(0),
          page: personalPage,
        })
        .strict()
        .parse(input);
      return this.mutation(
        ctx,
        "personal.push",
        q.mutationId,
        q,
        "personal.sync",
        (complete) =>
          this.run(ctx, "personal.sync", async (db) => {
            await this.personalAccess(db, ctx, q.page);
            const row = await db.query(
              "SELECT revision,data FROM agent_personal_pages WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
              [ctx.workspaceId, ctx.principalId, q.page.id],
            );
            if ((row.rows[0]?.revision ?? 0) !== q.baseVersion)
              throw Error("STALE_VERSION");
            const old = row.rows[0]?.data as PersonalPage | undefined;
            if (old) {
              await this.personalAccess(db, ctx, old);
              if (
                fingerprint(old.upstream ?? null) !==
                  fingerprint(q.page.upstream ?? null) ||
                fingerprint(old.sourceRefs) !== fingerprint(q.page.sourceRefs)
              )
                throw Error("SOURCE_SCOPE_CONFLICT");
            }
            if (q.page.upstream) {
              const { state } = await this.runtime.view(db, ctx),
                origin = state.pages.find(
                  (p) => p.id === q.page.upstream!.pageId,
                );
              if (!origin) throw Error("NOT_FOUND");
              if (!old && current(origin).number !== q.page.upstream.version)
                throw Error("STALE_VERSION");
              const required = inheritedProvenance(origin).sourceIds.map(
                (id) => ({ id, version: 1, location: "content" }),
              );
              if (
                required.some(
                  (ref) =>
                    !q.page.sourceRefs.some(
                      (r) => r.id === ref.id && r.version === 1,
                    ),
                )
              )
                throw Error("EVIDENCE_MISSING");
            }
            for (const link of q.page.links)
              await this.binding(
                db,
                ctx,
                { kind: "page", id: link },
                "local.copy",
              );
            const result = { ...q.page, version: q.baseVersion + 1 };
            await db.query(
              "INSERT INTO agent_personal_pages(workspace_id,owner_id,id,revision,data) VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,owner_id,id) DO UPDATE SET revision=excluded.revision,data=excluded.data,updated_at=now()",
              [
                ctx.workspaceId,
                ctx.principalId,
                q.page.id,
                result.version,
                result,
              ],
            );
            await db.query(
              "INSERT INTO agent_personal_revisions(workspace_id,owner_id,page_id,revision,data) VALUES($1,$2,$3,$4,$5)",
              [
                ctx.workspaceId,
                ctx.principalId,
                q.page.id,
                result.version,
                result,
              ],
            );
            await complete(db, result, [
              ...(q.page.upstream
                ? [{ kind: "page" as const, id: q.page.upstream.pageId }]
                : []),
              ...q.page.sourceRefs.map((r) => ({
                kind: "source" as const,
                id: r.id,
              })),
              ...q.page.links.map((id) => ({ kind: "page" as const, id })),
            ]);
            return result;
          }),
        async (db) => {
          await this.personalAccess(db, ctx, q.page);
        },
      );
    }
    if (action === "propose-batch") {
      const q = z
        .object({
          id,
          targetSpaceId: id,
          selections: z
            .array(
              z
                .object({
                  pageId: id,
                  baseVersion: z.number().int().positive(),
                  personalVersion: z.number().int().positive(),
                })
                .strict(),
            )
            .min(1)
            .max(20),
        })
        .strict()
        .parse(input);
      if (q.targetSpaceId !== ctx.workspaceId)
        throw Error("SOURCE_SCOPE_CONFLICT");
      if (
        new Set(q.selections.map((s) => s.pageId)).size !== q.selections.length
      )
        throw Error("VALIDATION_FAILED");
      const prepare = async (db: PoolClient, lock = false) => {
        await this.authorize(db, ctx, "personal.sync");
        const { state } = await this.runtime.view(db, ctx);
        const updates: z.infer<typeof updatesSchema> = [],
          refs: z.infer<typeof sourceRefs> = [],
          resources: Binding[] = [];
        for (const selection of [...q.selections].sort((a, b) =>
          a.pageId.localeCompare(b.pageId),
        )) {
          const row = await db.query(
            `SELECT revision,data FROM agent_personal_pages WHERE workspace_id=$1 AND owner_id=$2 AND id=$3${lock ? " FOR UPDATE" : ""}`,
            [ctx.workspaceId, ctx.principalId, selection.pageId],
          );
          if (!row.rowCount) throw Error("NOT_FOUND");
          if (row.rows[0].revision !== selection.personalVersion)
            throw Error("STALE_PERSONAL_VERSION");
          const personal = row.rows[0].data as PersonalPage;
          await this.personalAccess(db, ctx, personal);
          if (!personal.upstream) throw Error("SOURCE_REGISTRATION_REQUIRED");
          const page = state.pages.find(
            (p) => p.id === personal.upstream!.pageId,
          );
          if (!page) throw Error("NOT_FOUND");
          if (
            current(page).number !== selection.baseVersion ||
            personal.upstream.version !== selection.baseVersion
          )
            throw Error("STALE_VERSION");
          if (updates.some((u) => u.id === page.id))
            throw Error("VALIDATION_FAILED");
          updates.push({
            ...draftOf(page),
            title: personal.title,
            content: personal.content,
            links: personal.links,
          });
          refs.push(...personal.sourceRefs);
          resources.push(
            { kind: "page", id: page.id },
            ...personal.sourceRefs.map((r) => ({
              kind: "source" as const,
              id: r.id,
            })),
            ...personal.links.map((id) => ({ kind: "page" as const, id })),
          );
        }
        const uniqueRefs = [
          ...new Map(refs.map((r) => [fingerprint(r), r])).values(),
        ];
        return { updates, source_refs: uniqueRefs, resources };
      };
      return this.mutation(
        ctx,
        "personal.propose-batch",
        q.id,
        q,
        "changeset.propose",
        async (complete) => {
          const prepared = await this.run(ctx, "changeset.propose", (db) =>
            prepare(db),
          );
          return this.proposeChange(
            ctx,
            {
              updates: prepared.updates,
              source_refs: prepared.source_refs,
              idempotency_key: `personal-batch-${fingerprint([ctx.workspaceId, ctx.principalId, q])}`,
            },
            async (db, result) => {
              const current = await prepare(db, true);
              await complete(db, result, current.resources);
            },
            async (db) => {
              await prepare(db);
            },
          );
        },
        async (db) => {
          await prepare(db);
        },
      );
    }
    if (action === "propose") {
      const q = z
        .object({
          id,
          pageId: id,
          targetSpaceId: id,
          baseVersion: z.number().int().min(0),
          personalVersion: z.number().int().positive(),
        })
        .strict()
        .parse(input);
      if (q.targetSpaceId !== ctx.workspaceId)
        throw Error("SOURCE_SCOPE_CONFLICT");
      const prepared = await this.run(ctx, "changeset.propose", async (db) => {
        await this.authorize(db, ctx, "personal.sync");
        const row = await db.query(
          "SELECT revision,data FROM agent_personal_pages WHERE workspace_id=$1 AND owner_id=$2 AND id=$3",
          [ctx.workspaceId, ctx.principalId, q.pageId],
        );
        if (!row.rowCount) throw Error("NOT_FOUND");
        if (row.rows[0].revision !== q.personalVersion)
          throw Error("STALE_PERSONAL_VERSION");
        const personal = row.rows[0].data as PersonalPage;
        await this.personalAccess(db, ctx, personal);
        if (!personal.upstream) throw Error("SOURCE_REGISTRATION_REQUIRED");
        const { state } = await this.runtime.view(db, ctx),
          page = state.pages.find((p) => p.id === personal.upstream!.pageId);
        if (!page) throw Error("NOT_FOUND");
        if (
          current(page).number !== q.baseVersion ||
          personal.upstream.version !== q.baseVersion
        )
          throw Error("STALE_VERSION");
        return {
          updates: [
            {
              ...draftOf(page),
              content: personal.content,
              links: personal.links,
            },
          ],
          source_refs: personal.sourceRefs,
          idempotency_key: q.id,
        };
      });
      const guard = async (db: PoolClient) => {
        await this.authorize(db, ctx, "personal.sync");
        const row = await db.query(
          "SELECT revision,data FROM agent_personal_pages WHERE workspace_id=$1 AND owner_id=$2 AND id=$3 FOR UPDATE",
          [ctx.workspaceId, ctx.principalId, q.pageId],
        );
        if (row.rows[0]?.revision !== q.personalVersion)
          throw Error("STALE_PERSONAL_VERSION");
        await this.personalAccess(db, ctx, row.rows[0].data as PersonalPage);
      };
      return this.proposeChange(ctx, prepared, guard, guard);
    }
    if (action === "proposal") {
      const q = z.object({ id }).strict().parse(input);
      return this.run(ctx, "changeset.propose", async (db) => {
        const row = await db.query(
          "SELECT result,resources FROM agent_requests WHERE workspace_id=$1 AND principal_id=$2 AND operation='propose' AND key=$3",
          [ctx.workspaceId, ctx.principalId, q.id],
        );
        if (!row.rowCount) throw Error("NOT_FOUND");
        for (const r of row.rows[0].resources as Binding[])
          await this.binding(db, ctx, r);
        return row.rows[0].result;
      });
    }
    throw Error("UNKNOWN_OPERATION");
  }
}
