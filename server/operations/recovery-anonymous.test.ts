import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { fixture, adoptFixture } from "../test-support";
import { ControlledAudiences } from "../audiences/service";
import { effectiveAccess } from "../access/index";
import { assertDirectoryEventAdmission } from "../identity/directory-event-controls";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
  assertOperationalStartup,
  refreshRestoredLedger,
} from "./recovery";
import { bindExtractedContent } from "./recovery-files";
import {
  previewCurrentPolicyRelease,
  releaseCurrentPolicy,
  verifiedRestoreIdentity,
} from "./current-policy";
import { sealExport } from "./service";
import { runTestPgTool as run } from "./test-pg-tools";

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

test("revoked anonymous publication from an old backup stays denied after independently admissible publisher release", async () => {
  const f = await fixture();
  const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const extraction = await mkdtemp(
    join(await realpath(tmpdir()), "akh-verified-restore-"),
  );
  const content = join(extraction, "content");
  await mkdir(content, { mode: 0o700 });
  const originalFeatures = process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = JSON.stringify({
    sharing: true,
    anonymous: true,
  });
  const grantor = "akh_acl_grantor_" + randomUUID().replaceAll("-", ""),
    grantee = "akh_acl_grantee_" + randomUUID().replaceAll("-", "");
  let restored: Pool | undefined,
    created = false, rolesCreated = false;
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const issuer = "https://synthetic-publication.invalid",
      publisher = digest(issuer + "\0publisher"),
      reviewer = digest(issuer + "\0reviewer");
    for (const [principal, subject] of [
      [publisher, "publisher"],
      [reviewer, "reviewer"],
    ]) {
      await f.pool.query(
        "INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,$3)",
        [principal, issuer, subject],
      );
      await f.pool.query(
        "INSERT INTO memberships VALUES($1,$2,'reader') ON CONFLICT DO NOTHING",
        [f.workspaceId, principal],
      );
      await f.pool.query(
        "INSERT INTO resource_readers SELECT workspace_id,kind,id,$2 FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
        [f.workspaceId, principal],
      );
    }
    await f.pool.query(
      "INSERT INTO access_team_members(team_id,principal_id,role) SELECT namespace_id,$2,'owner' FROM access_spaces WHERE workspace_id=$1",
      [f.workspaceId, reviewer],
    );
    await f.pool.query(
      "INSERT INTO access_team_members(team_id,principal_id,role) SELECT namespace_id,$2,'member' FROM access_spaces WHERE workspace_id=$1",
      [f.workspaceId, publisher],
    );
    await f.pool.query(
      "INSERT INTO access_grants(id,workspace_id,principal_id,role) VALUES($1,$2,$3,'admin')",
      [randomUUID(), f.workspaceId, publisher],
    );
    await f.pool.query(
      "INSERT INTO access_reviewers(workspace_id,principal_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [f.workspaceId, reviewer],
    );
    await f.pool.query(
      "INSERT INTO feature_policies(workspace_id,feature,enabled,revision) VALUES($1,'anonymous',true,1)",
      [f.workspaceId],
    );
    await f.pool.query(
      "INSERT INTO access_source_policy(workspace_id,source_id,export_allowed) VALUES($1,'source-a',true) ON CONFLICT(workspace_id,source_id) DO UPDATE SET export_allowed=true",
      [f.workspaceId],
    );
    await f.pool.query(
      "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,$2,'source.register','source-a')",
      [f.workspaceId, publisher],
    );
    const audience = new ControlledAudiences(f.pool);
    const ctx = (principalId: string) => ({
      workspaceId: f.workspaceId,
      principalId,
      authorization: {
        verifiedIssuer: issuer,
        assertSession: async () => {},
        revalidate: async () => {},
      },
    });
    const publication = await audience.create(ctx(publisher), {
      pageId: "topic",
      version: 1,
      mode: "anonymous",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      title: "synthetic",
      text: "synthetic anonymous output",
    });
    await audience.disclose(ctx(publisher), publication.id, publication.hash);
    await audience.authorizeDisclosure(
      ctx(reviewer),
      publication.id,
      publication.hash,
    );
    await audience.review(ctx(reviewer), publication.id, publication.hash);
    await audience.publish(ctx(reviewer), publication.id, publication.hash);
    expect((await audience.read(f.workspaceId, publication.id)).text).toBe(
      "synthetic anonymous output",
    );
    const source = (
      await f.pool.query(
        "SELECT current_database() AS database,(SELECT system_identifier::text FROM pg_control_system()) AS system",
      )
    ).rows[0];
    const dump = run([
      "pg_dump",
      "-U",
      "knowledge",
      "-d",
      source.database,
      "-Fc",
    ]);
    await audience.revoke(ctx(publisher), publication.id);
    await expect(
      audience.read(f.workspaceId, publication.id),
    ).rejects.toThrow();
    const ledgerKey = "synthetic-ledger-encryption".repeat(4),
      ledgerSigning = "synthetic-ledger-signing".repeat(4),
      policyKey = "synthetic-policy-encryption".repeat(4),
      policySigning = "synthetic-policy-signing".repeat(4);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, ledgerKey, ledgerSigning),
      ledgerKey,
      ledgerSigning,
    );
    run(["createdb", "-U", "knowledge", database]);
    created = true;
    run(
      [
        "pg_restore",
        "-U",
        "knowledge",
        "--no-owner",
        "--exit-on-error",
        "-d",
        database,
      ],
      dump,
    );
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = "/" + database;
    restored = new Pool({ connectionString: url.href });
    await secureRestoredDatabase(
      restored,
      ledger,
      {
        backupId: "synthetic-publication-backup",
        database: source.database,
        systemIdentifier: source.system,
        databaseSha256: digest(dump),
      },
      false,
      true,
    );
    await bindExtractedContent(restored, content, new Map());
    // A valid 163 trigger in a separate private schema is also fenced on refresh.
    const privateSchema = "akh_refresh_" + randomUUID().replaceAll("-", "");
    await restored.query(`CREATE SCHEMA "${privateSchema}"`);
    const privateCanonical = (await restored.query("SELECT pg_get_functiondef('public.identity_recovery_revoke_override()'::regprocedure) AS sql")).rows[0].sql as string;
    const privateDefinition = privateCanonical.replace("public.identity_recovery_revoke_override()", `"${privateSchema}".identity_recovery_revoke_override()`);
    if (privateDefinition === privateCanonical) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
    await restored.query(privateDefinition);
    await restored.query(`REVOKE ALL ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() FROM PUBLIC`);
    const canonicalRedaction = (await restored.query("SELECT pg_get_functiondef('public.operations_privileged_product_redaction(text,tid,jsonb)'::regprocedure) AS sql")).rows[0].sql as string;
    const privateRedaction = canonicalRedaction.replace("public.operations_privileged_product_redaction(", `"${privateSchema}".operations_privileged_product_redaction(`);
    if (privateRedaction === canonicalRedaction) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
    await restored.query(privateRedaction);
    await restored.query(`REVOKE ALL ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) FROM PUBLIC`);
    // Explicit post-restore grants model a modified retained DB, not no-acl behavior.
    await f.pool.query(`CREATE ROLE "${grantor}" NOLOGIN`);
    await f.pool.query(`CREATE ROLE "${grantee}" NOLOGIN`);
    rolesCreated = true;
    await restored.query(`GRANT USAGE ON SCHEMA "${privateSchema}" TO "${grantor}","${grantee}"`);
    await restored.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() TO "${grantor}" WITH GRANT OPTION`);
    await restored.query(`SET ROLE "${grantor}"`);
    try {
      await restored.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() TO "${grantee}"`);
    } finally { await restored.query("RESET ROLE"); }
    await expect(refreshRestoredLedger(restored, ledger, content)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await restored.query(`REVOKE EXECUTE ON FUNCTION "${privateSchema}".identity_recovery_revoke_override() FROM "${grantor}" CASCADE`);
    await refreshRestoredLedger(restored, ledger, content);
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    const identity = await verifiedRestoreIdentity(restored),
      now = new Date().toISOString();
    const policy = {
      ...identity,
      version: 2,
      collectedAt: now,
      maxAgeMs: 900000,
      organization: {
        id: "synthetic-org",
        active: true,
        members: [publisher, reviewer],
      },
      operators: [publisher],
      principals: [
        {
          principalId: publisher,
          issuer,
          subject: "publisher",
          kind: "human",
          active: true,
          teamCreate: false,
        },
        {
          principalId: reviewer,
          issuer,
          subject: "reviewer",
          kind: "human",
          active: true,
          teamCreate: false,
        },
      ],
      teams: [
        {
          id: "recovered-team",
          slug: "recovered-team",
          name: "Recovered team",
          members: [
            { principalId: publisher, role: "owner", active: true },
            { principalId: reviewer, role: "member", active: true },
          ],
        },
      ],
      spaces: [
        {
          workspaceId: f.workspaceId,
          namespaceId: "recovered-team",
          kind: "team",
          slug: f.workspaceId,
          visibility: "private",
          owners: [publisher],
          grants: [{ principalId: reviewer, role: "maintain" }],
          reviewers: [
            { principalId: reviewer, qualified: true, qualifiedAt: now },
          ],
          minimumApprovals: 1,
          readers: [
            {
              kind: "source",
              id: "source-a",
              principalIds: [publisher, reviewer],
            },
            { kind: "page", id: "topic", principalIds: [publisher, reviewer] },
          ],
          sourceRules: [
            {
              sourceId: "source-a",
              localCopyAllowed: false,
              exportAllowed: true,
            },
          ],
        },
      ],
    };
    const config = {
      encrypted: sealExport(policy, policyKey, policySigning),
      key: policyKey,
      signingKey: policySigning,
      operatorId: publisher,
    };
    await restored.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) TO "${grantee}"`);
    await expect(previewCurrentPolicyRelease(restored, config)).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await restored.query(`REVOKE EXECUTE ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) FROM "${grantee}"`);
    const preview = await previewCurrentPolicyRelease(restored, config);
    await restored.query(`GRANT EXECUTE ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) TO "${grantee}"`);
    await expect(releaseCurrentPolicy(restored, { ...config, previewId: preview.id, previewHash: preview.previewHash, confirm: "RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY" })).rejects.toThrow("RECOVERY_FUNCTION_ACL_UNSAFE");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await restored.query(`REVOKE EXECUTE ON FUNCTION "${privateSchema}".operations_privileged_product_redaction(text,tid,jsonb) FROM "${grantee}"`);
    expect(
      await releaseCurrentPolicy(restored, {
        ...config,
        previewId: preview.id,
        previewHash: preview.previewHash,
        confirm: "RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY",
      }),
    ).toMatchObject({ released: true });
    await assertOperationalStartup(restored);
    const client = await restored.connect();
    try {
      await expect(
        assertDirectoryEventAdmission(client, publisher),
      ).resolves.toBeUndefined();
    } finally {
      client.release();
    }
    expect(
      (
        await effectiveAccess(restored, {
          workspaceId: f.workspaceId,
          principalId: publisher,
        })
      ).space.owner,
    ).toBe(true);
    const old = (
      await restored.query(
        "SELECT status,data FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, publication.id],
      )
    ).rows[0];
    expect(old.status).toBe("published");
    expect(old.data.draft.text).toBe("synthetic anonymous output");
    await expect(
      new ControlledAudiences(restored).read(f.workspaceId, publication.id),
    ).rejects.toThrow("STALE_VERSION");
  } finally {
    if (originalFeatures === undefined)
      delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    else process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = originalFeatures;
    await restored?.end();
    if (created) run(["dropdb", "-U", "knowledge", database]);
    if (rolesCreated) {
      await f.pool.query(`DROP ROLE "${grantee}"`);
      await f.pool.query(`DROP ROLE "${grantor}"`);
    }
    await f.pool.end();
    await rm(extraction, { recursive: true, force: true });
  }
}, 30000);
