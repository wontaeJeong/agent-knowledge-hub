import type { PoolClient } from "pg";
import { z } from "zod";

/** Current class authority also protects pre-fix/older states whose operational
 * mirror is missing or inactive. Project it without mutating a preview. Signed
 * recovery captures this same current authority, including absent old mirrors. */
export const currentLegalHoldAuthority = `
  SELECT h.workspace_id,h.id,h.resource_kind,h.resource_id,h.active,h.placed_by
  FROM operations_legal_holds h
  WHERE NOT EXISTS (
    SELECT 1 FROM content_retention_holds c
    WHERE c.workspace_id=h.workspace_id AND h.id='retention-class-'||c.content_class
  )
  UNION ALL
  SELECT c.workspace_id,'retention-class-'||c.content_class AS id,
    'workspace'::text AS resource_kind,c.workspace_id AS resource_id,
    true AS active,c.placed_by
  FROM content_retention_holds c`;

// These IDs are owned by the class-specific API, including after a restore whose
// older class table did not contain the current signed operational mirror.
export const classHoldMirrorIds = [
  "retention-class-drafts",
  "retention-class-publishedVersions",
  "retention-class-sourceVersions",
  "retention-class-runtimeResults",
] as const;

// Source and restored copies share the workspace's audit sequence (including
// rotated segments). A new class placement or release appends under the same
// mutation gate as ledger capture. Timestamps do not establish that order.
const holdAuditSequence = `GREATEST(
  COALESCE((SELECT a.sequence FROM operations_audit_chain a
    WHERE a.workspace_id=h.workspace_id ORDER BY a.sequence DESC LIMIT 1),0),
  COALESCE((SELECT a.last_sequence FROM operations_audit_archives a
    WHERE a.workspace_id=h.workspace_id ORDER BY a.last_sequence DESC LIMIT 1),0)
)`;

export const signedLegalHoldAuthority = `
  SELECT h.*, CASE WHEN h.id=ANY($1::text[]) AND h.resource_kind='workspace'
    AND h.resource_id=h.workspace_id THEN
    CASE WHEN h.active THEN ${holdAuditSequence} ELSE m.class_release_sequence END::text
    END AS class_observed_sequence
  FROM (${currentLegalHoldAuthority}) h
  LEFT JOIN operations_legal_holds m USING(workspace_id,id)`;

export interface RecoveryHold {
  workspace_id: string;
  id: string;
  resource_kind: string;
  resource_id: string;
  active: boolean;
  placed_by: string;
  class_observed_sequence?: string | null;
}

export function hasMismatchedClassHoldTarget(hold: RecoveryHold) {
  return classHoldMirrorIds.some(id => id === hold.id) &&
    (hold.resource_kind !== "workspace" || hold.resource_id !== hold.workspace_id);
}

/** Ordinary placements have immutable IDs. The Owner API replaces a hold with
 * a new ID and retains the prior row as inactive. A signed snapshot that
 * extends that history must contain every archived ID, with the same subject
 * and placer. Its explicit inactive decision is later than placement even
 * when both captures have the same timestamp. Class IDs are reusable and
 * follow the separate audit-sequence protocol below. */
export async function assertRecoveryHoldContinuity(
  db: PoolClient, signed: RecoveryHold[], sourceBound: boolean,
) {
  // Current signed holds can postdate the dump. Check the complete inventory
  // before comparing archived placements or interpreting class releases.
  for (const hold of signed) {
    if (typeof hold.active !== "boolean") throw Error("CURRENT_LEGAL_HOLDS_REQUIRED");
    if (hold.active && hasMismatchedClassHoldTarget(hold))
      throw Error("RECOVERY_CLASS_HOLD_SCOPE_CONFLICT");
  }
  const conflicts = await db.query(`
    SELECT 1 FROM operations_legal_holds archived
    LEFT JOIN jsonb_to_recordset($1::jsonb) AS current_hold(
      workspace_id text, id text, resource_kind text, resource_id text, placed_by text, active boolean
    ) USING (workspace_id, id)
    WHERE NOT (archived.id=ANY($2::text[]) AND archived.resource_kind='workspace'
               AND archived.resource_id=archived.workspace_id)
      AND (archived.id=ANY($2::text[]) OR current_hold.id IS NULL OR
        (current_hold.resource_kind, current_hold.resource_id, current_hold.placed_by)
          IS DISTINCT FROM (archived.resource_kind, archived.resource_id, archived.placed_by)
        OR current_hold.active IS NULL
        OR (NOT archived.active AND current_hold.active)
        OR (archived.active AND NOT current_hold.active AND NOT $3::boolean))
    LIMIT 1`, [JSON.stringify(signed), classHoldMirrorIds, sourceBound]);
  if (conflicts.rowCount) throw Error("RECOVERY_ORDINARY_HOLD_CONFLICT");
}

export async function initializeRecoveryClassObservations(db: PoolClient) {
  // Discard observations belonging to an earlier restore captured in this dump.
  await db.query("DELETE FROM operations_recovery_class_observations");
  await db.query(`
    INSERT INTO operations_recovery_class_observations(workspace_id,mirror_id,source_sequence)
    SELECT h.workspace_id, m.id, ${holdAuditSequence}
    FROM (SELECT id AS workspace_id FROM workspaces) h CROSS JOIN unnest($1::text[]) m(id)`,
    [classHoldMirrorIds]);
}

// Preserve a historical mirror-only obligation before replacing operational
// rows. A missing or ambiguous release record cannot weaken that obligation.
export async function retainArchivedClassMirrors(db: PoolClient) {
  await db.query(`
    INSERT INTO content_retention_holds(workspace_id,content_class,reason,placed_by)
    SELECT workspace_id,substr(id,length('retention-class-')+1),
      'Archived class hold',placed_by
    FROM operations_legal_holds WHERE active AND id=ANY($1::text[])
      AND resource_kind='workspace' AND resource_id=workspace_id
    ON CONFLICT(workspace_id,content_class) DO NOTHING`, [classHoldMirrorIds]);
}

export async function reconcileRecoveryClassHold(db: PoolClient, h: RecoveryHold, sourceBound: boolean) {
  if (!classHoldMirrorIds.some(id => id === h.id) || h.resource_kind !== "workspace" ||
      h.resource_id !== h.workspace_id || !h.placed_by?.trim()) return;
  const contentClass = h.id.slice("retention-class-".length);
  const value = h.class_observed_sequence;
  const sequence = typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value)
    && BigInt(value) <= 9223372036854775807n ? value : null;
  if (h.active === true) {
    await db.query(`
      INSERT INTO content_retention_holds(workspace_id,content_class,reason,placed_by)
      VALUES($1,$2,'Signed class hold',$3)
      ON CONFLICT(workspace_id,content_class) DO NOTHING`, [h.workspace_id, contentClass, h.placed_by]);
    if (sourceBound && sequence !== null)
      await db.query(`
        UPDATE operations_recovery_class_observations SET source_sequence=GREATEST(source_sequence,$3::bigint)
        WHERE workspace_id=$1 AND mirror_id=$2`, [h.workspace_id,h.id,sequence]);
  } else if (h.active === false && sourceBound && sequence !== null) {
    // Require an explicit, causally later observation on the same source
    // for both the archive and any active hold observed on a previous replay.
    await db.query(`
      DELETE FROM content_retention_holds c USING operations_recovery_class_observations o
      WHERE c.workspace_id=$1 AND c.content_class=$2 AND o.workspace_id=c.workspace_id
        AND o.mirror_id=$3 AND $4::bigint > o.source_sequence`,
      [h.workspace_id, contentClass, h.id, sequence]);
  }
}

const resources = z
  .array(
    z
      .object({
        kind: z.enum(["page", "source"]),
        id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
      })
      .strict(),
  )
  .min(1)
  .max(1000);

/** Bind the original parent separately from its unordered ancestor set. JSONB
 * object ordering and repeated graph edges do not change resource identity. */
export function attachmentLineageKey(value: unknown) {
  const origin = resources.safeParse(value);
  if (!origin.success) return undefined;
  const edges = origin.data.map(
    (resource) => `${resource.kind}:${resource.id}`,
  );
  return JSON.stringify([edges[0], [...new Set(edges)].sort()]);
}

/** The last live blob row can disappear before host purge. Consider every
 * retired attachment sharing those bytes, even if a different workspace or
 * legal-erasure pathway initiated this purge. Missing legacy provenance blocks. */
export async function retiredAttachmentRetainsHash(
  db: PoolClient,
  hash: string,
  includeCompleted = false,
) {
  const origins = await db.query(
    "SELECT workspace_id,purge_lineage,purge_size FROM operations_erased_artifacts WHERE artifact_kind='attachment-version' AND ($2::boolean OR NOT purge_completed) AND hashes ? $1",
    [hash,includeCompleted],
  );
  for (const origin of origins.rows) {
    const parsed = resources.safeParse(origin.purge_lineage);
    if (!parsed.success || origin.purge_size == null) return true;
    const held = await db.query(
      `
      SELECT 1 FROM (${currentLegalHoldAuthority}) h
      WHERE h.workspace_id=$1 AND h.active
        AND (h.resource_kind='workspace' OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS r(kind text,id text)
          WHERE r.kind=h.resource_kind AND r.id=h.resource_id
        )) LIMIT 1`,
      [origin.workspace_id, JSON.stringify(parsed.data)],
    );
    if (held.rowCount) return true;
  }
  return false;
}
