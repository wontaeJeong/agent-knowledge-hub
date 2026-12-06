import type { PoolClient } from "pg";
import type { Context } from "../service";
import { assertFeature } from "../policy/features";

export const maxWebhookReceipts = 10000;
export const webhookReceiptTable = "inbound_webhook_receipts";

export type WebhookExecutionBindings = ReadonlyMap<string, string>;

export const webhookReceiptId = (key: string) =>
  /^webhook:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
    key,
  )?.[1];

export const webhookBindingKey = (space: string, connection: string) =>
  space + ":" + connection;

export async function assertWebhookExecution(
  db: PoolClient,
  ctx: Context,
  receiptId: string,
  bindings: WebhookExecutionBindings | undefined,
  sourceIds: unknown,
) {
  const row = (
    await db.query(
      "SELECT connection_id,configuration_hash,source_id,last_error FROM inbound_webhook_receipts WHERE workspace_id=$1 AND id=$2 AND principal_id=$3 AND credential_id=$4",
      [ctx.workspaceId, receiptId, ctx.principalId, ctx.credentialId],
    )
  ).rows[0];
  if (
    !row ||
    !Array.isArray(sourceIds) ||
    sourceIds.length !== 1 ||
    sourceIds[0] !== row.source_id ||
    row.configuration_hash !==
      bindings?.get(webhookBindingKey(ctx.workspaceId, row.connection_id))
  ) {
    throw Error("WEBHOOK_POLICY_CHANGED");
  }
  if (row.last_error === "WEBHOOK_ERASED") throw Error("WEBHOOK_ERASED");
  await assertFeature(db, ctx, "connectors");
}

/** Receipts store identity/reference hashes only. Erasure preserves deduplication
 * fences. A future content-bearing column must be reviewed before any cleanup. */
export function assertWebhookReceiptColumns(
  columns: readonly {
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }[],
) {
  const actual = columns
    .filter((c) => c.table_name === "inbound_webhook_receipts")
    .map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`)
    .sort();
  if (!actual.length) return;
  const expected = [
    "workspace_id:text:NO",
    "id:uuid:NO",
    "connection_id:text:NO",
    "configuration_hash:text:NO",
    "principal_id:text:NO",
    "credential_id:text:NO",
    "stream_hash:text:NO",
    "event_hash:text:NO",
    "body_hash:text:NO",
    "sequence:integer:NO",
    "source_id:text:NO",
    "source_digest:text:NO",
    "policy_version:integer:NO",
    "policy_hash:text:NO",
    "state:text:NO",
    "attempts:integer:NO",
    "retry_count:integer:NO",
    "fence:integer:NO",
    "next_attempt_at:timestamp with time zone:NO",
    "lease_until:timestamp with time zone:YES",
    "job_id:text:YES",
    "last_error:text:YES",
    "created_at:timestamp with time zone:NO",
    "updated_at:timestamp with time zone:NO",
  ].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error("WEBHOOK_LIFECYCLE_SCHEMA_UNSUPPORTED");
}
