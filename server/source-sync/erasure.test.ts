import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  rm,
  rename,
  cp,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { fixture, adoptFixture } from "../test-support";
import { SourceSyncService } from "./service";
import { OperationsService, sealExport } from "../operations/service";
import { previewErasure, executeErasure } from "../operations/erasure";
import { authorizeInTransaction } from "../access/index";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
} from "../operations/recovery";
import { runTestPgTool } from "../operations/test-pg-tools";
const roots: string[] = [];
const pools: Pool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function setup() {
  const f = await fixture();
  pools.push(f.pool);
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "UPDATE access_principals SET issuer='https://synthetic.invalid',subject=id WHERE id='reviewer'",
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), "akh-sync-erase-")));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  await mkdir(join(root, "docs"));
  const put = async (path: string, body: string) =>
    writeFile(join(root, path), body);
  await put("docs/a.md", "SYNTHETIC_ERASE_A");
  await put("docs/b.md", "SYNTHETIC_RETAIN_B");
  await put(
    "acl.json",
    JSON.stringify({ "docs/a.md": ["staff"], "docs/b.md": ["staff"] }),
  );
  const commit = () => {
    git("add", "-A");
    git("commit", "-m", "synthetic");
    return git("rev-parse", "HEAD");
  };
  commit();
  const configs = [
    {
      id: "approved",
      workspaceId: f.workspaceId,
      principalId: "reviewer",
      issuer: "https://synthetic.invalid",
      subject: "reviewer",
      root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
      groups: {
        staff: ["fixture-owner", "reviewer", "editor", "reader"],
        reduced: ["fixture-owner", "reviewer", "editor"],
      },
      scope: "team",
      project: "synthetic",
      targetPageId: "topic",
    },
  ];
  const ctx = {
    ...f.ctx,
    authorization: {
      verifiedIssuer: "https://synthetic.invalid",
      revalidate: async () => {},
      assertSession: async () => {},
    },
  };
  const svc = new SourceSyncService(f.pool, configs);
  await svc.initialize();
  const receipt = await svc.sync(ctx, "approved");
  const owner = { workspaceId: f.workspaceId, principalId: "fixture-owner" };
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const op = new OperationsService(f.pool, authorizeInTransaction);
  const source = (
    await f.pool.query(
      "SELECT id FROM sources WHERE workspace_id=$1 AND data->>'title'='docs/a.md'",
      [f.workspaceId],
    )
  ).rows[0].id as string;
  return {
    ...f,
    root,
    git,
    put,
    commit,
    configs,
    ctx,
    svc,
    receipt,
    owner,
    op,
    source,
  };
}
async function erase(
  f: Awaited<ReturnType<typeof setup>>,
  scope: "resource" | "workspace" = "resource",
) {
  const input =
    scope === "resource"
      ? { scope, resource: { kind: "source" as const, id: f.source } }
      : { scope };
  const preview = await previewErasure(f.op, f.owner, input);
  return executeErasure(f.op, f.owner, {
    ...input,
    previewHash: preview.previewHash,
    confirm:
      scope === "resource"
        ? "ERASE_PREVIEWED_RESOURCE_LINEAGE"
        : "ERASE_ENTIRE_WORKSPACE",
  });
}
test("approved source erasure actually erases its source and mapping while preserving another path and permanent no-reimport fences", async () => {
  const f = await setup();
  expect((await erase(f)).status).toBe("completed");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, f.source],
      )
    ).rows[0].data.content,
  ).not.toContain("SYNTHETIC_ERASE_A");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_files WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("1");
  const refreshed = new SourceSyncService(f.pool, f.configs);
  await refreshed.initialize();
  await f.put("README.md", "new committed snapshot");
  f.commit();
  const refreshedReceipt = await refreshed.sync(f.ctx, "approved");
  expect(refreshedReceipt.retiredPathsSkipped).toBe(1);
  expect(refreshedReceipt.created).toEqual([]);
  const b = (
    await f.pool.query(
      "SELECT data FROM sources WHERE workspace_id=$1 AND data->>'title'='docs/b.md'",
      [f.workspaceId],
    )
  ).rows[0].data;
  expect(b.content).toBe("SYNTHETIC_RETAIN_B");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("1");
});
test("approved workspace erasure cleans sync checkpoint/files, preserves permanent connection fences and remains fenced on restart", async () => {
  const f = await setup();
  expect((await erase(f, "workspace")).status).toBe("completed");
  for (const table of ["source_sync_files", "source_sync_connections"])
    expect(
      (
        await f.pool.query(
          `SELECT count(*) FROM ${table} WHERE workspace_id=$1`,
          [f.workspaceId],
        )
      ).rows[0].count,
    ).toBe("0");
  expect(
    JSON.stringify(
      (
        await f.pool.query("SELECT data FROM sources WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rows,
    ),
  ).not.toContain("SYNTHETIC_");
  const restarted = new SourceSyncService(f.pool, f.configs);
  await restarted.initialize();
  await expect(restarted.sync(f.ctx, "approved")).rejects.toThrow();
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_connections WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
});
test("legal hold prevents source/workspace erasure and sync metadata retirement; unknown schema still fails closed", async () => {
  const f = await setup();
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'held','source',$2,'fixture-owner')",
    [f.workspaceId, f.source],
  );
  await expect(erase(f)).rejects.toThrow("LEGAL_HOLD");
  await expect(erase(f, "workspace")).rejects.toThrow("LEGAL_HOLD");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_files WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("2");
  await f.pool.query(
    "ALTER TABLE source_sync_files ADD COLUMN future_content text",
  );
  try {
    await expect(
      previewErasure(f.op, f.owner, { scope: "workspace" }),
    ).rejects.toThrow("ERASURE_SOURCE_SYNC_UNSUPPORTED");
  } finally {
    await f.pool.query(
      "ALTER TABLE source_sync_files DROP COLUMN future_content",
    );
  }
});
test.each(["resource", "workspace"] as const)(
  "actual dump restore replays signed %s sync erasure without trusting old ACL timestamps",
  async (scope) => {
    const f = await setup();
    const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const restoredName = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
    const target = new URL(process.env.TEST_DATABASE_URL!);
    target.pathname = "/" + restoredName;
    let restored: Pool | undefined;
    const aliasConfig = {
      ...f.configs[0],
      id: "restore-alias",
      root: f.root + "/.",
    };
    const alias = new SourceSyncService(f.pool, [aliasConfig]);
    await alias.initialize();
    const dump = runTestPgTool([
      "pg_dump",
      "--format=custom",
      "--dbname",
      new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1),
    ]);
    try {
      await erase(f, scope);
      const key = "synthetic-encryption-key-".repeat(3),
        sign = "independent-signing-key-".repeat(3);
      const ledger = readRecoveryLedger(
        await captureRecoveryLedger(f.pool, key, sign),
        key,
        sign,
      );
      expect(
        ledger.sourceSyncRetirements!.some((r) =>
          r.source_ids.includes(f.source),
        ),
      ).toBe(true);
      await admin.query(`CREATE DATABASE ${restoredName}`);
      runTestPgTool(
        [
          "pg_restore",
          "--no-owner",
          "--no-privileges",
          "--dbname",
          restoredName,
        ],
        dump,
      );
      restored = new Pool({ connectionString: target.href });
      const legacy = readRecoveryLedger(
        sealExport({ ...ledger, sourceSyncRetirements: undefined }, key, sign),
        key,
        sign,
      );
      await expect(secureRestoredDatabase(restored, legacy)).rejects.toThrow(
        "CURRENT_SOURCE_SYNC_LEDGER_REQUIRED",
      );
      await secureRestoredDatabase(restored, ledger);
      await secureRestoredDatabase(restored, ledger, undefined, true);
      expect(
        (
          await restored.query(
            "SELECT data FROM source_sync_connections WHERE workspace_id=$1",
            [f.workspaceId],
          )
        ).rows.every((row) => !Object.hasOwn(row.data, "syncedAt")),
      ).toBe(true);
      expect(
        (
          await restored.query(
            "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
            [f.workspaceId, f.source],
          )
        ).rows[0].data.content,
      ).not.toContain("SYNTHETIC_ERASE_A");
      expect(
        (
          await restored.query(
            "SELECT count(*) FROM source_sync_files WHERE workspace_id=$1",
            [f.workspaceId],
          )
        ).rows[0].count,
      ).toBe(scope === "resource" ? "1" : "0");
      expect(
        (
          await restored.query(
            "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
            [f.workspaceId],
          )
        ).rows[0].count,
      ).toBe(scope === "resource" ? "1" : "3");
      // Even a separately re-established current actor cannot use old restored checkpoints to bypass a retired path.
      const { assertSourceSyncPathActive } = await import("./retention");
      const db = await restored.connect();
      try {
        const c = (
          await db.query(
            "SELECT * FROM source_sync_retirements WHERE workspace_id=$1",
            [f.workspaceId],
          )
        ).rows[0];
        await expect(
          assertSourceSyncPathActive(
            db,
            f.workspaceId,
            c.repository_hash,
            c.path_hash,
          ),
        ).rejects.toThrow("SOURCE_SYNC_RETIRED");
      } finally {
        db.release();
      }
    } finally {
      if (restored) await restored.end();
      await admin.query(`DROP DATABASE IF EXISTS ${restoredName} WITH (FORCE)`);
      await admin.end();
    }
  },
  60000,
);
test("source erasure after correction retires every fixed path revision without granting read access to withdrawn history", async () => {
  const f = await setup();
  const previous = f.source;
  await f.put("docs/a.md", "SYNTHETIC_CORRECTED_A");
  f.commit();
  const correction = await f.svc.sync(f.ctx, "approved");
  f.source = correction.created[0];
  const { requireRead } = await import("../repository");
  const db = await f.pool.connect();
  try {
    await expect(requireRead(db, f.owner, "source", previous)).rejects.toThrow(
      "NOT_FOUND",
    );
  } finally {
    db.release();
  }
  expect((await erase(f)).status).toBe("completed");
  const erased = (
    await f.pool.query(
      "SELECT data FROM sources WHERE workspace_id=$1 AND id=ANY($2::text[])",
      [f.workspaceId, [previous, f.source]],
    )
  ).rows;
  expect(erased).toHaveLength(2);
  expect(JSON.stringify(erased)).not.toContain("SYNTHETIC_");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id=ANY($2::text[])",
        [f.workspaceId, [previous, f.source]],
      )
    ).rowCount,
  ).toBe(0);
});
test("typed sync metadata does not disable unrelated reviewed draft retention", async () => {
  const f = await setup();
  const { ContentRetentionService } = await import("../retention/service");
  const { WorkflowService } = await import("../workflows/service");
  const { RuntimeService } = await import("../runtime/knowledge");
  const workflows = new WorkflowService(
    f.pool,
    new RuntimeService(f.pool),
    authorizeInTransaction,
  );
  await workflows.saveDraft(f.editor, {
    id: "unrelated-draft",
    expectedRevision: 0,
    title: "Synthetic draft",
    content: "unrelated retained work",
    pageId: "topic",
    baseVersion: 1,
  });
  await f.pool.query(
    "UPDATE workflow_drafts SET updated_at=clock_timestamp()-interval '2 days' WHERE workspace_id=$1",
    [f.workspaceId],
  );
  const retention = new ContentRetentionService(f.pool, authorizeInTransaction);
  await retention.setPolicy(f.owner, {
    expectedRevision: 0,
    policy: {
      enabled: true,
      drafts: 1,
      publishedVersions: null,
      sourceVersions: null,
      runtimeResults: null,
    },
  });
  const preview = await retention.previewRetention(f.owner);
  expect(
    preview.records.find(
      (r) => r.kind === "drafts" && r.id === "unrelated-draft",
    )?.eligible,
  ).toBe(true);
  expect(
    (
      await retention.executeRetention(f.owner, {
        previewHash: preview.hash,
        policyRevision: 1,
      })
    ).status,
  ).toBe("completed");
  expect((await workflows.drafts(f.editor)).items).toHaveLength(0);
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_files WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("2");
});
test("a real sync committing while erasure waits invalidates the fixed preview and leaves all deletion effects unapplied", async () => {
  const f = await setup();
  const input = {
    scope: "resource" as const,
    resource: { kind: "source" as const, id: f.source },
  };
  const preview = await previewErasure(f.op, f.owner, input);
  await f.put(
    "acl.json",
    JSON.stringify({ "docs/a.md": ["reduced"], "docs/b.md": ["staff"] }),
  );
  f.commit();
  let unblock!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => (unblock = r)),
    locked = new Promise<void>((r) => (entered = r));
  let proofs = 0,
    armed = false,
    blocked = false;
  const actor = {
    ...f.ctx,
    authorization: {
      ...f.ctx.authorization,
      revalidate: async () => {
        if (++proofs === 2) armed = true;
      },
      assertSession: async () => {
        if (armed && !blocked) {
          blocked = true;
          entered();
          await waiting;
        }
      },
    },
  };
  const sync = f.svc.sync(actor, "approved");
  await locked;
  const erased = executeErasure(f.op, f.owner, {
    ...input,
    previewHash: preview.previewHash,
    confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
  });
  unblock();
  await Promise.all([
    sync,
    expect(erased).rejects.toThrow("ERASURE_PREVIEW_STALE"),
  ]);
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, f.source],
      )
    ).rows[0].data.content,
  ).toBe("SYNTHETIC_ERASE_A");
});
test("rewriting mapping currentSourceId cannot authorize erasing a withdrawn revision or expose its metadata in a preview", async () => {
  const f = await setup(),
    previous = f.source;
  await f.put("docs/a.md", "SYNTHETIC_CORRECTED_PRIVATE_TITLE");
  f.commit();
  f.source = (await f.svc.sync(f.ctx, "approved")).created[0];
  const mapping = (
    await f.pool.query(
      "SELECT * FROM source_sync_files WHERE workspace_id=$1 AND data->>'currentSourceId'=$2",
      [f.workspaceId, f.source],
    )
  ).rows[0];
  await f.pool.query(
    "UPDATE source_sync_files SET data=$3 WHERE workspace_id=$1 AND path_hash=$2",
    [
      f.workspaceId,
      mapping.path_hash,
      { ...mapping.data, currentSourceId: previous },
    ],
  );
  const input = {
      scope: "resource" as const,
      resource: { kind: "source" as const, id: f.source },
    },
    preview = await previewErasure(f.op, f.owner, input);
  const dto = JSON.stringify(preview);
  expect(dto).not.toContain("SYNTHETIC_");
  expect(dto).not.toContain("docs/a.md");
  expect(dto).not.toContain(previous);
  expect(dto).not.toContain("reader");
  await expect(
    executeErasure(f.op, f.owner, {
      ...input,
      previewHash: preview.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow("SOURCE_SYNC_MAPPING_INVALID");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
});
test("a same-path source in a different repository cannot be imported into a forged erasure mapping", async () => {
  const f = await setup();
  const other = await realpath(
    await mkdtemp(join(tmpdir(), "akh-sync-other-repo-")),
  );
  roots.push(other);
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-C", other, ...args]);
  git("init", "-b", "main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  await mkdir(join(other, "docs"));
  await writeFile(join(other, "docs/a.md"), "OTHER_REPOSITORY_PRIVATE");
  await writeFile(
    join(other, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"] }),
  );
  git("add", ".");
  git("commit", "-m", "synthetic");
  const foreign = new SourceSyncService(f.pool, [
    { ...f.configs[0], id: "other", root: other },
  ]);
  await foreign.initialize();
  const otherId = (await foreign.sync(f.ctx, "other")).created[0];
  const row = (
    await f.pool.query(
      "SELECT * FROM source_sync_files WHERE workspace_id=$1 AND connection_id='approved' AND data->>'currentSourceId'=$2",
      [f.workspaceId, f.source],
    )
  ).rows[0];
  await f.pool.query(
    "UPDATE source_sync_files SET data=$3 WHERE workspace_id=$1 AND path_hash=$2",
    [
      f.workspaceId,
      row.path_hash,
      { ...row.data, sourceIds: [otherId, ...row.data.sourceIds] },
    ],
  );
  await expect(erase(f)).rejects.toThrow("SOURCE_SYNC_MAPPING_INVALID");
  await f.pool.query(
    "UPDATE source_sync_files SET data=$3 WHERE workspace_id=$1 AND path_hash=$2",
    [f.workspaceId, row.path_hash, row.data],
  );
  expect((await erase(f)).status).toBe("completed");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, otherId],
      )
    ).rows[0].data.content,
  ).toBe("OTHER_REPOSITORY_PRIVATE");
});
test("same external path in a different restricted connection never inherits historical erasure authority", async () => {
  const f = await setup();
  const foreign = new SourceSyncService(f.pool, [
    {
      ...f.configs[0],
      id: "restricted",
      groups: { staff: ["reviewer", "editor", "reader"] },
    },
  ]);
  await foreign.initialize();
  const hidden = (await foreign.sync(f.ctx, "restricted")).created[0];
  const input = {
    scope: "resource" as const,
    resource: { kind: "source" as const, id: f.source },
  };
  const preview = await previewErasure(f.op, f.owner, input);
  expect(JSON.stringify(preview)).not.toContain(hidden);
  await expect(
    executeErasure(f.op, f.owner, {
      ...input,
      previewHash: preview.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow("NOT_FOUND");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM source_sync_retirements WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
});
test("retired upstream A stays unread and unimported while expired retained B renews actual current snapshot freshness", async () => {
  const f = await setup();
  const b = (
    await f.pool.query(
      "SELECT id FROM sources WHERE workspace_id=$1 AND data->>'title'='docs/b.md'",
      [f.workspaceId],
    )
  ).rows[0].id as string;
  await erase(f);
  await f.pool.query(
    "UPDATE source_sync_connections SET data=jsonb_set(data,'{syncedAt}',to_jsonb((clock_timestamp()-interval '1 day')::text)) WHERE workspace_id=$1",
    [f.workspaceId],
  );
  const { requireRead } = await import("../repository");
  let db = await f.pool.connect();
  try {
    await expect(requireRead(db, f.owner, "source", b)).rejects.toThrow(
      "NOT_FOUND",
    );
  } finally {
    db.release();
  }
  // A remains committed and becomes unreadable under the normal blob contract; only metadata may be examined.
  await f.put("docs/a.md", "x".repeat(100001));
  f.commit();
  const result = await f.svc.sync(f.ctx, "approved");
  expect(result.retiredPathsSkipped).toBe(1);
  expect(result.created).toEqual([]);
  db = await f.pool.connect();
  try {
    await expect(
      requireRead(db, f.owner, "source", b),
    ).resolves.toBeUndefined();
    await expect(requireRead(db, f.owner, "source", f.source)).rejects.toThrow(
      "NOT_FOUND",
    );
  } finally {
    db.release();
  }
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM sources WHERE workspace_id=$1 AND data->>'title'='docs/a.md'",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("0");
});
test("already configured lexical root aliases share retirement identity and can renew only the retained B path", async () => {
  const f = await setup();
  const alias = new SourceSyncService(f.pool, [
    { ...f.configs[0], id: "alias", root: f.root + "/." },
  ]);
  await alias.initialize();
  await erase(f);
  const result = await alias.sync(f.ctx, "alias");
  expect(result.retiredPathsSkipped).toBe(1);
  expect(result.created).toHaveLength(1);
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, result.created[0]],
      )
    ).rows[0].data.title,
  ).toBe("docs/b.md");
  expect(
    (
      await f.pool.query(
        "SELECT count(DISTINCT repository_hash) FROM source_sync_connections WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("1");
});
test("retirement committed after Git collection rejects the old snapshot before effects or freshness refresh, then retries with a metadata-only exclusion", async () => {
  const f = await setup();
  let resume!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => (resume = r)),
    ready = new Promise<void>((r) => (entered = r));
  let validations = 0;
  const actor = {
    ...f.ctx,
    authorization: {
      ...f.ctx.authorization,
      revalidate: async () => {
        if (++validations === 2) {
          entered();
          await waiting;
        }
      },
    },
  };
  const sync = f.svc.sync(actor, "approved");
  await ready;
  await erase(f);
  const before = (
    await f.pool.query(
      "SELECT commit_id,data FROM source_sync_connections WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0];
  resume();
  await expect(sync).rejects.toThrow("SOURCE_SYNC_RETIREMENT_CHANGED");
  const after = (
    await f.pool.query(
      "SELECT commit_id,data FROM source_sync_connections WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0];
  expect(after).toEqual(before);
  expect((await f.svc.sync(f.ctx, "approved")).retiredPathsSkipped).toBe(1);
});
test("replacing the physical approved repository after collection cannot change identity or commit an old snapshot", async () => {
  const f = await setup();
  await f.put("docs/b.md", "new retained body");
  f.commit();
  let calls = 0;
  const old = f.root + "-original";
  roots.push(old);
  const actor = {
    ...f.ctx,
    authorization: {
      ...f.ctx.authorization,
      revalidate: async () => {
        if (++calls === 2) {
          await rename(f.root, old);
          await cp(old, f.root, { recursive: true });
        }
      },
    },
  };
  const before = (
    await f.pool.query(
      "SELECT commit_id,data FROM source_sync_connections WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0];
  await expect(f.svc.sync(actor, "approved")).rejects.toThrow(
    "SOURCE_SYNC_CONFIGURATION_CHANGED",
  );
  expect(
    (
      await f.pool.query(
        "SELECT commit_id,data FROM source_sync_connections WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0],
  ).toEqual(before);
  await expect(
    new SourceSyncService(f.pool, f.configs).initialize(),
  ).rejects.toThrow("SOURCE_SYNC_CONFIGURATION_CHANGED");
});

test("an actual pre-sync dump restores with an empty or older signed ledger", async () => {
  const f = await fixture();
  pools.push(f.pool);
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const live = url.pathname.slice(1);
  url.pathname = "/" + database;
  let restored: Pool | undefined;
  try {
    const dump = runTestPgTool([
      "pg_dump", "--format=custom", "--exclude-table=public.source_sync_*",
      "--dbname", live,
    ]);
    await admin.query(`CREATE DATABASE ${database}`);
    runTestPgTool(["pg_restore", "--no-owner", "--no-privileges", "--dbname", database], dump);
    restored = new Pool({ connectionString: url.href });
    const key = "synthetic-encryption-key-".repeat(3);
    const sign = "independent-signing-key-".repeat(3);
    const current = readRecoveryLedger(await captureRecoveryLedger(restored, key, sign), key, sign);
    expect(current.sourceSyncRetirements).toEqual([]);
    const older = readRecoveryLedger(
      sealExport({ ...current, sourceSyncRetirements: undefined }, key, sign), key, sign,
    );
    await secureRestoredDatabase(restored, older);
    await secureRestoredDatabase(restored, current, undefined, true);
    const remaining = await restored.query(
      "SELECT count(*) AS n FROM resource_readers WHERE workspace_id=$1", [f.workspaceId],
    );
    expect(remaining.rows[0].n).toBe("0");
  } finally {
    await restored?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.end();
  }
}, 30_000);
