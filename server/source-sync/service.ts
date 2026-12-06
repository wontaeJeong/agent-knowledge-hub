import {
  isSourceSyncConnectionRetired,
  sourceSyncRetiredPathHashes,
} from "./retention";
import { assertProductWritesNotErased } from "../operations/product-erasure";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { KnowledgeService, type Context } from "../service";
import { transaction } from "../database";
import { authorizeInTransaction, effectiveAccess } from "../access/index";
import { audit } from "../repository";
import { assertFeature } from "../policy/features";
import { RefinementService } from "../refinement/service";
import {
  readGitSnapshot,
  sha256,
  safePath,
  normalizeGitRoot,
  inspectGitRepository,
  type GitRepositoryIdentity,
} from "./git";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const configuration = z
  .object({
    id,
    workspaceId: id,
    principalId: id,
    issuer: z.url(),
    subject: z.string().min(1).max(500),
    root: z.string().min(1).max(1000).transform(normalizeGitRoot),
    ref: z.string().regex(/^refs\/heads\/[a-zA-Z0-9_/-]+$/),
    paths: z
      .array(
        z.string().refine((p) => p.endsWith("/") && safePath(p.slice(0, -1))),
      )
      .min(1)
      .max(20),
    aclPath: z.string().refine(safePath),
    groups: z.record(id, z.array(id).min(1).max(100)),
    scope: z.enum(["private", "team"]),
    project: z.string().min(1).max(100),
    targetPageId: id,
    maxAgeSeconds: z.number().int().min(60).max(3600).default(300),
  })
  .strict();
type Configuration = z.infer<typeof configuration>;
type Mapping = {
  sourceIds: string[];
  currentSourceId: string;
  sha256: string;
  ceiling: string[];
  withdrawn: boolean;
};
type Receipt = {
  connectionId: string;
  commit: string;
  syncedAt: string;
  retiredPathsSkipped: number;
  activePaths: number;
  observedPaths: number;
  status: "review-required" | "unchanged";
  created: string[];
  withdrawn: string[];
  restricted: string[];
  published: false;
  reviewState:
    | "human-ingest-and-review-required"
    | "withdrawn-context-requires-human-review"
    | "unchanged";
};
export function sourceSyncConfigurationFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  try {
    return JSON.parse(env.AKH_SOURCE_SYNC_BINDINGS_JSON ?? "[]");
  } catch {
    throw Error("SOURCE_SYNC_CONFIGURATION");
  }
}
/** Manual operator adapter: no background identity, remote credentials or network access. */
export class SourceSyncService {
  private readonly configs: Configuration[];
  private readonly roots = new Map<string, GitRepositoryIdentity>();
  private readonly core: KnowledgeService;
  private readonly refinement: RefinementService;
  constructor(
    readonly pool: Pool,
    input: unknown,
  ) {
    try {
      this.configs = z.array(configuration).max(20).parse(input);
    } catch {
      throw Error("SOURCE_SYNC_CONFIGURATION");
    }
    if (
      new Set(this.configs.map((c) => c.workspaceId + "\0" + c.id)).size !==
      this.configs.length
    )
      throw Error("SOURCE_SYNC_CONFIGURATION");
    this.core = new KnowledgeService(pool);
    this.refinement = new RefinementService(pool, authorizeInTransaction);
  }
  private key(c: Configuration) {
    return c.workspaceId + "\0" + c.id;
  }
  private async bindRoot(c: Configuration) {
    const identity = await inspectGitRepository(
      c.root,
      this.roots.get(this.key(c)),
    );
    this.roots.set(this.key(c), identity);
    return identity;
  }
  private fingerprint(c: Configuration) {
    const identity = this.roots.get(this.key(c));
    if (!identity) throw Error("SOURCE_SYNC_CONFIGURATION_CHANGED");
    return sha256(JSON.stringify({ configuration: c, repository: identity }));
  }
  async initialize() {
    for (const c of this.configs) {
      if (
        await transaction(this.pool, c.workspaceId, (db) =>
          isSourceSyncConnectionRetired(
            db,
            c.workspaceId,
            c.id,
            sha256(c.root),
          ),
        )
      )
        continue;
      await this.bindRoot(c);
      await transaction(this.pool, c.workspaceId, async (db) => {
        if (
          await isSourceSyncConnectionRetired(
            db,
            c.workspaceId,
            c.id,
            sha256(c.root),
          )
        )
          return;
        await inspectGitRepository(c.root, this.roots.get(this.key(c)));
        const admitted = await db.query(
          "SELECT count(*)::int AS total, coalesce(bool_or(id=$2),false) AS known FROM source_sync_connections WHERE workspace_id=$1",
          [c.workspaceId, c.id],
        );
        if (!admitted.rows[0].known && admitted.rows[0].total >= 20)
          throw Error("SOURCE_SYNC_LIMIT");
        await db.query(
          "INSERT INTO source_sync_connections(workspace_id,id,configuration_hash,repository_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
          [c.workspaceId, c.id, this.fingerprint(c), sha256(c.root)],
        );
        await this.connection(db, c);
      });
    }
  }
  private config(ctx: Context, name: string) {
    const c = this.configs.find(
      (c) =>
        c.id === name &&
        c.workspaceId === ctx.workspaceId &&
        c.principalId === ctx.principalId,
    );
    if (!c)
      throw Error(
        this.configs.length ? "NOT_FOUND" : "SOURCE_SYNC_NOT_CONFIGURED",
      );
    return c;
  }
  private async connection(db: PoolClient, c: Configuration) {
    const row = (
      await db.query(
        "SELECT configuration_hash,repository_hash,commit_id,data FROM source_sync_connections WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
        [c.workspaceId, c.id],
      )
    ).rows[0];
    if (
      !row ||
      row.configuration_hash !== this.fingerprint(c) ||
      row.repository_hash !== sha256(c.root)
    )
      throw Error("SOURCE_SYNC_CONFIGURATION_CHANGED");
    return row;
  }
  private async guard(db: PoolClient, ctx: Context, c: Configuration, forSync = false) {
    if (
      ctx.agent ||
      ctx.credentialId ||
      !ctx.authorization ||
      ctx.authorization.verifiedIssuer !== c.issuer
    )
      throw Error("FORBIDDEN");
    await ctx.authorization.assertSession(db);
    if (
      !(
        await db.query(
          "SELECT 1 FROM access_principals WHERE id=$1 AND active AND kind='human' AND issuer=$2 AND subject=$3 FOR SHARE",
          [c.principalId, c.issuer, c.subject],
        )
      ).rowCount
    )
      throw Error("FORBIDDEN");
    if (
      await isSourceSyncConnectionRetired(
        db,
        ctx.workspaceId,
        c.id,
        sha256(c.root),
      )
    )
      throw Error("SOURCE_SYNC_RETIRED");
    await assertProductWritesNotErased(db, ctx.workspaceId, c.targetPageId);
    if (forSync) await assertFeature(db, ctx, "connectors", undefined, "source.create");
    else await authorizeInTransaction(db, ctx, "source.create");
    await authorizeInTransaction(db, ctx, "lifecycle.manage");
    return this.connection(db, c);
  }
  async inspect(ctx: Context, name: string) {
    const c = this.config(ctx, name);
    await ctx.authorization?.revalidate();
    await this.bindRoot(c);
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      const row = await this.guard(db, ctx, c);
      return {
        connectionId: name,
        commit: row.commit_id,
        receipt: row.data,
        configured: true,
        adapter: "local-git-read-only",
        published: false,
      };
    });
  }
  private async fence(
    db: PoolClient,
    ctx: Context,
    key: string,
    allowed: string[],
  ) {
    await db.query(
      "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,$2,'source',$3,'[]',$4,false,$5) ON CONFLICT DO NOTHING",
      [
        ctx.workspaceId,
        "source-sync-" + sha256(key + JSON.stringify(allowed)),
        "source-sync-" + key,
        JSON.stringify(allowed),
        ctx.principalId,
      ],
    );
  }
  private async restrict(
    db: PoolClient,
    ctx: Context,
    sourceId: string,
    allowed: string[],
    withdraw: boolean,
  ) {
    await db.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id=$2 AND NOT(principal_id=ANY($3::text[]))",
      [ctx.workspaceId, sourceId, allowed],
    );
    await db.query(
      "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,$2,'source',$3,'[]',$4,false,$5) ON CONFLICT DO NOTHING",
      [
        ctx.workspaceId,
        "source-sync-" + sha256(sourceId + JSON.stringify(allowed)),
        sourceId,
        JSON.stringify(allowed),
        ctx.principalId,
      ],
    );
    if (withdraw)
      await db.query(
        "INSERT INTO workflow_source_state VALUES($1,$2,'withdrawn',1,$3) ON CONFLICT(workspace_id,source_id) DO UPDATE SET state='withdrawn',revision=workflow_source_state.revision+1,data=excluded.data",
        [
          ctx.workspaceId,
          sourceId,
          {
            reason: "source-system revision or deletion",
            actor: ctx.principalId,
          },
        ],
      );
    const pending = (
      await db.query(
        "SELECT id,data FROM batches WHERE workspace_id=$1 AND data->>'status' IN ('pending','approved')",
        [ctx.workspaceId],
      )
    ).rows;
    for (const batch of pending)
      if (
        batch.data.snapshots?.some((s: { id: string }) => s.id === sourceId) ||
        batch.data.updates?.some((u: { sourceIds: string[] }) =>
          u.sourceIds.includes(sourceId),
        )
      ) {
        await db.query(
          "UPDATE batches SET data=jsonb_set(data,'{status}','\"conflict\"') WHERE workspace_id=$1 AND id=$2",
          [ctx.workspaceId, batch.id],
        );
        await db.query(
          "DELETE FROM approvals WHERE workspace_id=$1 AND batch_id=$2",
          [ctx.workspaceId, batch.id],
        );
      }
  }
  async sync(ctx: Context, name: string): Promise<Receipt> {
    const c = this.config(ctx, name);
    await ctx.authorization?.revalidate();
    const expectedRoot = await this.bindRoot(c);
    const prepared = await transaction(
      this.pool,
      ctx.workspaceId,
      async (db) => {
        const row = await this.guard(db, ctx, c, true);
        return {
          previous: row.commit_id as string | null,
          retired: await sourceSyncRetiredPathHashes(
            db,
            ctx.workspaceId,
            sha256(c.root),
          ),
        };
      },
    );
    const previous = prepared.previous;
    const snapshot = await readGitSnapshot(c, previous ?? undefined, {
      expectedRoot,
      retiredPathHashes: prepared.retired,
    });
    await ctx.authorization?.revalidate();
    const receipt = await transaction(
      this.pool,
      ctx.workspaceId,
      async (db) => {
        const row = await this.guard(db, ctx, c, true);
        const syncedAt = (
          await db.query("SELECT clock_timestamp() AS at")
        ).rows[0].at.toISOString() as string;
        if (row.commit_id !== previous && row.commit_id !== snapshot.commit)
          throw Error("SOURCE_SYNC_CHECKPOINT_CHANGED");
        const currentRetired = await sourceSyncRetiredPathHashes(
          db,
          ctx.workspaceId,
          sha256(c.root),
        );
        if (JSON.stringify(currentRetired) !== JSON.stringify(prepared.retired))
          throw Error("SOURCE_SYNC_RETIREMENT_CHANGED");
        await inspectGitRepository(c.root, snapshot.repositoryIdentity);
        if (row.commit_id === snapshot.commit) {
          const unchanged: Receipt = {
            ...row.data,
            connectionId: name,
            commit: snapshot.commit,
            syncedAt,
            retiredPathsSkipped: snapshot.retiredPathHashesSkipped.length,
            activePaths: snapshot.files.length,
            observedPaths: snapshot.observedFileCount,
            created: [],
            withdrawn: [],
            restricted: [],
            published: false,
            status: "unchanged",
            reviewState: "unchanged",
          };
          await db.query(
            "UPDATE source_sync_connections SET data=$3 WHERE workspace_id=$1 AND id=$2",
            [ctx.workspaceId, c.id, unchanged],
          );
          return unchanged;
        }
        const mappingRows = (
          await db.query(
            "SELECT path_hash,external_path_hash,data FROM source_sync_files WHERE workspace_id=$1 AND connection_id=$2 FOR UPDATE",
            [ctx.workspaceId, c.id],
          )
        ).rows;
        const mappings = new Map<string, Mapping>(
          mappingRows.map((r) => [r.path_hash, r.data]),
        );
        const newPathCount = snapshot.files.filter(
          (file) => !mappings.has(sha256(c.id + "\0" + file.path)),
        ).length;
        if (
          mappings.size + newPathCount > 100 ||
          [...mappings.values()].reduce((n, m) => n + m.sourceIds.length, 0) +
            snapshot.files.length >
            1000
        )
          throw Error("SOURCE_SYNC_LIMIT");
        const result: Receipt = {
          connectionId: name,
          commit: snapshot.commit,
          syncedAt,
          retiredPathsSkipped: snapshot.retiredPathHashesSkipped.length,
          activePaths: snapshot.files.length,
          observedPaths: snapshot.observedFileCount,
          status: "review-required",
          created: [],
          withdrawn: [],
          restricted: [],
          published: false,
          reviewState: "human-ingest-and-review-required",
        };
        const seen = new Set<string>(
          mappingRows
            .filter((r) =>
              snapshot.retiredPathHashesSkipped.includes(r.external_path_hash),
            )
            .map((r) => r.path_hash),
        );
        for (const file of snapshot.files) {
          const pathHash = sha256(c.id + "\0" + file.path);
          seen.add(pathHash);
          const old = mappings.get(pathHash);
          let ceiling = [
            ...new Set(
              file.groups.flatMap((group) => {
                if (!Object.hasOwn(c.groups, group))
                  throw Error("SOURCE_SYNC_INVALID_ACL");
                return c.groups[group];
              }),
            ),
          ].sort();
          if (old) ceiling = ceiling.filter((p) => old.ceiling.includes(p));
          const fences = (
            await db.query(
              "SELECT allowed_readers FROM operations_tombstones WHERE workspace_id=$1 AND resource_kind='source' AND resource_id=$2",
              [ctx.workspaceId, "source-sync-" + pathHash],
            )
          ).rows;
          for (const fence of fences)
            ceiling = ceiling.filter((p) => fence.allowed_readers.includes(p));
          if (old) {
            // Refresh is itself the fresh external proof; apply stored ACL/lifecycle
            // ceilings here without treating expired evidence as a permanent withdrawal.
            const live = (
              await db.query(
                "SELECT principal_id FROM resource_readers r WHERE workspace_id=$1 AND kind='source' AND resource_id=$2 AND NOT EXISTS(SELECT 1 FROM workflow_source_state s WHERE s.workspace_id=r.workspace_id AND s.source_id=r.resource_id AND s.state<>'active')",
                [ctx.workspaceId, old.currentSourceId],
              )
            ).rows.map((r) => r.principal_id as string);
            ceiling = ceiling.filter((p) => live.includes(p));
          }
          if (old?.withdrawn) {
            if (file.groups.length) throw Error("SOURCE_SYNC_REGRANT_REQUIRED");
            continue;
          }
          if (!ceiling.includes(ctx.principalId)) {
            // The adapter cannot register a source excluding the live canonical author.
            // Revoke conservatively now; changing ingestion authority needs independent human policy.
            for (const sid of old?.sourceIds ?? []) {
              await this.restrict(db, ctx, sid, [], true);
              result.withdrawn.push(sid);
            }
            await this.fence(db, ctx, pathHash, []);
            await db.query(
              "INSERT INTO source_sync_files(workspace_id,connection_id,path_hash,data,repository_hash,external_path_hash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,connection_id,path_hash) DO UPDATE SET data=excluded.data",
              [
                ctx.workspaceId,
                c.id,
                pathHash,
                {
                  sourceIds: old?.sourceIds ?? [],
                  currentSourceId: old?.currentSourceId ?? "",
                  sha256: file.sha256,
                  ceiling: [],
                  withdrawn: true,
                },
                sha256(c.root),
                sha256(file.path),
              ],
            );
            result.reviewState = "withdrawn-context-requires-human-review";
            continue;
          }
          // Configured mappings may only refer to currently existing principals with current space grants.
          for (const p of ceiling)
            if (
              !(
                await effectiveAccess(db, {
                  workspaceId: ctx.workspaceId,
                  principalId: p,
                })
              ).role
            )
              ceiling = ceiling.filter((q) => q !== p);
          if (!ceiling.includes(ctx.principalId)) throw Error("FORBIDDEN");
          if (old && JSON.stringify(ceiling) !== JSON.stringify(old.ceiling)) {
            for (const sid of old.sourceIds) {
              await this.restrict(db, ctx, sid, ceiling, false);
              result.restricted.push(sid);
            }
            await this.fence(db, ctx, pathHash, ceiling);
            result.reviewState = "withdrawn-context-requires-human-review";
          }
          let current = old?.currentSourceId;
          const sourceIds = [...(old?.sourceIds ?? [])];
          if (!old || old.sha256 !== file.sha256) {
            current =
              "git-" +
              sha256(
                [c.id, file.path, snapshot.commit, file.sha256].join("\0"),
              );
            const source = {
              id: current,
              title: file.path,
              content: file.content,
              tool: "git",
              project: c.project,
              scope: c.scope,
              verification: "미검증" as const,
              createdAt: new Date().toISOString(),
              processed: false,
              targetPageId: c.targetPageId,
              gitProvenance: {
                connectionId: c.id,
                repositoryHash: sha256(c.root),
                configurationHash: this.fingerprint(c),
                pathHash: sha256(file.path),
                freshnessMaxAgeMs: c.maxAgeSeconds * 1000,
                commit: snapshot.commit,
                ref: c.ref,
                path: file.path,
                blob: file.blob,
                sha256: file.sha256,
              },
            };
            await this.core.registerSourceDb(db, ctx, source, ceiling);
            result.created.push(current);
            sourceIds.push(current);
            if (old) {
              await this.refinement.sourceCorrectionDb(
                db,
                ctx,
                old.currentSourceId,
                current,
                "source-system content revision",
              );
              for (const sid of old.sourceIds) {
                await this.restrict(db, ctx, sid, [], true);
                result.withdrawn.push(sid);
              }
              result.reviewState = "withdrawn-context-requires-human-review";
            }
          }
          const data: Mapping = {
            sourceIds,
            currentSourceId: current!,
            sha256: file.sha256,
            ceiling,
            withdrawn: false,
          };
          await db.query(
            "INSERT INTO source_sync_files(workspace_id,connection_id,path_hash,data,repository_hash,external_path_hash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,connection_id,path_hash) DO UPDATE SET data=excluded.data",
            [
              ctx.workspaceId,
              c.id,
              pathHash,
              data,
              sha256(c.root),
              sha256(file.path),
            ],
          );
        }
        for (const [pathHash, old] of mappings)
          if (!seen.has(pathHash) && !old.withdrawn) {
            for (const sid of old.sourceIds) {
              await this.restrict(db, ctx, sid, [], true);
              result.withdrawn.push(sid);
            }
            await this.fence(db, ctx, pathHash, []);
            await db.query(
              "UPDATE source_sync_files SET data=$4 WHERE workspace_id=$1 AND connection_id=$2 AND path_hash=$3",
              [
                ctx.workspaceId,
                c.id,
                pathHash,
                { ...old, ceiling: [], withdrawn: true },
              ],
            );
            result.reviewState = "withdrawn-context-requires-human-review";
          }
        await inspectGitRepository(c.root, snapshot.repositoryIdentity);
        await ctx.authorization!.assertSession(db);
        if (
          !result.created.length &&
          !result.restricted.length &&
          !result.withdrawn.length
        ) {
          result.status = "unchanged";
          result.reviewState = "unchanged";
        }
        await db.query(
          "UPDATE source_sync_connections SET commit_id=$3,data=$4 WHERE workspace_id=$1 AND id=$2",
          [ctx.workspaceId, c.id, snapshot.commit, result],
        );
        await audit(db, ctx, "source.sync", name);
        return result;
      },
    );
    await ctx.authorization?.revalidate();
    return receipt;
  }
}
