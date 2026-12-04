import type { PoolClient } from "pg";
import type { Context } from "./service";
import {
  visiblePageIds,
  inheritedProvenance,
  type PageLineage,
} from "./provenance";

/** Read all history's dependency IDs without materializing any version body,
 * source content or review proposal. A detail read follows only its own graph. */
export async function pageVisibility(
  db: PoolClient,
  ctx: Context,
  roots: string[],
) {
  const pages = new Map<string, PageLineage>();
  const seen = new Set<string>();
  let pending = [...new Set(roots)];
  while (pending.length) {
    const query = await db.query<{
      id: string;
      links: string[];
      versions: PageLineage["versions"];
    }>(
      `SELECT p.id,p.data->'links' AS links,
         ARRAY(SELECT jsonb_build_object('sourceIds',v.data->'sourceIds','provenance',v.data->'provenance')
               FROM versions v WHERE v.workspace_id=p.workspace_id AND v.page_id=p.id) AS versions
       FROM pages p WHERE p.workspace_id=$1 AND p.id=ANY($2::text[])`,
      [ctx.workspaceId, pending],
    );
    for (const p of query.rows) pages.set(p.id, p);
    for (const id of pending) seen.add(id);
    pending = [
      ...new Set(
        query.rows.flatMap((p) => [
          ...(p.links ?? []),
          ...inheritedProvenance(p).pageIds,
        ]),
      ),
    ].filter((id) => !seen.has(id));
  }
  const visible = await visiblePageIds(db, ctx, { pages: [...pages.values()] });
  for (const id of pages.keys()) if (!visible.has(id)) pages.delete(id);
  return pages;
}
