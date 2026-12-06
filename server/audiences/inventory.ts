import type { PoolClient } from "pg";
export const audienceTable = "workflow_audience_publications";
export const audienceSessionTable = "workflow_audience_sessions";
const expected = [
  "workspace_id:text:NO",
  "id:text:NO",
  "page_id:text:NO",
  "created_by:text:NO",
  "mode:text:NO",
  "status:text:NO",
  "expires_at:timestamp with time zone:NO",
  "created_at:timestamp with time zone:NO",
  "data:jsonb:NO",
].sort();
/** Frozen product schema, not a metadata-only exemption. New content must be classified. */
export async function assertAudienceSchema(db: PoolClient) {
  for (const [table, shape] of [
    [audienceTable, expected],
    [
      audienceSessionTable,
      [
        "workspace_id:text:NO",
        "id:text:NO",
        "page_id:text:NO",
        "publication_id:text:NO",
        "principal_id:text:NO",
        "kind:text:NO",
        "expires_at:timestamp with time zone:NO",
        "data:jsonb:NO",
      ].sort(),
    ],
  ] as const) {
    const rows = (
      await db.query(
        "SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
        [table],
      )
    ).rows;
    if (
      rows.length &&
      JSON.stringify(
        rows
          .map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`)
          .sort(),
      ) !== JSON.stringify(shape)
    )
      throw Error("RETENTION_GRAPH_UNSUPPORTED");
  }
}
export const audienceProjection = `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('sourceIds',t.data->'binding'->'envelope'->'sourceIds','pageIds',t.data->'binding'->'envelope'->'pageIds'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;

export const audienceSessionProjection = `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('sourceIds',coalesce(t.data->'envelope'->'sourceIds',t.data->'binding'->'envelope'->'sourceIds'),'pageIds',coalesce(t.data->'envelope'->'pageIds',t.data->'binding'->'envelope'->'pageIds')),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
