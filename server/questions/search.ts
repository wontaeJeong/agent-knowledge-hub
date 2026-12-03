import { hiddenResource, visibleReplacementTarget } from "../workflows/replacement";
import { canonicalEnvironment } from "../../src/domain/document-properties";
import { indexedContentMatches } from "../search/query";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Context } from "../service";
import type { Page, State, Version } from "../../src/domain/types";
import { current } from "../../src/domain/wiki";
import { transaction } from "../database";
import { assertQuestionWritesNotErased } from "./erasure-fence";
import { membership } from "../repository";
import { authorizeActionDb } from "../access/index";
import { captureEnvelope, fingerprint, versionProvenance } from "../provenance";
import {
  currentRecommendation,
  type RuntimeService,
} from "../runtime/knowledge";
import type { QuestionAuthorizer } from "./service";
export type SearchMetadata = {
  title?: string;
  summary?: string;
  effectiveFrom?: string | null;
  verification?: string;
  scope?: string;
  replacementId?: string | null;
  type?: string;
  businessOwner?: string;
  tags?: string[];
  state?: string;
  reviewDate?: string | null;
  project?: string;
  environment?: string;
  archived?: boolean;
  properties?: Record<string, unknown>;
};
function searchEnvironment(data: {
  environment?: unknown;
  properties?: Record<string, unknown>;
}) {
  const value = canonicalEnvironment(data);
  return typeof value === "string" ? value : undefined;
}

/** Host supplies immutable migration103 snapshots; null means unknown, never current fallback. */
export type MetadataReader = (
  db: PoolClient,
  ctx: Context,
  pageId: string,
  version: number,
) => Promise<SearchMetadata | null>;
export { searchFilters } from "../../src/domain/search-filters";
import { searchFilters } from "../../src/domain/search-filters";
type Item = {
  pageId: string;
  version: number;
  versionId: string;
  at: string;
  title: string | null;
  content: string;
  metadata: SearchMetadata | null;
  metadataStatus: "known" | "unknown";
  unknownMetadataKeys: string[];
  historical: boolean;
  currentRecommendation: boolean;
  isCurrentVersion: boolean;
  href: string;
};
type Key = [number, string, string, number];
// Rank the full authorized corpus before slicing. The same key drives continuation.
const key = (item: Item, query: string, sort: string): Key => {
  const title = item.title?.toLocaleLowerCase() ?? "";
  const rank = sort !== "title" || !query ? 0 : title === query ? 0 : title.startsWith(query) ? 1 : title.includes(query) ? 2 : 3;
  return [rank, item.at, item.pageId, item.version];
};
function compare(a: Key, b: Key) {
  return a[0] - b[0] || b[1].localeCompare(a[1]) || a[2].localeCompare(b[2]) || b[3] - a[3];
}
async function recordPersonalSearch(db: PoolClient, ctx: Context, raw: unknown) {
  const { query, tags, historical, sort, cursor, limit: _limit, ...fields } = searchFilters.parse(raw);
  // Opening the default, unfiltered search screen is not an explicit search.
  if (!query && !tags.length && !historical && sort === "recent" && !cursor &&
      !Object.values(fields).some(value => value !== undefined)) return;
  try {
    await assertQuestionWritesNotErased(db, ctx.workspaceId);
  } catch (error) {
    if (error instanceof Error && error.message === "ERASURE_QUESTION_WRITES_FENCED") return;
    throw error;
  }
  // One receipt per actor and space, independent of terms, filters and results.
  await db.query(
    "INSERT INTO workflow_events(workspace_id,id,principal_id,kind,resource_id,data) VALUES($1,$2,$3,'home.search-used','home','{}') ON CONFLICT DO NOTHING",
    [ctx.workspaceId, "home-search-" + fingerprint(ctx.principalId), ctx.principalId],
  );
}
export class ScopedSearch {
  private readonly secret = randomBytes(32);
  constructor(
    readonly pool: Pool,
    readonly options: {
      authorize: QuestionAuthorizer;
      runtime: Pick<RuntimeService, "view">;
      versionMetadata?: MetadataReader;
    },
  ) {}
  private encode(value: unknown) {
    const body = Buffer.from(JSON.stringify(value)).toString("base64url");
    return (
      body + "." + createHmac("sha256", this.secret).update(body).digest("hex")
    );
  }
  private decode(raw: string) {
    try {
      const [body, mac, ...extra] = raw.split(".");
      const expected = createHmac("sha256", this.secret).update(body).digest();
      if (
        extra.length ||
        !mac ||
        !/^[a-f0-9]{64}$/.test(mac) ||
        !timingSafeEqual(expected, Buffer.from(mac, "hex"))
      )
        throw Error();
      return z
        .object({
          scope: z.string(),
          revision: z.string(),
          asof: z.iso.datetime(),
          last: z.tuple([z.number(), z.string(), z.string(), z.number()]),
          expires: z.number(),
        })
        .strict()
        .parse(JSON.parse(Buffer.from(body, "base64url").toString()));
    } catch {
      throw Error("STALE_CURSOR");
    }
  }
  private async authorizeSearch(db: PoolClient, ctx: Context) {
    await membership(db, ctx);
    await ctx.authorization?.assertSession(db);
    await authorizeActionDb(db, ctx, "knowledge.read");
    await this.options.authorize(db, ctx, "knowledge.read");
  }
  async search(ctx: Context, raw: unknown = {}, legacyOffset = 0, recordPersonalUse = false) {
    await ctx.authorization?.revalidate();
    const read = () => transaction(this.pool, ctx.workspaceId, async (db) => {
      const result = await this.searchDb(db, ctx, raw, legacyOffset);
      if (recordPersonalUse && ctx.authorization && !ctx.credentialId && !ctx.agent)
        await recordPersonalSearch(db, ctx, raw);
      return result;
    });
    if (ctx.authorization) {
      await transaction(this.pool, ctx.workspaceId, (db) => this.authorizeSearch(db, ctx));
      await ctx.authorization.revalidate();
    }
    // Rank, redact and paginate against the ACLs in force after the live identity check.
    return read();
  }
  /** Trusted composition inside a host-owned transaction; same checks and filters as public search. */
  async searchDb(
    db: PoolClient,
    ctx: Context,
    raw: unknown = {},
    legacyOffset = 0,
    all = false,
  ) {
    z.number().int().min(0).max(100000).parse(legacyOffset);
    const filters = searchFilters.parse(raw);
    const foldedQuery = filters.query.toLocaleLowerCase();
    const { cursor, ...query } = filters;
    await this.authorizeSearch(db, ctx);
    const { state } = await this.options.runtime.view(db, ctx);
    const scope = fingerprint({
      workspace: ctx.workspaceId,
      principal: ctx.principalId,
      credential: ctx.credentialId ?? null,
      filters: query,
    });
    const old = cursor ? this.decode(cursor) : null;
    const flags = (
      await db.query(
        "SELECT * FROM workflow_document_state WHERE workspace_id=$1 ORDER BY page_id",
        [ctx.workspaceId],
      )
    ).rows;
    const owners = (
      await db.query(
        "SELECT * FROM governance_business_owners WHERE workspace_id=$1 ORDER BY page_id",
        [ctx.workspaceId],
      )
    ).rows;
    const envelope = await captureEnvelope(
      db,
      ctx,
      state,
      state.pages.map((p) => p.id),
      state.sources.map((s) => s.id),
    );
    // Includes actual body/metadata/ACL snapshots, not only wall time. ACL/index changes invalidate keysets.
    const hasSnapshots = (
      await db.query("SELECT to_regclass('version_metadata') AS table_name")
    ).rows[0].table_name;
    const snapshots = hasSnapshots
      ? (
          await db.query(
            "SELECT page_id,number,snapshot,snapshot_hash FROM version_metadata WHERE workspace_id=$1 ORDER BY page_id,number",
            [ctx.workspaceId],
          )
        ).rows
      : [];
    let revision = fingerprint({ envelope, flags, owners, snapshots });
    if (old && (old.scope !== scope || old.expires < Date.now()))
      throw Error("STALE_CURSOR");
    const asof = old?.asof ?? new Date().toISOString();
    const items: Item[] = [];
    // Literal substring search: never execute caller regex, SQL keys or wildcard fragments.
    const matches = new Set(
      (
        await indexedContentMatches(
          db,
          ctx.workspaceId,
          filters.query,
          state.pages,
        )
      ).map((r) => `${r.page_id}:${r.number}`),
    );
    for (const page of state.pages) {
      try {
        const recommendation = await currentRecommendation(db, ctx, page.id);
        // Explicit lifecycle filters inspect a current snapshot; ordinary search recommends only valid current knowledge.
        if (
          !filters.historical &&
          !recommendation &&
          filters.archived !== true &&
          (filters.state === undefined || filters.state === "active")
        )
          continue;
        await this.options.authorize(db, ctx, "knowledge.read", {
          kind: "page",
          id: page.id,
        });
        for (const version of filters.historical
          ? page.versions
          : [current(page)]) {
          if (!Number.isFinite(Date.parse(version.at))) continue;
          const at = new Date(version.at).toISOString();
          if (at > asof) continue;
          const stored = snapshots.find(
            (s) => s.page_id === page.id && s.number === version.number,
          );
          try {
            await this.historyAccess(db, ctx, state, page, version);
            if (filters.historical && stored) {
              if (
                fingerprint(stored.snapshot) !== stored.snapshot_hash ||
                stored.snapshot.bodyHash !== fingerprint(version.content)
              )
                throw Error("STALE_VERSION");
              const root = await captureEnvelope(
                db,
                ctx,
                state,
                [
                  page.id,
                  ...Object.keys(stored.snapshot.versions ?? {}),
                  ...(stored.snapshot.relations ?? []),
                  ...(stored.snapshot.parentId ? [stored.snapshot.parentId] : []),
                ],
                (stored.snapshot.sources ?? []).map((s: { id: string }) => s.id),
              );
              for (const p of root.pageIds)
                await this.options.authorize(db, ctx, "knowledge.read", {
                  kind: "page",
                  id: p,
                });
              for (const s of root.sourceIds)
                await this.options.authorize(db, ctx, "knowledge.read", {
                  kind: "source",
                  id: s,
                });
            }
          } catch (error) {
            if (!hiddenResource(error)) throw error;
            continue;
          }
          const snapshot = stored?.snapshot;
          const historicalMetadata: SearchMetadata | null = snapshot
            ? {
                title: snapshot.title,
                summary: snapshot.summary,
                effectiveFrom: snapshot.workflowData?.effectiveFrom ?? null,
                verification: snapshot.status,
                scope: snapshot.scope,
                replacementId: snapshot.workflowData?.replacementId ?? null,
                type: snapshot.category,
                tags: snapshot.tags,
                state: snapshot.lifecycle,
                archived: snapshot.lifecycle === "archived",
                reviewDate: snapshot.workflowData?.reviewDue ?? null,
                project: snapshot.properties?.project,
                environment: searchEnvironment(snapshot),
                properties: snapshot.properties,
                businessOwner: snapshot.businessOwner,
              }
            : null;
          let metadata = filters.historical
            ? ((await this.options.versionMetadata?.(
                db,
                ctx,
                page.id,
                version.number,
              )) ?? historicalMetadata)
            : this.currentMetadata(
                page,
                flags.find((f) => f.page_id === page.id),
                owners.find((o) => o.page_id === page.id),
              );
          if (metadata?.replacementId) {
            const target = await visibleReplacementTarget(db, ctx.workspaceId, page.id, metadata.replacementId, async id => {
              const candidate = state.pages.find(item => item.id === id);
              if (candidate) await this.historyAccess(db, ctx, state, candidate, current(candidate));
              return candidate;
            });
            if (!target) metadata = {...metadata, replacementId:null};
          }
          if (
            filters.query &&
            !(
              matches.has(`${page.id}:${version.number}`) &&
              version.content.toLocaleLowerCase().includes(foldedQuery)
            ) &&
            ![metadata?.title, metadata?.summary].some((value) =>
              value?.toLocaleLowerCase().includes(foldedQuery),
            )
          )
            continue;
          if (
            (filters.periodFrom &&
              Date.parse(at) < Date.parse(filters.periodFrom)) ||
            (filters.periodTo && Date.parse(at) > Date.parse(filters.periodTo))
          )
            continue;
          if (
            (filters.type && metadata?.type !== filters.type) ||
            (filters.businessOwner &&
              metadata?.businessOwner !== filters.businessOwner) ||
            (filters.state && metadata?.state !== filters.state) ||
            (filters.project && metadata?.project !== filters.project) ||
            (filters.environment &&
              metadata?.environment !== filters.environment)
          )
            continue;
          if (filters.tags.some((t) => !metadata?.tags?.includes(t))) continue;
          if (
            filters.archived !== undefined &&
            metadata?.archived !== filters.archived
          )
            continue;
          if (
            (filters.reviewDateFrom &&
              (!metadata?.reviewDate ||
                metadata.reviewDate < filters.reviewDateFrom)) ||
            (filters.reviewDateTo &&
              (!metadata?.reviewDate ||
                metadata.reviewDate > filters.reviewDateTo))
          )
            continue;
          items.push({
            pageId: page.id,
            version: version.number,
            versionId: version.id,
            at,
            title: metadata?.title ?? null,
            content: version.content,
            metadata,
            metadataStatus: metadata ? "known" : "unknown",
            unknownMetadataKeys: [
              "title",
              "type",
              "businessOwner",
              "tags",
              "state",
              "reviewDate",
              "project",
              "environment",
              "archived",
            ].filter(
              (k) =>
                !metadata ||
                metadata[k as keyof SearchMetadata] === undefined ||
                metadata[k as keyof SearchMetadata] === null,
            ),
            historical: filters.historical,
            isCurrentVersion: version.number === current(page).number,
            currentRecommendation: filters.historical ? false : recommendation,
            href: `/api/v1/pages/${encodeURIComponent(page.id)}/versions/${version.number}`,
          });
        }
      } catch (e) {
        if (!hiddenResource(e)) throw e;
      }
    }
    const itemKey = (item: Item) => key(item, foldedQuery, filters.sort);
    items.sort((a, b) => compare(itemKey(a), itemKey(b)));
    revision = fingerprint({ base: revision, items });
    if (old && old.revision !== revision) throw Error("STALE_CURSOR");
    // Immutable snapshot metadata is part of the index revision, even when supplied by a host adapter.
    const accessible = old
      ? items.filter((i) => compare(itemKey(i), old.last) > 0)
      : items;
    const page = all
      ? accessible
      : accessible.slice(legacyOffset, legacyOffset + filters.limit);
    const nextCursor =
      accessible.length > legacyOffset + filters.limit
        ? this.encode({
            scope,
            revision,
            asof,
            last: itemKey(page[page.length - 1]),
            expires: old?.expires ?? Date.now() + 900000,
          })
        : null;
    return { items: page, nextCursor, asof };
  }
  private currentMetadata(
    page: Page,
    flag?: { state: string; data: Record<string, unknown> },
    owner?: { owner_id: string },
  ): SearchMetadata {
    const properties = (flag?.data.properties ?? {}) as Record<string, unknown>;
    return {
      title: page.title,
      summary: page.summary,
      effectiveFrom:
        typeof flag?.data.effectiveFrom === "string"
          ? flag.data.effectiveFrom
          : null,
      verification: page.status,
      scope: page.scope,
      replacementId:
        typeof flag?.data.replacementId === "string"
          ? flag.data.replacementId
          : null,
      type: page.category,
      businessOwner: owner?.owner_id,
      tags: page.tags,
      state: flag?.state ?? "active",
      reviewDate:
        typeof flag?.data.reviewDue === "string" ? flag.data.reviewDue : null,
      project:
        typeof properties.project === "string" ? properties.project : undefined,
      environment: searchEnvironment(flag?.data ?? {}),
      archived: flag?.state === "archived",
      properties,
    };
  }
  private async historyAccess(
    db: PoolClient,
    ctx: Context,
    state: State,
    page: Page,
    version: Version,
  ) {
    const roots = versionProvenance(version);
    const closure = await captureEnvelope(
      db,
      ctx,
      state,
      [page.id, ...roots.pageIds],
      [...version.sourceIds, ...roots.sourceIds],
    );
    for (const p of closure.pageIds)
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "page",
        id: p,
      });
    for (const s of closure.sourceIds)
      await this.options.authorize(db, ctx, "knowledge.read", {
        kind: "source",
        id: s,
      });
  }
}
