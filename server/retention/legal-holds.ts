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
