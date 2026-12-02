import type { PoolClient } from "pg";
import type { Context } from "../service";
import type { ImportComparison, ParsedImport } from "../../src/domain/imports";

/** Enrich only the owner's preview. Model and disclosure inputs use the original records. */
export async function compareImport(
  db: PoolClient,
  ctx: Context,
  importId: string,
  namespace: string,
  parsed: ParsedImport,
  offset: number,
): Promise<ParsedImport> {
  const { rows } = await db.query<{ id: string; comparison: ImportComparison }>(
    `
    WITH input AS MATERIALIZED (
      SELECT r->>'id' AS id, keys.* FROM jsonb_array_elements($5::jsonb) r
      CROSS JOIN LATERAL import_comparison_keys($4,r) keys
    ), wanted AS (
      SELECT DISTINCT key FROM input i CROSS JOIN LATERAL
        unnest(ARRAY[i.message_key,i.file_key,i.possible_key,'r:'||i.id]) k(key) WHERE key IS NOT NULL
    ), latest AS MATERIALIZED (
      SELECT DISTINCT ON (k.key) k.key,k.digest FROM import_runs r
      CROSS JOIN LATERAL jsonb_each_text(r.processed_inputs) k(key,digest)
      JOIN wanted w ON w.key=k.key
      WHERE r.workspace_id=$1 AND r.principal_id=$2 AND r.import_id<>$3 AND r.processed_inputs IS NOT NULL
        AND r.result IS NOT NULL AND r.processed_inputs ?| ARRAY(SELECT key FROM wanted)
      ORDER BY k.key,r.processed_at DESC,r.id DESC
    )
    SELECT i.id, CASE
      WHEN exact.digest=i.revision_hash THEN 'processed'
      WHEN stable.digest IS NOT NULL THEN CASE WHEN stable.digest=i.revision_hash THEN 'processed' ELSE 'modified' END
      WHEN (i.message_key IS NULL AND weak.digest IS NOT NULL) OR legacy.digest IS NOT NULL THEN 'suspected'
      ELSE 'new' END AS comparison
    FROM input i LEFT JOIN latest stable ON stable.key=i.message_key
    LEFT JOIN latest exact ON exact.key=i.file_key LEFT JOIN latest weak ON weak.key=i.possible_key
    LEFT JOIN latest legacy ON legacy.key='r:'||i.id`,
    [
      ctx.workspaceId,
      ctx.principalId,
      importId,
      namespace,
      JSON.stringify(parsed.records),
    ],
  );
  const labels = new Map(rows.map((r) => [r.id, r.comparison]));
  const comparisonCounts = { new: 0, modified: 0, processed: 0, suspected: 0 };
  for (const row of rows) comparisonCounts[row.comparison]++;
  return {
    ...parsed,
    comparisonCounts,
    records: parsed.records
      .slice(offset, offset + 50)
      .map((r) => ({ ...r, comparison: labels.get(r.id) })),
  };
}
