import type { PoolClient } from "pg";
import type { Page } from "../../src/domain/types";
import { assertLinkReadNotErased } from "../convenience/links";

export function hiddenReplacement(error: unknown) {
  return error instanceof Error && ["FORBIDDEN", "NOT_FOUND"].includes(error.message);
}

export async function readableReplacement(
  db: PoolClient, workspaceId: string, oldPageId: string, targetId: unknown,
  readPage: (id: string) => Promise<Page>,
) {
  if (typeof targetId !== "string" || !targetId || targetId === oldPageId) return null;
  let target: Page;
  try {
    target = await readPage(targetId);
    await assertLinkReadNotErased(db, workspaceId, target);
  } catch (error) {
    if (hiddenReplacement(error)) return null;
    throw error;
  }
  // Settings reasons change independently. Recover the actual decision that assigned this target.
  const event = await db.query(
    `SELECT reason FROM version_metadata_events WHERE workspace_id=$1 AND page_id=$2
     AND after_snapshot->'workflowData'->>'replacementId'=$3
     AND (before_snapshot->'workflowData'->>'replacementId') IS DISTINCT FROM $3
     ORDER BY id DESC LIMIT 1`,
    [workspaceId, oldPageId, targetId],
  );
  return { id: target.id, title: target.title, reason: (event.rows[0]?.reason ?? null) as string | null };
}

export function withoutReplacement(data: Record<string, unknown>) {
  const { replacementId, reason, ...visible } = data;
  return visible;
}
