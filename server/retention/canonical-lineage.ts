import { z } from "zod";
import type { ProductRow } from "../operations/erasure";

export const resourceId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export type Resource = { kind: "page" | "source"; id: string };
/** Index immutable version links and current published edges. Page metadata links
 * are added separately. Source.targetPageId is a placement hint only. */
function publishedLinkTargets(rows: ProductRow[]) {
  const targets = new Map<string, Set<string>>();
  const invalid = new Set<string>();
  const latest = new Map<string, number>();
  const references = z.array(z.object({ targetPageId: resourceId })).nullish();
  function add(pageId: string, target: string) {
    if (!targets.has(pageId)) targets.set(pageId, new Set());
    targets.get(pageId)!.add(target);
  }
  for (const row of rows) {
    if (row.table !== "versions") continue;
    const pageId = String(row.data.page_id);
    latest.set(
      pageId,
      Math.max(latest.get(pageId) ?? 0, Number(row.data.number)),
    );
    const parsed = references.safeParse(
      (row.data.data as { linkReferences?: unknown }).linkReferences,
    );
    if (!parsed.success) invalid.add(pageId);
    else
      for (const reference of parsed.data ?? [])
        add(pageId, reference.targetPageId);
  }
  for (const row of rows) {
    if (row.table !== "published_page_links") continue;
    const pageId = String(row.data.page_id);
    if (latest.get(pageId) !== Number(row.data.version)) continue;
    const target = resourceId.safeParse(row.data.target_page_id);
    if (target.success) add(pageId, target.data);
    else invalid.add(pageId);
  }
  return { targets, invalid };
}
/** Classify canonical private records using metadata and current authorization only.
 * Every historical dependency and containing page participates, not just the
 * latest version or the selected artifact's lineage. Bodies stay in PostgreSQL. */
export function canonicalGraph(rows: ProductRow[]) {
  const published = publishedLinkTargets(rows);
  const ids = z.array(resourceId).nullish();
  const versionMetadata = z.object({
    sourceIds: ids,
    pageIds: ids,
    provenance: z.object({ sourceIds: ids, pageIds: ids }).nullish(),
    dependencyVersions: z
      .record(resourceId, z.number().int().positive())
      .nullish(),
  });
  type Node = { resource: Resource; dependencies: string[]; valid: boolean };
  const nodes = new Map<string, Node>();
  for (const row of rows) {
    if (row.table !== "sources" && row.table !== "pages") continue;
    const parsedId = resourceId.safeParse(row.data.id);
    if (!parsedId.success) continue;
    const resource: Resource = {
      kind: row.table === "sources" ? "source" : "page",
      id: parsedId.data,
    };
    const node: Node = { resource, dependencies: [], valid: true };
    nodes.set(`${resource.kind}:${resource.id}`, node);
    if (resource.kind === "source") {
      const source = z
        .object({
          manualProvenance: z
            .object({
              sourceIds: z.array(resourceId),
              pageIds: z.array(resourceId),
            })
            .nullish(),
        })
        .safeParse(row.data.data);
      node.valid = source.success;
      if (source.success && source.data.manualProvenance) {
        node.dependencies.push(
          ...source.data.manualProvenance.sourceIds.map((s) => `source:${s}`),
          ...source.data.manualProvenance.pageIds.map((p) => `page:${p}`),
        );
      }
      continue;
    }
    const page = z.object({ links: ids }).safeParse(row.data.data);
    node.valid = page.success && !published.invalid.has(resource.id);
    for (const target of published.targets.get(resource.id) ?? [])
      node.dependencies.push(`page:${target}`);
    if (page.success)
      node.dependencies.push(
        ...(page.data.links ?? []).map((p) => `page:${p}`),
      );
    const versions = rows.filter(
      (r) => r.table === "versions" && r.data.page_id === resource.id,
    );
    if (!versions.length) node.valid = false;
    for (const version of versions) {
      const parsed = versionMetadata.safeParse(version.data.data);
      if (!parsed.success) {
        node.valid = false;
        continue;
      }
      const d = parsed.data;
      for (const [pageId, number] of Object.entries(d.dependencyVersions ?? {}))
        if (
          !rows.some(
            (r) =>
              r.table === "versions" &&
              r.data.page_id === pageId &&
              Number(r.data.number) === number,
          )
        )
          node.valid = false;
      node.dependencies.push(
        ...[...(d.sourceIds ?? []), ...(d.provenance?.sourceIds ?? [])].map(
          (s) => `source:${s}`,
        ),
        ...[
          ...(d.pageIds ?? []),
          ...(d.provenance?.pageIds ?? []),
          ...Object.keys(d.dependencyVersions ?? {}),
        ].map((p) => `page:${p}`),
      );
    }
    const state = rows.find(
      (r) =>
        r.table === "workflow_document_state" && r.data.page_id === resource.id,
    );
    if (state?.data.parent_id != null) {
      const parent = resourceId.safeParse(state.data.parent_id);
      if (!parent.success) node.valid = false;
      else node.dependencies.push(`page:${parent.data}`);
    }
  }
  const closure = (roots: Resource[]) => {
    const visited = new Map<string, Resource>(),
      active = new Set<string>();
    function visit(key: string): boolean {
      if (active.has(key)) return false;
      if (visited.has(key)) return true;
      const node = nodes.get(key);
      if (!node?.valid || visited.size >= 1000) return false;
      visited.set(key, node.resource);
      active.add(key);
      for (const dependency of node.dependencies)
        if (!visit(dependency)) return false;
      active.delete(key);
      return true;
    }
    for (const root of roots)
      if (!visit(`${root.kind}:${root.id}`)) return undefined;
    return [...visited.values()];
  };
  return { nodes, closure };
}
