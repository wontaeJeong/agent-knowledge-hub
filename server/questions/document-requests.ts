import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { authorizeActionDb, authorizeInTransaction } from "../access";
import { recordInboxEvent } from "../collaboration/inbox";
import { transaction } from "../database";
import { fingerprint } from "../provenance";
import { audit } from "../repository";
import type { Context } from "../service";
import { VersionService } from "../workflows/versions/service";
import { assertQuestionWritesNotErased } from "./erasure-fence";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const teamRequest = z
  .object({
    targetSpaceId: id,
    teamId: id,
    confirmed: z.literal(true),
    message: z.string().trim().min(1).max(2000),
    nonce: id,
  })
  .strict();
const answerInput = z
  .object({ id, pageId: id, version: z.number().int().positive() })
  .strict();
const denied = (e: unknown) =>
  e instanceof Error &&
  ["NOT_FOUND", "FORBIDDEN", "STALE_VERSION"].includes(e.message);
const kind = "document-request.created";
type Answer = { pageId: string; version: number };
type RequestRow = {
  id: string;
  principal_id: string;
  data: { teamId: string; message: string; answer?: Answer };
};
async function team(
  db: PoolClient,
  ctx: Context,
  action: "knowledge.read" | "comment.write" | "triage.manage" | "outcome.report",
) {
  const access = await authorizeActionDb(db, ctx, action);
  if (
    access.space.namespaceKind !== "team" ||
    !(
      await db.query(
        "SELECT 1 FROM access_team_members WHERE team_id=$1 AND principal_id=$2 AND active",
        [access.space.namespaceId, ctx.principalId],
      )
    ).rowCount
  )
    throw Error("NOT_FOUND");
  return access.space.namespaceId;
}
export async function assertRequestTeam(db: PoolClient, ctx: Context, destination: {targetSpaceId:string;teamId:string}, action: "comment.write" | "outcome.report") {
  if (ctx.workspaceId !== destination.targetSpaceId || (await team(db, ctx, action)) !== destination.teamId)
    throw Error("NOT_FOUND");
}
/** Called within the confirmed destination workspace transaction. No originating search data is accepted. */
export async function saveTeamRequest(
  db: PoolClient,
  ctx: Context,
  raw: unknown,
  action: "comment.write" | "outcome.report" = "comment.write",
) {
  const d = teamRequest.parse(raw);
  await assertRequestTeam(db, ctx, d, action);
  await assertQuestionWritesNotErased(db, ctx.workspaceId);
  const requestId = "dr-" + fingerprint([ctx.principalId, d.nonce]);
  const text = { teamId: d.teamId, message: d.message };
  const inserted = await db.query(
    "INSERT INTO workflow_events(workspace_id,id,principal_id,kind,resource_id,data) VALUES($1,$2,$3,$4,$2,$5) ON CONFLICT DO NOTHING RETURNING id",
    [ctx.workspaceId, requestId, ctx.principalId, kind, text],
  );
  if (!inserted.rowCount) {
    const prior = (
      await db.query(
        "SELECT data FROM workflow_events WHERE workspace_id=$1 AND id=$2 AND principal_id=$3 AND kind=$4",
        [ctx.workspaceId, requestId, ctx.principalId, kind],
      )
    ).rows[0]?.data;
    if (prior?.teamId !== d.teamId || prior?.message !== d.message)
      throw Error("IDEMPOTENCY_CONFLICT");
  } else await audit(db, ctx, "document-request.create", requestId);
  return { id: requestId };
}
export class DocumentRequests {
  readonly versions: VersionService;
  constructor(readonly pool: Pool) {
    this.versions = new VersionService(pool, authorizeInTransaction);
  }
  async create(ctx: Context, raw: unknown) {
    const d = teamRequest.parse(raw);
    if (ctx.credentialId) throw Error("FORBIDDEN");
    await ctx.authorization?.revalidate();
    const result = await transaction(this.pool, d.targetSpaceId, async (db) => {
      await authorizeActionDb(db, ctx, "knowledge.read");
      const target = { ...ctx, workspaceId: d.targetSpaceId };
      return saveTeamRequest(db, target, d);
    });
    await ctx.authorization?.revalidate();
    return result;
  }
  async list(ctx: Context, cursor?: string | null) {
    if (cursor) id.parse(cursor);
    const read = () =>
      transaction(this.pool, ctx.workspaceId, async (db) => {
        const teamId = await team(db, ctx, "knowledge.read");
        let triage = true;
        try {
          await team(db, ctx, "triage.manage");
        } catch (e) {
          if (!denied(e)) throw e;
          triage = false;
        }
        const { rows } = await db.query<RequestRow>(
          `SELECT id,principal_id,data FROM workflow_events WHERE workspace_id=$1 AND kind=$2
        AND data->>'teamId'=$3 AND (principal_id=$4 OR ($5 AND NOT data ? 'answer')) AND ($6::text IS NULL OR id>$6)
        ORDER BY id LIMIT 26`,
          [
            ctx.workspaceId,
            kind,
            teamId,
            ctx.principalId,
            triage,
            cursor ?? null,
          ],
        );
        const items = [];
        for (const row of rows.slice(0, 25)) {
          let answer = row.data.answer ?? null;
          if (answer)
            try {
              await this.versions.versionDb(
                db,
                ctx,
                answer.pageId,
                answer.version,
              );
            } catch (e) {
              if (!denied(e)) throw e;
              answer = null;
            }
          items.push({
            id: row.id,
            message: row.data.message,
            status: row.data.answer ? "answered" : "pending",
            answer,
            canAnswer: triage && !row.data.answer,
          });
        }
        return { items, nextCursor: rows.length > 25 ? items[24].id : null };
      });
    await ctx.authorization?.revalidate();
    const result = await read();
    if (!ctx.authorization) return result;
    await ctx.authorization.revalidate();
    return read();
  }
  async answer(ctx: Context, raw: unknown) {
    const d = answerInput.parse(raw);
    await ctx.authorization?.revalidate();
    const result = await transaction(this.pool, ctx.workspaceId, async (db) => {
      const teamId = await team(db, ctx, "triage.manage");
      await assertQuestionWritesNotErased(db, ctx.workspaceId);
      const row = (
        await db.query<RequestRow>(
          "SELECT id,principal_id,data FROM workflow_events WHERE workspace_id=$1 AND kind=$2 AND id=$3 AND data->>'teamId'=$4 FOR UPDATE",
          [ctx.workspaceId, kind, d.id, teamId],
        )
      ).rows[0];
      if (!row) throw Error("NOT_FOUND");
      await this.versions.versionDb(db, ctx, d.pageId, d.version);
      const recipient = {
        workspaceId: ctx.workspaceId,
        principalId: row.principal_id,
      };
      await team(db, recipient, "knowledge.read");
      await this.versions.versionDb(db, recipient, d.pageId, d.version);
      const answer = { pageId: d.pageId, version: d.version };
      if (row.data.answer) {
        if (fingerprint(row.data.answer) !== fingerprint(answer))
          throw Error("STALE_VERSION");
        return { id: d.id };
      }
      await db.query(
        "UPDATE workflow_events SET data=jsonb_set(data,'{answer}',$3::jsonb) WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, d.id, answer],
      );
      await recordInboxEvent(db, {
        workspaceId: ctx.workspaceId,
        principalId: recipient.principalId,
        id: randomUUID(),
        eventKey: "document-request-answered:" + d.id,
        kind: "document-request-answered",
        pageId: d.pageId,
        version: d.version,
        data: { requestId: d.id },
      });
      await audit(db, ctx, "document-request.answer", d.id);
      return { id: d.id };
    });
    await ctx.authorization?.revalidate();
    return result;
  }
}
