import { parseConnections, type Connection } from "./webhook-config";
export { webhookConfigurationFromEnvironment } from "./webhook-config";
import {
  maxWebhookReceipts,
  webhookBindingKey,
  type WebhookExecutionBindings,
} from "./webhook-lifecycle";
import { assertFeature } from "../policy/features";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Context } from "../service";
import type { RuntimeJobsBridge } from "../jobs/runtime";
import { transaction } from "../database";
import { authorizeInTransaction } from "../access/index";
import { fingerprint } from "../provenance";
import { assertProductWritesNotErased } from "../operations/product-erasure";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const event = z
  .object({
    type: z.literal("source.ingest.request"),
    eventId: id,
    stream: id,
    sequence: z.number().int().min(1).max(1000000000),
    sourceId: id,
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Row = {
  id: string;
  workspace_id: string;
  connection_id: string;
  configuration_hash: string;
  principal_id: string;
  credential_id: string;
  stream_hash: string;
  event_hash: string;
  body_hash: string;
  sequence: number;
  source_id: string;
  source_digest: string;
  policy_version: number;
  policy_hash: string;
  state: string;
  attempts: number;
  retry_count: number;
  fence: number;
  job_id: string | null;
  last_error: string | null;
};
const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const configurationHash = (c: Connection) =>
  fingerprint({ ...c, secret: sha(c.secret) });
export function webhookExecutionBindings(
  configuration: readonly Connection[],
): WebhookExecutionBindings {
  return new Map(
    configuration.map((c) => [
      webhookBindingKey(c.workspaceId, c.id),
      configurationHash(c),
    ]),
  );
}
const transient = new Set([
  "DEPENDENCY_UNAVAILABLE",
  "IDENTITY_UNAVAILABLE",
  "DIRECTORY_STATUS_UNKNOWN",
  "WEBHOOK_SUBMISSION_FAILED",
  "USAGE_UNAVAILABLE",
]);
const publicFailures = new Set([
  "WEBHOOK_NOT_CONFIGURED",
  "WEBHOOK_CONFLICT",
  "WEBHOOK_SEQUENCE",
  "WEBHOOK_SOURCE_CHANGED",
  "WEBHOOK_POLICY_CHANGED",
  "WEBHOOK_ERASED",
  "WEBHOOK_FENCED",
  "WEBHOOK_SUBMISSION_FAILED",
  "WEBHOOK_JOB_FAILED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CREDENTIAL_REVOKED",
  "UNAUTHENTICATED",
  "DIRECTORY_STATUS_UNKNOWN",
  "IDENTITY_UNAVAILABLE",
  "DEPENDENCY_UNAVAILABLE",
  "USAGE_UNAVAILABLE",
  "SCOPED_SERVICE_IDENTITY_REQUIRED",
  "MODEL_NOT_CONFIGURED",
  "MODEL_CONFIGURATION",
  "MODEL_POLICY_CHANGED",
  "MODEL_TRANSMISSION_DENIED",
  "MODEL_UNAVAILABLE",
  "MODEL_FAILED",
  "MODEL_USAGE_UNKNOWN",
  "FEATURE_DISABLED",
  "POLICY_CONFIGURATION",
  "POLICY_CHANGED",
  "STALE_VERSION",
  "SOURCE_SCOPE_CONFLICT",
  "EXECUTION_SCOPE_CONFLICT",
  "VALIDATION_FAILED",
  "DB_UNAVAILABLE",
  "BUDGET_EXCEEDED",
  "TIMEOUT",
  "CANCELLED",
  "DOCUMENT_PROTECTED",
]);
const publicFailure = (code: unknown, fallback: string) =>
  typeof code === "string" && publicFailures.has(code) ? code : fallback;
const dto = (r: Row) => ({
  id: r.id,
  connectionId: r.connection_id,
  sourceId: r.source_id,
  streamHash: r.stream_hash,
  sequence: r.sequence,
  state: r.state,
  attempts: r.attempts,
  retryCount: r.retry_count,
  jobId: r.job_id,
  errorCode: r.last_error,
});
/** Trusted configured identities only. The HMAC caller cannot choose a workspace,
 * actor, credential, policy, ACL, source content, mode or downstream operation. */
export class InboundWebhooks {
  readonly connections: Connection[];
  constructor(
    readonly pool: Pool,
    readonly jobs: RuntimeJobsBridge,
    configuration: unknown,
  ) {
    try {
      this.connections = parseConnections(configuration);
    } catch {
      throw Error("WEBHOOK_CONFIGURATION");
    }
  }
  private binding(id: string) {
    const c = this.connections.find((c) => c.id === id);
    if (!c) throw Error("WEBHOOK_NOT_CONFIGURED");
    return c;
  }
  private context(c: Connection): Context {
    return {
      workspaceId: c.workspaceId,
      principalId: c.principalId,
      credentialId: c.credentialId,
    };
  }
  private async check(
    db: PoolClient,
    c: Connection,
    sourceId: string,
    digest: string,
    receipt?: Row,
  ) {
    const ctx = this.context(c);
    await this.jobs.jobs.hooks.resolveIdentity(db, {
      ...ctx,
      credentialId: c.credentialId,
    });
    if (
      !(
        await db.query(
          "SELECT 1 FROM access_principals WHERE id=$1 AND kind='service' AND active",
          [c.principalId],
        )
      ).rowCount
    )
      throw Error("SCOPED_SERVICE_IDENTITY_REQUIRED");
    await authorizeInTransaction(db, ctx, "changeset.propose");
    await assertFeature(db, ctx, "ingest", undefined, "changeset.propose");
    await assertFeature(db, ctx, "connectors");
    await authorizeInTransaction(db, ctx, "knowledge.read", {
      kind: "source",
      id: sourceId,
    });
    const source = (
      await db.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [c.workspaceId, sourceId],
      )
    ).rows[0];
    if (!source) throw Error("NOT_FOUND");
    await assertProductWritesNotErased(
      db,
      c.workspaceId,
      source.data.targetPageId,
    );
    if (
      (
        await db.query(
          "SELECT 1 FROM operations_tombstones WHERE workspace_id=$1 AND resource_kind='source' AND resource_id=$2 AND delete_content",
          [c.workspaceId, sourceId],
        )
      ).rowCount
    )
      throw Error("WEBHOOK_ERASED");
    if (fingerprint(source.data) !== digest)
      throw Error("WEBHOOK_SOURCE_CHANGED");
    const policy = (
      await db.query(
        "SELECT policy_version FROM access_spaces WHERE workspace_id=$1 AND active",
        [c.workspaceId],
      )
    ).rows[0];
    if (!policy) throw Error("FORBIDDEN");
    const policyHash = await this.jobs.jobs.hooks.policyFingerprint(db, ctx);
    if (
      receipt &&
      (receipt.configuration_hash !== configurationHash(c) ||
        receipt.policy_version !== policy.policy_version ||
        receipt.policy_hash !== policyHash)
    )
      throw Error("WEBHOOK_POLICY_CHANGED");
    return { version: policy.policy_version as number, hash: policyHash };
  }
  async receive(
    connectionId: string,
    bytes: Buffer,
    timestamp: string,
    signature: string,
  ) {
    const c = this.binding(connectionId);
    if (bytes.length > 8192) throw Error("INPUT_TOO_LARGE");
    if (
      !/^[0-9]{1,12}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
    )
      throw Error("WEBHOOK_TIMESTAMP");
    if (!/^v1=[a-f0-9]{64}$/.test(signature)) throw Error("WEBHOOK_SIGNATURE");
    const expected = createHmac("sha256", c.secret)
      .update(timestamp + ".")
      .update(bytes)
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex")))
      throw Error("WEBHOOK_SIGNATURE");
    let input: z.infer<typeof event>;
    try {
      input = event.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
    } catch {
      throw Error("VALIDATION_FAILED");
    }
    if (!c.streams.includes(input.stream)) throw Error("WEBHOOK_STREAM");
    await this.jobs.revalidateCredential(this.context(c)); // directory network BEFORE transaction
    return transaction(this.pool, c.workspaceId, async (db) => {
      const previous = (
        await db.query(
          "SELECT * FROM inbound_webhook_receipts WHERE workspace_id=$1 AND connection_id=$2 AND event_hash=$3",
          [c.workspaceId, c.id, sha(input.eventId)],
        )
      ).rows[0] as Row | undefined;
      const policy = await this.check(
        db,
        c,
        previous?.source_id ?? input.sourceId,
        previous?.source_digest ?? input.sourceDigest,
        previous,
      );
      if (previous && previous.body_hash !== sha(bytes))
        throw Error("WEBHOOK_CONFLICT");
      if (previous)
        return { id: previous.id, state: previous.state, duplicate: true };
      const max = (
        await db.query(
          "SELECT coalesce(max(sequence),0) AS n FROM inbound_webhook_receipts WHERE workspace_id=$1 AND connection_id=$2 AND stream_hash=$3",
          [c.workspaceId, c.id, sha(input.stream)],
        )
      ).rows[0];
      if (input.sequence !== Number(max.n) + 1) throw Error("WEBHOOK_SEQUENCE");
      const count = (
        await db.query(
          "SELECT count(*)::integer AS n FROM inbound_webhook_receipts WHERE workspace_id=$1",
          [c.workspaceId],
        )
      ).rows[0];
      if (count.n >= maxWebhookReceipts) throw Error("WEBHOOK_CAPACITY");
      const receiptId = randomUUID();
      await db.query(
        "INSERT INTO inbound_webhook_receipts(workspace_id,id,connection_id,configuration_hash,principal_id,credential_id,stream_hash,event_hash,body_hash,sequence,source_id,source_digest,policy_version,policy_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
        [
          c.workspaceId,
          receiptId,
          c.id,
          configurationHash(c),
          c.principalId,
          c.credentialId,
          sha(input.stream),
          sha(input.eventId),
          sha(bytes),
          input.sequence,
          input.sourceId,
          input.sourceDigest,
          policy.version,
          policy.hash,
        ],
      );
      return { id: receiptId, state: "pending", duplicate: false };
    });
  }
  /** One bounded cycle; lease/fence handles process loss. Network is outside locks.
   * A stream advances only when its predecessor's canonical job succeeded. */
  async tick() {
    for (const c of this.connections) {
      const candidates = (
        await this.pool.query(
          "SELECT r.id FROM inbound_webhook_receipts r WHERE workspace_id=$1 AND connection_id=$2 AND NOT EXISTS(SELECT 1 FROM inbound_webhook_receipts prior WHERE prior.workspace_id=r.workspace_id AND prior.connection_id=r.connection_id AND prior.stream_hash=r.stream_hash AND prior.sequence<r.sequence AND prior.state<>'completed') AND (state='submitted' OR state='pending' AND next_attempt_at<=now() OR state='delivering' AND lease_until<=now()) ORDER BY sequence,created_at LIMIT 20",
          [c.workspaceId, c.id],
        )
      ).rows;
      for (const candidate of candidates) {
        let claimed: Row | undefined;
        try {
          await this.jobs.revalidateCredential(this.context(c));
          claimed = await transaction(this.pool, c.workspaceId, async (db) => {
            const r = (
              await db.query(
                "SELECT * FROM inbound_webhook_receipts WHERE id=$1 AND workspace_id=$2 FOR UPDATE",
                [candidate.id, c.workspaceId],
              )
            ).rows[0] as Row | undefined;
            if (!r || !["pending", "delivering", "submitted"].includes(r.state))
              return;
            await this.check(db, c, r.source_id, r.source_digest, r);
            if (r.state === "submitted") {
              const j = (
                await db.query(
                  "SELECT status,error_code FROM durable_jobs WHERE id=$1 AND workspace_id=$2",
                  [r.job_id, c.workspaceId],
                )
              ).rows[0];
              if (!j || ["dead", "cancelled"].includes(j.status))
                await db.query(
                  "UPDATE inbound_webhook_receipts SET state='dead',last_error=$2,updated_at=now() WHERE id=$1",
                  [r.id, publicFailure(j?.error_code, "WEBHOOK_JOB_FAILED")],
                );
              else if (j.status === "succeeded")
                await db.query(
                  "UPDATE inbound_webhook_receipts SET state='completed',updated_at=now() WHERE id=$1",
                  [r.id],
                );
              return;
            }
            if (
              (
                await db.query(
                  "SELECT 1 FROM inbound_webhook_receipts WHERE workspace_id=$1 AND connection_id=$2 AND stream_hash=$3 AND sequence<$4 AND state<>'completed' LIMIT 1",
                  [c.workspaceId, c.id, r.stream_hash, r.sequence],
                )
              ).rowCount
            )
              return;
            const next = await db.query(
              "UPDATE inbound_webhook_receipts SET state='delivering',attempts=attempts+1,fence=fence+1,lease_until=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND (state='pending' AND next_attempt_at<=now() OR state='delivering' AND lease_until<=now()) RETURNING *",
              [r.id],
            );
            return next.rows[0] as Row | undefined;
          });
          if (!claimed) continue;
          const pinned = claimed;
          const job = await this.jobs.submitInteractive(
            this.context(c),
            "ingest",
            { sourceIds: [pinned.source_id], mode: c.mode },
            `webhook:${pinned.id}`,
            async (db) => {
              // Same enqueue transaction as canonical envelope capture. Close the gap
              // between outbox preflight and actual queue admission under workspace lock.
              await db.query(
                "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",
                [c.workspaceId],
              );
              const r = (
                await db.query(
                  "SELECT * FROM inbound_webhook_receipts WHERE id=$1 FOR UPDATE",
                  [pinned.id],
                )
              ).rows[0] as Row | undefined;
              if (!r || r.state !== "delivering" || r.fence !== pinned.fence)
                throw Error("WEBHOOK_FENCED");
              await this.check(db, c, r.source_id, r.source_digest, r);
            },
          );
          await transaction(this.pool, c.workspaceId, async (db) => {
            await db.query(
              "UPDATE inbound_webhook_receipts SET state='submitted',job_id=$3,lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1 AND fence=$2 AND state='delivering'",
              [pinned.id, pinned.fence, job.id],
            );
          });
        } catch (error) {
          // Provider messages are never retained. Only known public error categories.
          const message = error instanceof Error ? error.message : "";
          const code = publicFailure(message, "WEBHOOK_SUBMISSION_FAILED");
          await transaction(this.pool, c.workspaceId, async (db) => {
            await db.query(
              "UPDATE inbound_webhook_receipts SET attempts=attempts+$5,state=CASE WHEN $3 AND attempts+$5<3 THEN 'pending' ELSE 'dead' END,next_attempt_at=now()+(power(2,least(attempts+$5,3))*interval '5 seconds'),last_error=$2,lease_until=NULL,updated_at=now() WHERE id=$1 AND state IN ('pending','submitted','delivering') AND (($4::integer IS NOT NULL AND fence=$4) OR ($4::integer IS NULL AND (state<>'delivering' OR lease_until<=now())))",
              [
                candidate.id,
                code,
                transient.has(code),
                claimed?.fence ?? null,
                claimed ? 0 : 1,
              ],
            );
          });
        }
      }
    }
  }
  async list(ctx: Context, offset = 0) {
    if (!Number.isInteger(offset) || offset < 0 || offset > 10000)
      throw Error("VALIDATION_FAILED");
    await ctx.authorization?.revalidate();
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      if (ctx.credentialId || ctx.agent) throw Error("FORBIDDEN");
      await authorizeInTransaction(db, ctx, "space.admin");
      const items: ReturnType<typeof dto>[] = [];
      const readable = new Map<string, boolean>();
      let visible = 0;
      const scanSize = 100;
      for (let start = 0; items.length <= 25; start += scanSize) {
        const { rows } = await db.query<Row>(
          "SELECT * FROM inbound_webhook_receipts WHERE workspace_id=$1 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3",
          [ctx.workspaceId, scanSize, start],
        );
        for (const row of rows) {
          if (!readable.has(row.source_id)) {
            try {
              await authorizeInTransaction(db, ctx, "knowledge.read", {
                kind: "source",
                id: row.source_id,
              });
              readable.set(row.source_id, true);
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !["NOT_FOUND", "FORBIDDEN"].includes(error.message)
              )
                throw error;
              readable.set(row.source_id, false);
            }
          }
          if (!readable.get(row.source_id) || visible++ < offset) continue;
          items.push(dto(row));
          if (items.length > 25) break;
        }
        if (rows.length < scanSize) break;
      }
      return {
        items: items.slice(0, 25),
        nextOffset: items.length > 25 ? offset + 25 : null,
      };
    });
  }
  async retry(ctx: Context, receiptId: string) {
    z.uuid().parse(receiptId);
    await ctx.authorization?.revalidate();
    // Authorize the human before resolving any bound service or directory data.
    const row = await transaction(this.pool, ctx.workspaceId, async (db) => {
      if (ctx.credentialId || ctx.agent) throw Error("FORBIDDEN");
      await authorizeInTransaction(db, ctx, "space.admin");
      const r = (
        await db.query(
          "SELECT * FROM inbound_webhook_receipts WHERE id=$1 AND workspace_id=$2",
          [receiptId, ctx.workspaceId],
        )
      ).rows[0] as Row | undefined;
      if (!r) throw Error("NOT_FOUND");
      await authorizeInTransaction(db, ctx, "knowledge.read", {
        kind: "source",
        id: r.source_id,
      });
      return r;
    });
    const c = this.binding(row.connection_id);
    if (
      c.workspaceId !== row.workspace_id ||
      configurationHash(c) !== row.configuration_hash
    )
      throw Error("WEBHOOK_POLICY_CHANGED");
    await this.jobs.revalidateCredential(this.context(c));
    if (row.job_id) {
      await this.jobs.jobs.retry(ctx, row.job_id, async (db) => {
        await authorizeInTransaction(db, ctx, "space.admin");
        await authorizeInTransaction(db, ctx, "knowledge.read", {
          kind: "source",
          id: row.source_id,
        });
        const current = (
          await db.query(
            "SELECT * FROM inbound_webhook_receipts WHERE id=$1 AND workspace_id=$2 FOR UPDATE",
            [receiptId, ctx.workspaceId],
          )
        ).rows[0] as Row | undefined;
        if (
          !current ||
          current.state !== "dead" ||
          current.retry_count >= 3 ||
          current.job_id !== row.job_id ||
          current.last_error === "WEBHOOK_ERASED"
        )
          throw Error("WEBHOOK_NOT_RETRYABLE");
        await this.check(
          db,
          c,
          current.source_id,
          current.source_digest,
          current,
        );
        await db.query(
          "UPDATE inbound_webhook_receipts SET state='submitted',retry_count=retry_count+1,last_error=NULL,updated_at=now() WHERE id=$1",
          [receiptId],
        );
        await db.query(
          "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,$2,'webhook.retry',$3)",
          [ctx.workspaceId, ctx.principalId, receiptId],
        );
      });
      return { id: receiptId, state: "submitted", jobId: row.job_id };
    }
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      await authorizeInTransaction(db, ctx, "space.admin");
      await authorizeInTransaction(db, ctx, "knowledge.read", {
        kind: "source",
        id: row.source_id,
      });
      const current = (
        await db.query(
          "SELECT * FROM inbound_webhook_receipts WHERE id=$1 AND workspace_id=$2 FOR UPDATE",
          [receiptId, ctx.workspaceId],
        )
      ).rows[0] as Row;
      if (
        current.state !== "dead" ||
        current.retry_count >= 3 ||
        current.last_error === "WEBHOOK_ERASED"
      )
        throw Error("WEBHOOK_NOT_RETRYABLE");
      await this.check(
        db,
        c,
        current.source_id,
        current.source_digest,
        current,
      );
      const result = await db.query(
        "UPDATE inbound_webhook_receipts SET state='pending',attempts=0,retry_count=retry_count+1,next_attempt_at=now(),last_error=NULL,updated_at=now() WHERE id=$1 RETURNING *",
        [receiptId],
      );
      await db.query(
        "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,$2,'webhook.retry',$3)",
        [ctx.workspaceId, ctx.principalId, receiptId],
      );
      return dto(result.rows[0]);
    });
  }
}
export const webhookErrorStatuses = {
  WEBHOOK_NOT_CONFIGURED: 503,
  WEBHOOK_SIGNATURE: 401,
  WEBHOOK_TIMESTAMP: 401,
  WEBHOOK_STREAM: 403,
  WEBHOOK_CONFLICT: 409,
  WEBHOOK_SEQUENCE: 409,
  WEBHOOK_SOURCE_CHANGED: 409,
  WEBHOOK_POLICY_CHANGED: 409,
  WEBHOOK_CAPACITY: 429,
  WEBHOOK_NOT_RETRYABLE: 409,
  WEBHOOK_RETRY_REQUIRED: 409,
  WEBHOOK_ERASED: 409,
  WEBHOOK_FENCED: 409,
  WEBHOOK_LIFECYCLE_SCHEMA_UNSUPPORTED: 409,
};
