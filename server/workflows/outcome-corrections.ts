import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { authorizeInTransaction } from "../access/index";
import { recordInboxEvent } from "../collaboration/inbox";
import { transaction } from "../database";
import { fingerprint } from "../provenance";
import { assertQuestionWritesNotErased } from "../questions/erasure-fence";
import type { Context } from "../service";
import { VersionService } from "./versions/service";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const page = z.object({ cursor: id.nullable().optional() }).strict();
const pair = page.extend({
  pageId: id,
  usedVersion: z.number().int().positive(),
  correctedVersion: z.number().int().positive(),
});
const ack = z.object({ id }).strict();
const size = 25;
type Pair = z.infer<typeof pair>;
type Outcome = {
  id: string;
  principal_id: string;
  task_id: string | null;
  used_versions: { page_id: string; version: number }[];
  evidence: { id: string }[];
};
type Notice = {
  id: string;
  principal_id: string;
  page_id: string;
  version: number;
  data: {
    eventId: string;
    outcomeId: string;
    usedVersion: number;
    acknowledgedAt?: string;
  };
};
const receiptColumns =
  "id,principal_id,resource_id AS page_id,(data->>'correctedVersion')::int AS version,data";
const columns =
  "id,principal_id,data->>'task_id' AS task_id,data->'used_versions' AS used_versions,data->'evidence' AS evidence";
const denied = (e: unknown) =>
  e instanceof Error &&
  ["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED"].includes(e.message);
async function readable(
  versions: VersionService,
  db: PoolClient,
  ctx: Context,
  p: Pair,
  outcome: Outcome,
  canOpen = true,
) {
  try {
    const check = canOpen
      ? versions.versionDb.bind(versions)
      : versions.assertOutcomeVersion.bind(versions);
    await check(db, ctx, p.pageId, p.correctedVersion);
    for (const used of outcome.used_versions)
      await check(db, ctx, used.page_id, used.version);
    for (const ref of outcome.evidence ?? [])
      await authorizeInTransaction(
        db,
        ctx,
        canOpen ? "knowledge.read" : "outcome.report",
        { kind: "source", id: ref.id },
      );
    return true;
  } catch (e) {
    if (denied(e)) return false;
    throw e;
  }
}

/** Used by the inbox, personal queue, manager tracker and acknowledgement write. */
export async function projectCorrection(
  versions: VersionService,
  db: PoolClient,
  ctx: Context,
  n: Notice,
  canOpen = true,
) {
  const { rows } = await db.query<Outcome>(
    `SELECT ${columns} FROM agent_outcomes
    WHERE workspace_id=$1 AND principal_id=$2 AND data->'used_versions' @> $4::jsonb AND
      (id=$3 OR data->>'task_id'=(SELECT data->>'task_id' FROM agent_outcomes WHERE workspace_id=$1 AND principal_id=$2 AND id=$3))`,
    [
      ctx.workspaceId,
      n.principal_id,
      n.data.outcomeId,
      JSON.stringify([{ page_id: n.page_id, version: n.data.usedVersion }]),
    ],
  );
  const marked = (
    await db.query(
      `SELECT data FROM workflow_events WHERE workspace_id=$1 AND id=$2 AND kind='outcome-correction.important' AND resource_id=$3`,
      [ctx.workspaceId, n.data.eventId, n.page_id],
    )
  ).rows[0]?.data;
  if (
    !marked ||
    marked.usedVersion !== n.data.usedVersion ||
    marked.correctedVersion !== n.version
  )
    return null;
  const p = {
    pageId: n.page_id,
    usedVersion: n.data.usedVersion,
    correctedVersion: n.version,
  };
  for (const outcome of rows) {
    if (!(await readable(versions, db, ctx, p, outcome, canOpen))) continue;
    if (
      ctx.principalId !== n.principal_id &&
      !(await readable(
        versions,
        db,
        { workspaceId: ctx.workspaceId, principalId: n.principal_id },
        p,
        outcome,
      ))
    )
      continue;
    return {
      ...p,
      canOpen,
      id: n.id,
      taskId: outcome.task_id ?? outcome.id,
      reporter: n.principal_id,
      sourceCorrection: !!marked.sourceCorrection,
      status: n.data.acknowledgedAt ? "acknowledged" : "pending",
      acknowledgedAt: n.data.acknowledgedAt ?? null,
    };
  }
  return null;
}
export async function correctionInboxItem(
  versions: VersionService,
  db: PoolClient,
  ctx: Context,
  receiptId: string,
) {
  const row = (
    await db.query<Notice>(
      `SELECT ${receiptColumns} FROM workflow_events WHERE workspace_id=$1 AND principal_id=$2 AND kind='outcome-correction.task' AND id=$3`,
      [ctx.workspaceId, ctx.principalId, receiptId],
    )
  ).rows[0];
  return row ? projectCorrection(versions, db, ctx, row) : null;
}
async function createReceipt(
  versions: VersionService,
  db: PoolClient,
  manager: Context,
  eventId: string,
  p: Pair,
  outcome: Outcome,
) {
  if (!(await readable(versions, db, manager, p, outcome))) return;
  const recipient = {
    workspaceId: manager.workspaceId,
    principalId: outcome.principal_id,
  };
  if (!(await readable(versions, db, recipient, p, outcome))) return;
  const receiptId =
    "oc-" +
    fingerprint([
      eventId,
      recipient.principalId,
      outcome.task_id ? "task" : "report",
      outcome.task_id ?? outcome.id,
    ]);
  const data = {
    eventId,
    outcomeId: outcome.id,
    usedVersion: p.usedVersion,
    correctedVersion: p.correctedVersion,
  };
  const inserted = await db.query(
    "INSERT INTO workflow_events(workspace_id,id,principal_id,kind,resource_id,data) VALUES($1,$2,$3,'outcome-correction.task',$4,$5) ON CONFLICT DO NOTHING RETURNING id",
    [recipient.workspaceId, receiptId, recipient.principalId, p.pageId, data],
  );
  if (inserted.rowCount)
    await recordInboxEvent(db, {
      ...recipient,
      id: randomUUID(),
      eventKey: receiptId,
      pageId: p.pageId,
      version: p.correctedVersion,
      kind: "outcome-correction",
      data: { eventId, receiptId },
    });
}
export async function reconcileReportedUse(
  versions: VersionService,
  db: PoolClient,
  ctx: Context,
  outcomeId: string,
) {
  const outcome = (
    await db.query<Outcome>(
      `SELECT ${columns} FROM agent_outcomes WHERE workspace_id=$1 AND id=$2 AND principal_id=$3`,
      [ctx.workspaceId, outcomeId, ctx.principalId],
    )
  ).rows[0];
  if (!outcome?.used_versions.length) return;
  const { rows } = await db.query(
    `SELECT DISTINCT e.id,e.resource_id,e.principal_id,e.data FROM workflow_events e JOIN jsonb_array_elements($2::jsonb) v
    ON v->>'page_id'=e.resource_id AND v->>'version'=e.data->>'usedVersion' WHERE e.workspace_id=$1 AND e.kind='outcome-correction.important'`,
    [ctx.workspaceId, JSON.stringify(outcome.used_versions)],
  );
  for (const marker of rows) {
    const manager = {
      workspaceId: ctx.workspaceId,
      principalId: marker.principal_id,
    };
    try {
      await authorizeInTransaction(db, manager, "changeset.approve");
    } catch (e) {
      if (denied(e)) continue;
      throw e;
    }
    await createReceipt(
      versions,
      db,
      manager,
      marker.id,
      { pageId: marker.resource_id, ...marker.data },
      outcome,
    );
  }
}
export class OutcomeCorrections {
  readonly versions: VersionService;
  constructor(readonly pool: Pool) {
    this.versions = new VersionService(pool, authorizeInTransaction);
  }
  async act(
    ctx: Context,
    action: "request" | "track" | "mine" | "acknowledge",
    raw: unknown,
  ) {
    let scanAfter: string | null = null;
    const run = () =>
      transaction(this.pool, ctx.workspaceId, async (db) => {
        let canOpen = true;
        try {
          await authorizeInTransaction(db, ctx, "knowledge.read");
        } catch (e) {
          if (
            !ctx.credentialId ||
            !["mine", "acknowledge"].includes(action) ||
            !(e instanceof Error) ||
            e.message !== "FORBIDDEN"
          )
            throw e;
          await authorizeInTransaction(db, ctx, "outcome.report");
          canOpen = false;
        }
        if (action === "mine")
          return this.list(db, ctx, page.parse(raw), undefined, canOpen);
        if (action === "acknowledge") {
          const d = ack.parse(raw);
          if (ctx.credentialId)
            await authorizeInTransaction(db, ctx, "outcome.report");
          await assertQuestionWritesNotErased(db, ctx.workspaceId);
          const n = (
            await db.query<Notice>(
              `SELECT ${receiptColumns} FROM workflow_events WHERE workspace_id=$1 AND principal_id=$2 AND id=$3 AND kind='outcome-correction.task' FOR UPDATE`,
              [ctx.workspaceId, ctx.principalId, d.id],
            )
          ).rows[0];
          if (
            !n ||
            !(await projectCorrection(this.versions, db, ctx, n, canOpen))
          )
            throw Error("NOT_FOUND");
          if (!n.data.acknowledgedAt)
            await db.query(
              "UPDATE workflow_events SET data=data||jsonb_build_object('acknowledgedAt',clock_timestamp()) WHERE workspace_id=$1 AND id=$2",
              [ctx.workspaceId, n.id],
            );
          return { id: n.id, status: "acknowledged" };
        }
        if (ctx.credentialId) throw Error("FORBIDDEN");
        await authorizeInTransaction(db, ctx, "changeset.approve");
        const p: Pair =
          action === "request"
            ? pair
                .omit({ cursor: true })
                .extend({ important: z.literal(true) })
                .parse(raw)
            : pair.parse(raw);
        if (p.usedVersion >= p.correctedVersion)
          throw Error("VALIDATION_FAILED");
        await this.versions.versionDb(db, ctx, p.pageId, p.usedVersion);
        await this.versions.versionDb(db, ctx, p.pageId, p.correctedVersion);
        if (action === "track") return this.list(db, ctx, p, p);
        await assertQuestionWritesNotErased(db, ctx.workspaceId);
        const proof = (
          await db.query(
            "SELECT 1 FROM publications WHERE workspace_id=$1 AND result->'versions' @> $2::jsonb LIMIT 1",
            [
              ctx.workspaceId,
              JSON.stringify({ [p.pageId]: p.correctedVersion }),
            ],
          )
        ).rowCount;
        if (!proof) throw Error("NOT_FOUND");
        return this.send(db, ctx, { ...p, cursor: scanAfter });
      });
    await ctx.authorization?.revalidate();
    let result = await run();
    while (
      action === "request" &&
      "nextCursor" in result &&
      result.nextCursor
    ) {
      scanAfter = result.nextCursor;
      await ctx.authorization?.revalidate();
      result = await run();
    }
    await ctx.authorization?.revalidate();
    return ctx.authorization && (action === "mine" || action === "track")
      ? run()
      : result;
  }
  private async list(
    db: PoolClient,
    ctx: Context,
    q: { cursor?: string | null },
    p?: Pair,
    canOpen = true,
  ) {
    let after = q.cursor ?? null;
    const items: NonNullable<Awaited<ReturnType<typeof projectCorrection>>>[] =
      [];
    while (items.length <= size) {
      const { rows }: { rows: Notice[] } = await db.query<Notice>(
        `SELECT ${receiptColumns} FROM workflow_events WHERE workspace_id=$1 AND kind='outcome-correction.task'
        AND ($2::text IS NULL OR id>$2) AND (($3::text IS NULL AND principal_id=$4) OR
        (resource_id=$3 AND data->>'correctedVersion'=$5 AND data->>'usedVersion'=$6)) ORDER BY id LIMIT 26`,
        [
          ctx.workspaceId,
          after,
          p?.pageId ?? null,
          ctx.principalId,
          p?.correctedVersion ?? null,
          p ? String(p.usedVersion) : null,
        ],
      );
      for (const n of rows) {
        const item = await projectCorrection(
          this.versions,
          db,
          ctx,
          n,
          canOpen,
        );
        if (item) items.push(item);
        if (items.length > size) break;
      }
      if (rows.length <= size) break;
      after = rows[rows.length - 1].id;
    }
    return {
      items: items.slice(0, size),
      nextCursor: items.length > size ? items[size - 1].id : null,
    };
  }
  private async send(db: PoolClient, ctx: Context, p: Pair) {
    const eventId =
      "ic-" + fingerprint([p.pageId, p.usedVersion, p.correctedVersion]);
    const lineage = (
      await db.query(
        `SELECT 1 FROM workflow_events e JOIN versions a ON a.workspace_id=e.workspace_id AND a.page_id=$2 AND a.number=$3
      JOIN versions b ON b.workspace_id=e.workspace_id AND b.page_id=$2 AND b.number=$4 WHERE e.workspace_id=$1 AND e.kind='source.correct'
      AND (a.data->'sourceIds' ? e.resource_id OR a.data->'provenance'->'sourceIds' ? e.resource_id)
      AND (b.data->'sourceIds' ? (e.data->>'replacementId') OR b.data->'provenance'->'sourceIds' ? (e.data->>'replacementId')) LIMIT 1`,
        [ctx.workspaceId, p.pageId, p.usedVersion, p.correctedVersion],
      )
    ).rowCount;
    await db.query(
      "INSERT INTO workflow_events(workspace_id,id,principal_id,kind,resource_id,data) VALUES($1,$2,$3,'outcome-correction.important',$4,$5) ON CONFLICT DO NOTHING",
      [
        ctx.workspaceId,
        eventId,
        ctx.principalId,
        p.pageId,
        {
          usedVersion: p.usedVersion,
          correctedVersion: p.correctedVersion,
          sourceCorrection: !!lineage,
        },
      ],
    );
    const { rows } = await db.query<Outcome>(
      `SELECT ${columns} FROM agent_outcomes WHERE workspace_id=$1 AND data->'used_versions' @> $2::jsonb
      AND ($3::text IS NULL OR id>$3) ORDER BY id LIMIT 26`,
      [
        ctx.workspaceId,
        JSON.stringify([{ page_id: p.pageId, version: p.usedVersion }]),
        p.cursor ?? null,
      ],
    );
    for (const outcome of rows.slice(0, size))
      await createReceipt(this.versions, db, ctx, eventId, p, outcome);
    return { nextCursor: rows.length > size ? rows[size - 1].id : null };
  }
}
