import type { Pool, PoolClient } from "pg";
import type { Source } from "../src/domain/types";
import type { Draft } from "../src/domain/wiki";
import { transaction } from "./database";
import {
  addResource,
  audit,
  membership,
} from "./repository";
import { pageVisibility } from "./page-reads";
import * as publication from "./publication";
import { authorizeManaged, effectiveAccess } from "./access/index";
import { legacyStoredRole } from "./access/legacy-compat";

export interface Context {
  workspaceId: string;
  principalId: string;
  /** Generated at the authenticated transport boundary, never read from a caller DTO/header. */
  requestId?: string;
  /** Transport-owned cancellation; never read from an untrusted DTO. */
  requestSignal?: AbortSignal;
  /** Server-resolved hashed credential, never parsed from a caller context. */
  credentialId?: string;
  /** Scoped machine credential; never accepted from a client-supplied DTO. */
  agent?: { keyId: string; scope: "read" | "write" };
  /** Server-created request capability; never accepted from a client DTO. */
  authorization?: {
    sessionId?: string;
    revalidate: () => Promise<void>;
    assertSession: (db: PoolClient) => Promise<void>;
    /** Server-verified issuer, set only by the authenticated OIDC guard. */
    verifiedIssuer?: string;
  };
}
export class KnowledgeService {
  constructor(readonly pool: Pool) {}
  propose(
    ctx: Context,
    updates: Draft[],
    sourceIds: string[],
    options?: Parameters<typeof publication.propose>[4],
  ) {
    return publication.propose(this.pool, ctx, updates, sourceIds, options);
  }
  approve(ctx: Context, id: string, hash: string) {
    return publication.approve(this.pool, ctx, id, hash);
  }
  publish(ctx: Context, id: string, hash: string, key: string) {
    return publication.publish(this.pool, ctx, id, hash, key);
  }
  async registerSource(
    ctx: Context,
    source: Source,
    readers: string[],
    /** Trusted server hook, not an HTTP input. Atomic with source/resource/ACL/audit creation. */
    onRegistered?: (db: PoolClient) => Promise<void>,
  ): Promise<void> {
    return transaction(
      this.pool,
      ctx.workspaceId,
      async (db) => {
        await this.registerSourceDb(db, ctx, source, readers);
        await onRegistered?.(db);
      },
      { principalId: ctx.principalId, operation: "source.register" },
    );
  }
  /** Trusted orchestration only: caller must hold the standard workspace transaction lock. */
  async registerSourceDb(
    db: PoolClient,
    ctx: Context,
    source: Source,
    readers: string[],
  ): Promise<void> {
    if ((await membership(db, ctx)) === "reader") throw Error("FORBIDDEN");
    const managed = await authorizeManaged(db, ctx, "source.create");
    if (managed)
      for (const principalId of readers) {
        if (managed.legacyRole) {
          if (!(await legacyStoredRole(db, ctx.workspaceId, principalId)))
            throw Error("VALIDATION_FAILED");
        } else {
          const recipient = await effectiveAccess(db, {
            workspaceId: ctx.workspaceId,
            principalId,
          });
          if (!recipient.role) throw Error("VALIDATION_FAILED");
        }
        await db.query(
          "INSERT INTO memberships VALUES($1,$2,'reader') ON CONFLICT DO NOTHING",
          [ctx.workspaceId, principalId],
        );
      }
    const members = await db.query(
      "SELECT principal_id FROM memberships WHERE workspace_id=$1 FOR SHARE",
      [ctx.workspaceId],
    );
    const allowed = new Set(members.rows.map((m) => m.principal_id));
    if (
      !readers.length ||
      !readers.includes(ctx.principalId) ||
      readers.some((p) => !allowed.has(p)) ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(source.id) ||
      !source.title?.trim() ||
      !source.content?.trim() ||
      source.content.length > 100_000 ||
      !["team", "company", "private"].includes(source.scope) ||
      source.processed !== false
    )
      throw Error("VALIDATION_FAILED");
    const exists = await db.query(
      "SELECT id FROM sources WHERE workspace_id=$1 AND id=$2",
      [ctx.workspaceId, source.id],
    );
    if (exists.rowCount) throw Error("ALREADY_EXISTS");
    await addResource(db, ctx.workspaceId, "source", source.id, [
      ...new Set(readers),
    ]);
    await db.query(
      "INSERT INTO sources(workspace_id,id,data) VALUES($1,$2,$3)",
      [ctx.workspaceId, source.id, source],
    );
    await audit(db, ctx, "source.register", source.id);
  }
  async readPage(ctx: Context, id: string, version?: number) {
    return transaction(
      this.pool,
      ctx.workspaceId,
      async (db) => {
        await membership(db, ctx);
        await authorizeManaged(db, ctx, "knowledge.read", { kind: "page", id });
        if (!(await pageVisibility(db, ctx, [id])).has(id)) throw Error("NOT_FOUND");
        const p = await db.query(
          "SELECT data FROM pages WHERE workspace_id=$1 AND id=$2",
          [ctx.workspaceId, id],
        );
        const v = await db.query(
          "SELECT data FROM versions WHERE workspace_id=$1 AND page_id=$2 AND ($3::integer IS NULL OR number=$3) ORDER BY number DESC LIMIT 1",
          [ctx.workspaceId, id, version ?? null],
        );
        if (!p.rowCount || !v.rowCount) throw Error("NOT_FOUND");
        return {
          id,
          title: p.rows[0].data.title as string,
          version: v.rows[0].data,
        };
      },
      { principalId: ctx.principalId, operation: "page.read" },
      "shared",
    );
  }
}
