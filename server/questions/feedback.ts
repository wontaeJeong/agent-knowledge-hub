import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Context } from "../service";
import { transaction } from "../database";
import { assertEnvelope, fingerprint, type InputEnvelope } from "../provenance";
import { VersionService } from "../workflows/versions/service";
import { recordInboxEvent } from "../collaboration/inbox";
import { current } from "../../src/domain/wiki";
import type { Answer } from "../../src/domain/wiki";
import type { State, Page, Version } from "../../src/domain/types";
import type { RuntimeService } from "../runtime/knowledge";
import { authorizeActionDb, effectiveAccess } from "../access/index";
import { audit } from "../repository";
import type { QuestionAuthorizer } from "./service";
import { assertQuestionWritesNotErased } from "./erasure-fence";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const reportInput = z
  .object({
    answerId: id,
    version: z.literal(1),
    nonce: id,
    category: z.enum(["incorrect", "citationmissing", "exposure"]),
    reason: z.string().trim().min(1).max(5000),
  })
  .strict();
const target = z.object({
  feedbackId: id,
  pageId: id,
  version: z.number().int().positive(),
});
const decision = z.discriminatedUnion("action", [
  target.extend({ action: z.literal("claim") }).strict(),
  target.extend({ action: z.literal("link"), batchId: id }).strict(),
  target
    .extend({
      action: z.literal("dismiss"),
      reason: z.string().trim().min(1).max(5000),
    })
    .strict(),
]);
function hidden(error: unknown) {
  return (
    error instanceof Error &&
    ["NOT_FOUND", "FORBIDDEN", "STALE_VERSION"].includes(error.message)
  );
}
type Work = {
  pageId: string;
  version: number;
  ownerRevision: number | null;
  recipientIds: string[];
  status: "pending" | "pending-unassigned";
  evidenceKeys: {
    pageId: string;
    version: number;
    sourceIds: string[];
    citationIndexes: number[];
  };
};
type Saved = Answer & {
  inputEnvelope: InputEnvelope;
  requestAuthorizationPending?: boolean;
};
export class QuestionFeedback {
  constructor(
    readonly pool: Pool,
    readonly options: {
      authorize: QuestionAuthorizer;
      runtime: RuntimeService;
    },
    readonly guard: (db: PoolClient, ctx: Context) => Promise<void>,
  ) {}
  private async run<T>(ctx: Context, work: (db: PoolClient) => Promise<T>) {
    await ctx.authorization?.revalidate();
    const result = await transaction(this.pool, ctx.workspaceId, async (db) => {
      await this.guard(db, ctx);
      return work(db);
    });
    await ctx.authorization?.revalidate();
    return result;
  }
  private async check(
    db: PoolClient,
    ctx: Context,
    state: State,
    envelope: InputEnvelope,
  ) {
    await assertEnvelope(db, ctx, state, envelope);
    for (const p of envelope.pageIds)
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "page",
        id: p,
      });
    for (const s of envelope.sourceIds)
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "source",
        id: s,
      });
  }
  private async answer(
    db: PoolClient,
    ctx: Context,
    answerId: string,
    state: State,
  ) {
    const row = (
      await db.query(
        "SELECT principal_id,data FROM runtime_answers WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, answerId],
      )
    ).rows[0];
    const answer = row?.data as Saved | undefined;
    if (!answer || answer.requestAuthorizationPending || !answer.inputEnvelope)
      throw Error("NOT_FOUND");
    if (row.principal_id !== ctx.principalId) {
      // Only a real publication receipt permits reporting another author's answer.
      // Existence/title of private answer-* candidates is never sufficient.
      const published = state.pages.find((p) => p.id === `answer-${answerId}`);
      const version = published && current(published);
      if (!published || !version?.batchId) throw Error("NOT_FOUND");
      const receipt = (
        await db.query(
          "SELECT b.data FROM publications p JOIN batches b ON b.workspace_id=p.workspace_id AND b.id=p.batch_id WHERE p.workspace_id=$1 AND p.batch_id=$2",
          [ctx.workspaceId, version.batchId],
        )
      ).rows[0];
      if (receipt?.data.answerId !== answerId) throw Error("NOT_FOUND");
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "page",
        id: published.id,
      });
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "page",
        id: published.id,
      });
    }
    await this.check(db, ctx, state, answer.inputEnvelope);
    return answer;
  }
  private async routing(
    db: PoolClient,
    ctx: Context,
    page: Page,
    version: Version,
    checkRecipient: (recipient: Context) => Promise<void>,
  ) {
    const pageId = page.id;
    const owner = (
      await db.query(
        "SELECT * FROM governance_business_owners WHERE workspace_id=$1 AND page_id=$2 FOR SHARE",
        [ctx.workspaceId, pageId],
      )
    ).rows[0];
    const candidates: string[] = [];
    const activeOwner =
      owner &&
      (
        await db.query(
          "SELECT 1 FROM access_principals WHERE id=$1 AND active AND kind='human'",
          [owner.owner_id],
        )
      ).rowCount;
    if (activeOwner) {
      candidates.push(owner.owner_id);
      if (version.batchId) {
        const assignment = (
          await db.query(
            "SELECT a.* FROM governance_review_assignments a JOIN batches b ON b.workspace_id=a.workspace_id AND b.id=a.batch_id AND b.hash=a.batch_hash WHERE a.workspace_id=$1 AND a.batch_id=$2 FOR SHARE OF a,b",
            [ctx.workspaceId, version.batchId],
          )
        ).rows[0];
        if (assignment)
          candidates.push(
            ...assignment.assignee_ids.filter(
              (p: string) => !assignment.absent_ids.includes(p),
            ),
          );
      }
    }
    const recipientIds: string[] = [];
    for (const principalId of new Set(candidates)) {
      const recipient = { workspaceId: ctx.workspaceId, principalId };
      try {
        if (
          !(
            await db.query(
              "SELECT 1 FROM access_principals WHERE id=$1 AND active AND kind='human'",
              [principalId],
            )
          ).rowCount
        )
          continue;
        if (principalId !== owner.owner_id) {
          await authorizeActionDb(db, recipient, "changeset.approve");
          await this.options.authorize(db, recipient, "changeset.approve");
          if (
            !(
              await db.query(
                "SELECT 1 FROM access_reviewers WHERE workspace_id=$1 AND principal_id=$2",
                [ctx.workspaceId, principalId],
              )
            ).rowCount
          )
            continue;
          const batch = (
            await db.query(
              "SELECT b.data,a.principal_id AS author FROM batches b LEFT JOIN access_batch_authors a ON a.workspace_id=b.workspace_id AND a.batch_id=b.id WHERE b.workspace_id=$1 AND b.id=$2",
              [ctx.workspaceId, version.batchId],
            )
          ).rows[0];
          if (
            !batch ||
            !batch.author ||
            [
              batch.author,
              batch.data.proposedBy,
              batch.data.importAuthorId,
            ].includes(principalId)
          )
            continue;
          const rules = (
            await db.query(
              "SELECT reviewer_ids FROM access_review_rules WHERE workspace_id=$1 AND (document_type=$2 OR (document_type='official-standard' AND $3='공식 기준'))",
              [ctx.workspaceId, page.category, page.status],
            )
          ).rows;
          if (rules.some((r) => !r.reviewer_ids.includes(principalId)))
            continue;
        }
        await authorizeActionDb(db, recipient, "knowledge.read", {
          kind: "page",
          id: pageId,
        });
        await this.options.authorize(db, recipient, "knowledge.read", {
          kind: "page",
          id: pageId,
        });
        await checkRecipient(recipient);
        recipientIds.push(principalId);
      } catch (e) {
        if (!(
          e instanceof Error &&
          ["NOT_FOUND", "FORBIDDEN", "STALE_VERSION"].includes(e.message)
        ))
          throw e;
      }
    }
    return { recipientIds, ownerRevision: owner?.revision ?? null };
  }
  private async routed(
    db: PoolClient,
    ctx: Context,
    state: State,
    work: { pageId: string; version: number; recipientIds: string[] },
  ) {
    if (!work.recipientIds.length) return true;
    if (!work.recipientIds.includes(ctx.principalId)) return false;
    const page = state.pages.find((p) => p.id === work.pageId);
    const version = page?.versions.find((v) => v.number === work.version);
    if (!page || !version) return false;
    const { recipientIds } = await this.routing(
      db,
      ctx,
      page,
      version,
      async () => {},
    );
    return recipientIds.includes(ctx.principalId);
  }
  private async checkReport(
    db: PoolClient,
    ctx: Context,
    envelope: InputEnvelope,
    work: { pageId: string; version: number }[],
  ) {
    // A report concerns pinned versions. Keep the original audience ceiling
    // and recheck those versions and source permissions under today's policy.
    const versions = new VersionService(this.pool, this.options.authorize);
    for (const pageId of envelope.pageIds) {
      const item = work.find((w) => w.pageId === pageId);
      if (!item || !envelope.acl["page:" + pageId]?.includes(ctx.principalId))
        throw Error("NOT_FOUND");
      await versions.versionDb(db, ctx, pageId, item.version);
    }
    for (const sourceId of envelope.sourceIds) {
      if (!envelope.acl["source:" + sourceId]?.includes(ctx.principalId))
        throw Error("NOT_FOUND");
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "source",
        id: sourceId,
      });
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "source",
        id: sourceId,
      });
    }
  }
  async report(ctx: Context, raw: unknown) {
    const input = reportInput.parse(raw);
    return this.run(ctx, async (db) => {
      await assertQuestionWritesNotErased(db, ctx.workspaceId);
      const state = (await this.options.runtime.view(db, ctx)).state;
      const answer = await this.answer(db, ctx, input.answerId, state);
      const requestHash = fingerprint(input);
      const existing = (
        await db.query(
          "SELECT * FROM question_feedback WHERE workspace_id=$1 AND principal_id=$2 AND nonce=$3",
          [ctx.workspaceId, ctx.principalId, input.nonce],
        )
      ).rows[0];
      if (existing) {
        if (existing.request_hash !== requestHash)
          throw Error("IDEMPOTENCY_CONFLICT");
        return this.result(db, ctx, existing.id, input.answerId);
      }
      const work: Work[] = [];
      for (const pageId of answer.inputEnvelope.pageIds) {
        const page = state.pages.find((p) => p.id === pageId);
        if (!page) throw Error("STALE_VERSION");
        const version = current(page);
        const { recipientIds, ownerRevision } = await this.routing(
          db,
          ctx,
          page,
          version,
          (recipient) => this.check(db, recipient, state, answer.inputEnvelope),
        );
        const evidenceKeys = {
          pageId,
          version: version.number,
          sourceIds: [...version.sourceIds],
          citationIndexes: answer.citations.flatMap((c, i) =>
            c.pageId === pageId && c.version === version.number ? [i] : [],
          ),
        };
        work.push({
          pageId,
          version: version.number,
          ownerRevision,
          recipientIds: recipientIds.sort(),
          status: recipientIds.length ? "pending" : "pending-unassigned",
          evidenceKeys,
        });
      }
      // Re-read after qualified routing callbacks. Claims never approve a document or
      // become independent execution evidence; exact input ancestry remains binding.
      await this.check(
        db,
        ctx,
        (await this.options.runtime.view(db, ctx)).state,
        answer.inputEnvelope,
      );
      const currentAnswer = await this.answer(
        db,
        ctx,
        input.answerId,
        (await this.options.runtime.view(db, ctx)).state,
      );
      if (fingerprint(currentAnswer) !== fingerprint(answer))
        throw Error("STALE_VERSION");
      const feedbackId = randomUUID();
      await db.query(
        "INSERT INTO question_feedback(workspace_id,id,principal_id,nonce,request_hash,answer_id,answer_version,category,reason,evidence,input_envelope) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10)",
        [
          ctx.workspaceId,
          feedbackId,
          ctx.principalId,
          input.nonce,
          requestHash,
          input.answerId,
          input.category,
          input.reason,
          { citations: answer.citations, claim: true, verified: false },
          answer.inputEnvelope,
        ],
      );
      for (const w of work)
        await db.query(
          "INSERT INTO question_feedback_work(workspace_id,feedback_id,page_id,page_version,owner_revision,recipient_ids,status,evidence_keys) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            ctx.workspaceId,
            feedbackId,
            w.pageId,
            w.version,
            w.ownerRevision,
            w.recipientIds,
            w.status,
            w.evidenceKeys,
          ],
        );
      await audit(db, ctx, "question.feedback", feedbackId);
      return this.result(db, ctx, feedbackId, input.answerId);
    });
  }
  private async triager(db: PoolClient, ctx: Context) {
    if (
      ctx.credentialId ||
      !(
        await db.query(
          "SELECT 1 FROM access_principals WHERE id=$1 AND active AND kind='human'",
          [ctx.principalId],
        )
      ).rowCount
    )
      return false;
    try {
      const action = (await effectiveAccess(db, ctx)).legacyRole
        ? "changeset.approve"
        : "triage.manage";
      await authorizeActionDb(db, ctx, action);
      await this.options.authorize(db, ctx, action);
      return true;
    } catch (e) {
      if (hidden(e)) return false;
      throw e;
    }
  }
  async act(ctx: Context, raw: unknown) {
    const d = decision.parse(raw);
    return this.run(ctx, async (db) => {
      await assertQuestionWritesNotErased(db, ctx.workspaceId);
      if (!(await this.triager(db, ctx))) throw Error("FORBIDDEN");
      const keys = [ctx.workspaceId, d.feedbackId, d.pageId, d.version];
      const w = (
        await db.query(
          `SELECT w.*, f.input_envelope, f.principal_id AS reporter
        FROM question_feedback_work w JOIN question_feedback f ON f.workspace_id=w.workspace_id AND f.id=w.feedback_id
        WHERE w.workspace_id=$1 AND w.feedback_id=$2 AND w.page_id=$3 AND w.page_version=$4 FOR UPDATE OF w`,
          keys,
        )
      ).rows[0];
      if (
        !w ||
        (w.recipient_ids.length && !w.recipient_ids.includes(ctx.principalId))
      )
        throw Error("NOT_FOUND");
      const state = (await this.options.runtime.view(db, ctx)).state;
      const report = await this.result(db, ctx, d.feedbackId, "");
      await this.checkReport(db, ctx, w.input_envelope, report.work);
      if (
        !(await this.routed(db, ctx, state, {
          pageId: d.pageId,
          version: d.version,
          recipientIds: w.recipient_ids,
        }))
      )
        throw Error("NOT_FOUND");
      if (d.action === "claim") {
        if (w.assignee_id === ctx.principalId) return { ok: true };
        if (w.assignee_id) throw Error("STALE_VERSION");
        await db.query(
          "UPDATE question_feedback_work SET assignee_id=$5 WHERE workspace_id=$1 AND feedback_id=$2 AND page_id=$3 AND page_version=$4",
          [...keys, ctx.principalId],
        );
      } else {
        if (w.assignee_id !== ctx.principalId) throw Error("FORBIDDEN");
        if (
          (d.action === "link" && w.batch_id === d.batchId) ||
          (d.action === "dismiss" && w.reason === d.reason)
        )
          return { ok: true };
        if (w.reason) throw Error("STALE_VERSION");
        if (w.batch_id) {
          const previous = (
            await db.query(
              "SELECT data->>'status' AS status FROM batches WHERE workspace_id=$1 AND id=$2",
              [ctx.workspaceId, w.batch_id],
            )
          ).rows[0];
          if (!["rejected", "conflict"].includes(previous?.status))
            throw Error("STALE_VERSION");
        }
        if (d.action === "link") {
          const versions = new VersionService(
            this.pool,
            this.options.authorize,
          );
          const { batch } = await versions.readBatchDb(db, ctx, d.batchId);
          if (
            !["pending", "approved"].includes(batch.status) ||
            !batch.updates.some(
              (update) =>
                update.id === d.pageId && update.baseVersion === d.version,
            )
          )
            throw Error("STALE_VERSION");
        }
        await db.query(
          "UPDATE question_feedback_work SET batch_id=$5,reason=$6 WHERE workspace_id=$1 AND feedback_id=$2 AND page_id=$3 AND page_version=$4",
          [
            ...keys,
            d.action === "link" ? d.batchId : null,
            d.action === "dismiss" ? d.reason : null,
          ],
        );
        const kind =
          d.action === "link" ? "feedback-proposed" : "feedback-dismissed";
        await recordInboxEvent(db, {
          workspaceId: ctx.workspaceId,
          principalId: w.reporter,
          id: randomUUID(),
          eventKey: fingerprint([
            kind,
            d.feedbackId,
            d.pageId,
            d.version,
            d.action === "link" ? d.batchId : null,
          ]),
          kind,
          pageId: d.pageId,
          version: d.version,
          data: { feedbackId: d.feedbackId },
        });
      }
      await audit(db, ctx, "question.feedback." + d.action, d.feedbackId);
      return { ok: true };
    });
  }
  private async result(
    db: PoolClient,
    ctx: Context,
    feedbackId: string,
    answerId: string,
    triage = false,
  ) {
    const rows = (
      await db.query(
        "SELECT w.*, (p.result->'versions'->>w.page_id)::integer AS published_version, b.data->>'status' AS proposal_status FROM question_feedback_work w LEFT JOIN publications p ON p.workspace_id=w.workspace_id AND p.batch_id=w.batch_id LEFT JOIN batches b ON b.workspace_id=w.workspace_id AND b.id=w.batch_id WHERE w.workspace_id=$1 AND w.feedback_id=$2 ORDER BY w.page_id,w.page_version",
        [ctx.workspaceId, feedbackId],
      )
    ).rows;
    return {
      id: feedbackId,
      answerId,
      version: 1,
      claim: true,
      verified: false,
      work: rows.map((r) => ({
        pageId: r.page_id,
        version: r.page_version,
        ownerRevision: r.owner_revision,
        recipientIds: r.recipient_ids as string[],
        assigneeId: r.assignee_id as string | null,
        status: r.published_version
          ? "published"
          : r.reason
            ? "dismissed"
            : r.batch_id &&
                !["rejected", "conflict"].includes(r.proposal_status)
              ? "proposed"
              : r.assignee_id
                ? "claimed"
                : r.status,
        publishedVersion: r.published_version,
        reason: r.reason,
        canClaim:
          triage &&
          !r.assignee_id &&
          (!r.recipient_ids.length ||
            r.recipient_ids.includes(ctx.principalId)),
        canDecide:
          triage &&
          r.assignee_id === ctx.principalId &&
          !r.reason &&
          (!r.batch_id || ["rejected", "conflict"].includes(r.proposal_status)),
        evidenceKeys: r.evidence_keys,
      })),
    };
  }
  async list(ctx: Context, raw: unknown = {}) {
    const input = z
      .object({
        cursor: id.optional(),
        limit: z.number().int().min(1).max(100).default(25),
      })
      .strict()
      .parse(raw);
    return this.run(ctx, async (db) => {
      const state = (await this.options.runtime.view(db, ctx)).state;
      const triage = await this.triager(db, ctx);
      const rows = (
        await db.query(
          "SELECT f.* FROM question_feedback f WHERE workspace_id=$1 AND ($3::text IS NULL OR f.id>$3) AND (principal_id=$2 OR EXISTS(SELECT 1 FROM question_feedback_work w WHERE w.workspace_id=f.workspace_id AND w.feedback_id=f.id AND ($2=ANY(w.recipient_ids) OR w.assignee_id=$2 OR ($4 AND w.assignee_id IS NULL AND cardinality(w.recipient_ids)=0)))) ORDER BY f.id",
          [ctx.workspaceId, ctx.principalId, input.cursor ?? null, triage],
        )
      ).rows;
      const items = [];
      for (const row of rows) {
        try {
          const result = await this.result(
            db,
            ctx,
            row.id,
            row.answer_id,
            triage,
          );
          await this.checkReport(db, ctx, row.input_envelope, result.work);
          const visibleWork = [];
          for (const w of result.work) {
            const routed = w.recipientIds.length
              ? await this.routed(db, ctx, state, w)
              : triage;
            if (
              row.principal_id !== ctx.principalId &&
              (!routed ||
                (!w.recipientIds.length &&
                  !w.canClaim &&
                  !w.canDecide &&
                  w.assigneeId !== ctx.principalId))
            )
              continue;
            if (w.publishedVersion)
              await new VersionService(
                this.pool,
                this.options.authorize,
              ).versionDb(db, ctx, w.pageId, w.publishedVersion);
            visibleWork.push({
              ...w,
              canClaim: w.canClaim && routed,
              canDecide: w.canDecide && routed,
            });
          }
          if (!visibleWork.length && row.principal_id !== ctx.principalId)
            continue;
          result.work = visibleWork;
          items.push({
            category: row.category,
            reason: row.reason,
            ...result,
          });
          if (items.length > input.limit) break;
        } catch (e) {
          if (!(
            e instanceof Error &&
            ["NOT_FOUND", "FORBIDDEN", "STALE_VERSION"].includes(e.message)
          ))
            throw e;
        }
      }
      return {
        items: items.slice(0, input.limit),
        nextCursor:
          items.length > input.limit ? items[input.limit - 1].id : null,
      };
    });
  }
}
