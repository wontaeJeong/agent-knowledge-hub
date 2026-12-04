import type { PoolClient } from "pg";
import { effectiveAccess, authorizeInTransaction } from "../access";
import { featureState } from "../policy/features";
import type { Context } from "../service";

export type FirstAction = "search" | "search-personal" | "upload";

// The home feeds are bounded and filtered by current visibility. An empty feed
// alone cannot establish absence of the actor's own earlier work in this space.
const activity = [
  ["audit", "principal_id"],
  ["governance_events", "actor_id"],
  ["workflow_preferences", "principal_id"],
  ["workflow_templates", "owner_id"],
  ["question_feedback_work", "assignee_id"],
  ["workflow_activity", "principal_id"],
  ["workflow_personal_library_mutations", "principal_id"],
  ["workflow_drafts", "owner_id"],
  ["workflow_draft_revision_history", "owner_id"],
  ["workflow_access_requests", "principal_id"],
  ["access_batch_authors", "principal_id"],
  ["approvals", "principal_id"],
  ["workflow_comments", "principal_id"],
  ["workflow_subscriptions", "principal_id"],
  ["collaboration_subscriptions", "principal_id"],
  ["personal_saved_views", "owner_id"],
  ["personal_saved_view_mutations", "owner_id"],
  ["question_threads", "principal_id"],
  ["question_feedback", "principal_id"],
  ["agent_outcomes", "principal_id"],
  ["agent_personal_pages", "owner_id"],
  ["imports", "principal_id"],
  ["runtime_answers", "principal_id"],
  ["runtime_jobs", "principal_id"],
  ["durable_jobs", "principal_id"],
  ["board_posts", "author_id"],
  ["board_comments", "author_id"],
  ["board_reads", "principal_id"],
] as const;
const activityQuery =
  "SELECT EXISTS (" +
  [
    ...activity.map(
      ([table, owner]) =>
        "SELECT 1 FROM " +
        table +
        " WHERE workspace_id=$1 AND " +
        owner +
        "=$2",
    ),
    "SELECT 1 FROM workflow_events WHERE workspace_id=$1 AND principal_id=$2 AND kind<>'outcome-correction.task'",
    "SELECT 1 FROM versions WHERE workspace_id=$1 AND (data->>'publishedBy'=$2 OR data->>'proposedBy'=$2)",
  ].join(" UNION ALL ") +
  ") AS active";

export async function firstAction(
  db: PoolClient,
  ctx: Context,
  restrictedDrafts: boolean,
): Promise<FirstAction | undefined> {
  await authorizeInTransaction(db, ctx, "knowledge.read");
  const access = await effectiveAccess(db, ctx);
  if (
    ctx.credentialId ||
    (restrictedDrafts && access.capabilities.includes("draft.write"))
  )
    return;
  const history = await db.query(activityQuery, [
    ctx.workspaceId,
    ctx.principalId,
  ]);
  if (history.rows[0].active) return;
  if (
    access.capabilities.includes("source.create") &&
    (await featureState(db, ctx)).some(
      (policy) => policy.feature === "imports" && policy.enabled,
    )
  )
    return "upload";
  return access.space?.namespaceKind === "personal"
    ? "search-personal"
    : "search";
}
