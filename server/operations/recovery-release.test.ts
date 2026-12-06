import {mkdtemp, mkdir,rm,writeFile,realpath,readFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { assertDirectoryEventAdmission } from "../identity/directory-event-controls";
import { syncIdentity, effectiveAccess } from "../access/index";
import { ControlledAudiences } from "../audiences/service";
import {bindExtractedContent} from "./recovery-files";
import { test, expect } from "bun:test";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { generateKeyPairSync, sign, randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
import { fixture, adoptFixture, source } from "../test-support";
import { OidcAuth, sessionHash } from "../runtime/auth";
import { RuntimeService } from "../runtime/knowledge";
import { createRuntimeHandler } from "../runtime/http";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
  assertOperationalStartup,
  refreshRestoredLedger,
} from "./recovery";
import {
  previewCurrentPolicyRelease,
  releaseCurrentPolicy,
  verifiedRestoreIdentity,
} from "./current-policy";
import { sealExport } from "./service";
import { assertReleasedImportContext } from "./released-imports";
import { runTestPgTool as run } from "./test-pg-tools";
const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
async function isolatedRecoveryFixture() {
  const original = process.env.TEST_DATABASE_URL!;
  const control = new Pool({ connectionString: original }),
    name = "akh_ops_source_" + randomUUID().replaceAll("-", "");
  await control.query(`CREATE DATABASE ${name}`);
  const url = new URL(original);
  url.pathname = "/" + name;
  try {
    process.env.TEST_DATABASE_URL = url.href;
    const f = await fixture();
    return {
      f,
      cleanup: async () => {
        await control.query(`DROP DATABASE ${name}`);
        await control.end();
      },
    };
  } catch (e) {
    await control.query(`DROP DATABASE ${name}`);
    await control.end();
    throw e;
  } finally {
    process.env.TEST_DATABASE_URL = original;
  }
}

test("a current legal hold rejects signed deletion without redacting the restored source", async () => {
  const { f, cleanup } = await isolatedRecoveryFixture();
  const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  let restored: Pool | undefined;
  let created = false;
  try {
    const original = (await f.pool.query(
      "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2", [f.workspaceId,source.id],
    )).rows[0].data;
    const sourceDatabase = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
    const dump = run(["pg_dump","-U","knowledge","-d",sourceDatabase,"-Fc"]);
    await f.pool.query(
      "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,'approved-erasure','source',$2,'[]','[]',true,'owner')",
      [f.workspaceId,source.id],
    );
    await f.pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,active,placed_by) VALUES($1,'later-hold','source',$2,true,'owner')",
      [f.workspaceId,source.id],
    );
    const key = "synthetic-held-restore-key".repeat(4);
    const signing = "independent-held-restore-signing".repeat(4);
    const ledger = readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    run(["createdb","-U","knowledge",database]);
    created = true;
    run(["pg_restore","-U","knowledge","--no-owner","--exit-on-error","-d",database], dump);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = "/" + database;
    restored = new Pool({connectionString:url.href});
    await expect(secureRestoredDatabase(restored,ledger)).rejects.toThrow("LEGAL_HOLD_BLOCKS_RECOVERY_ERASURE");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("RESTORED_DATABASE_QUARANTINED_CURRENT_IDENTITY_IMPORT_REQUIRED");
    const retained = await restored.query(
      "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2", [f.workspaceId,source.id],
    );
    expect(retained.rows[0].data).toEqual(original);
  } finally {
    await restored?.end();
    if (created) run(["dropdb","-U","knowledge",database]);
    await f.pool.end();
    await cleanup();
  }
}, 30_000);

test("a current directory denial created after the backup survives signed recovery", async () => {
  const { f, cleanup } = await isolatedRecoveryFixture();
  const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  let restored: Pool | undefined, created = false;
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const issuer = "https://synthetic-idp.invalid", subject = "disabled-after-backup";
    const principal = digest(issuer + "\0" + subject);
    await f.pool.query("INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,$3)", [principal,issuer,subject]);
    const sourceDb = (await f.pool.query("SELECT current_database() AS name")).rows[0].name;
    const sourceSystem = (await f.pool.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;
    const dump = run(["pg_dump","-U","knowledge","-d",sourceDb,"-Fc"]);
    const space = (await f.pool.query("SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",[f.workspaceId])).rows[0];
    await f.pool.query("INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active) VALUES('newer-stream',$1,$2,'fixture','fixture-owner',true)", [f.workspaceId,space.namespace_id]);
    await f.pool.query("INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES('newer-stream',$1,$2,1,false,true)", [principal,subject]);
    const key = "synthetic-denial-key".repeat(4), signing = "synthetic-independent-signature".repeat(4);
    const ledger = readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    run(["createdb","-U","knowledge",name]); created = true;
    run(["pg_restore","-U","knowledge","--no-owner","--exit-on-error","-d",name],dump);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = "/" + name;
    restored = new Pool({connectionString:url.href});
    const backupIdentity = {backupId:"synthetic-backup",database:sourceDb,systemIdentifier:sourceSystem,databaseSha256:digest(dump)};
    await expect(secureRestoredDatabase(restored,{...ledger,version:2},backupIdentity)).rejects.toThrow("CURRENT_DIRECTORY_AUTHORITY_REQUIRED");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await secureRestoredDatabase(restored,ledger,backupIdentity);
    const db = await restored.connect();
    try { await expect(assertDirectoryEventAdmission(db,principal)).rejects.toThrow("UNAUTHENTICATED"); }
    finally { db.release(); }
  } finally {
    await restored?.end();
    if (created) run(["dropdb","-U","knowledge",name]);
    await f.pool.end(); await cleanup();
  }
}, 30000);

test("a signed positive provider attestation cannot clear a fence without a restorable event stream", async () => {
  const { f, cleanup } = await isolatedRecoveryFixture();
  const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const extraction = await mkdtemp(join(await realpath(tmpdir()),"akh-verified-restore-"));
  const content = join(extraction,"content");
  await mkdir(content,{mode:0o700});
  let restored: Pool | undefined, created = false;
  try {
    await adoptFixture(f.pool,f.workspaceId);
    const issuer="https://synthetic-reauthorization.invalid", owner=digest(issuer+"\0owner"), reviewer=digest(issuer+"\0reviewer");
    for (const [id,subject] of [[owner,"owner"],[reviewer,"reviewer"]])
      await f.pool.query("INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,$3)",[id,issuer,subject]);
    const sourceDb=(await f.pool.query("SELECT current_database() AS name")).rows[0].name;
    const sourceSystem=(await f.pool.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;
    const dump=run(["pg_dump","-U","knowledge","-d",sourceDb,"-Fc"]);
    const namespace=(await f.pool.query("SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",[f.workspaceId])).rows[0].namespace_id;
    await f.pool.query("INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active) VALUES('source-stream',$1,$2,'fixture','fixture-owner',true)",[f.workspaceId,namespace]);
    await f.pool.query("INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES('source-stream',$1,'owner',1,false,true)",[owner]);
    const key="reauthorization-fixture-key".repeat(4), signing="reauthorization-ledger-signing".repeat(4), policySigning="reauthorization-policy-signing".repeat(4);
    const signedNow=async()=>readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    run(["createdb","-U","knowledge",name]); created=true;
    run(["pg_restore","-U","knowledge","--no-owner","--exit-on-error","-d",name],dump);
    const url=new URL(process.env.TEST_DATABASE_URL!);url.pathname="/"+name;restored=new Pool({connectionString:url.href});
    await secureRestoredDatabase(restored,await signedNow(),{backupId:"synthetic-backup",database:sourceDb,systemIdentifier:sourceSystem,databaseSha256:digest(dump)},false,true);
    await bindExtractedContent(restored,content,new Map());
    const identity=await verifiedRestoreIdentity(restored);
    const workspaces=(await restored.query("SELECT id FROM workspaces ORDER BY id")).rows.map(row=>row.id);
    const makePolicy=()=>{ const observedAt = new Date().toISOString(); return {version:3,collectedAt:observedAt,maxAgeMs:900000,...identity,
      organization:{id:"synthetic-org",active:true,members:[owner,reviewer]},operators:[owner],
      principals:[{principalId:owner,issuer,subject:"owner",kind:"human",active:true,teamCreate:false},{principalId:reviewer,issuer,subject:"reviewer",kind:"human",active:true,teamCreate:false}],
      teams:[{id:"synthetic-team",slug:"synthetic-team",name:"Synthetic",members:[{principalId:owner,role:"owner",active:true},{principalId:reviewer,role:"member",active:true}]}],
      spaces:workspaces.map(workspaceId=>({workspaceId,namespaceId:"synthetic-team",kind:"team",slug:workspaceId,visibility:"private",owners:[owner],grants:[{principalId:reviewer,role:"maintain"}],reviewers:[{principalId:reviewer,qualified:true,qualifiedAt:new Date().toISOString()}],minimumApprovals:1,readers:[]})),
      directoryReauthorizations:[{principalId:owner,providerCheckedAt:observedAt,providerStatus:"active"}],
    }; };
    const request=async(policy:ReturnType<typeof makePolicy>, selectedSigning=policySigning)=>{
      const nonce = randomUUID(), inputPath=join(extraction,nonce+".json"), signedPath=join(extraction,nonce+".signed");
      await writeFile(inputPath,JSON.stringify(policy),{mode:0o600,flag:"wx"});
      const cliEnv={...process.env,DATABASE_URL:url.href,CURRENT_POLICY_ENCRYPTION_KEY:key,CURRENT_POLICY_SIGNING_KEY:selectedSigning,RECOVERY_OPERATOR_ID:owner,RECOVERY_RELEASE_CONFIRMATION:"RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY"};
      const cli=(args:string[])=>execFileSync(process.execPath,["scripts/k8s/operations-current-policy.mts",...args],{env:cliEnv,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
      cli(["sign",inputPath,signedPath]);
      const preview=JSON.parse(cli(["preview",signedPath]));
      return JSON.parse(cli(["release",signedPath,preview.id,preview.previewHash]));
    };
    await expect(request(makePolicy(),signing)).rejects.toThrow("RECOVERY_SIGNING_KEYS_MUST_DIFFER");
    await expect(request(makePolicy())).rejects.toThrow("DIRECTORY_REAUTHORIZATION_EVIDENCE_REQUIRED");
    await expect(syncIdentity(restored,{issuer,subject:"owner"})).rejects.toThrow("UNAUTHENTICATED");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await f.pool.query("UPDATE identity_event_subjects SET active=true,last_sequence=2 WHERE principal_id=$1",[owner]);
    await refreshRestoredLedger(restored,await signedNow(),content);
    const stale=makePolicy();stale.directoryReauthorizations[0].providerCheckedAt="2020-01-01T00:00:00.000Z";
    await expect(request(stale)).rejects.toThrow("DIRECTORY_REAUTHORIZATION_EVIDENCE_REQUIRED");
    await expect(request(makePolicy())).rejects.toThrow("DIRECTORY_RECOVERY_REAUTHORIZATION_UNSUPPORTED");
    await restored.query("UPDATE identity_recovery_fences SET reauthorized=true WHERE principal_id=$1",[owner]);
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await expect(syncIdentity(restored,{issuer,subject:"owner"})).rejects.toThrow("UNAUTHENTICATED");
  } finally {
    await restored?.end();if(created)run(["dropdb","-U","knowledge",name]);await f.pool.end();await cleanup();await rm(extraction,{recursive:true,force:true});
  }
},30000);

test("actual dump restore→signed current owner/qualified reviewer import→explicit release→actual NEW OIDC login only", async () => {
  if (
    !/^akh_[a-zA-Z0-9_]+$/.test(
      new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1),
    )
  )
    throw Error("ISOLATED_TEST_DATABASE_REQUIRED");
  const { f, cleanup } = await isolatedRecoveryFixture();
  const sourceDatabase = (
    await f.pool.query("SELECT current_database() AS name")
  ).rows[0].name;
  await adoptFixture(f.pool, f.workspaceId);
  const extraction=await mkdtemp(join(await realpath(tmpdir()),"akh-verified-restore-"));
  const content=join(extraction,"content"), retained=Buffer.from("owned recovery bytes "+f.workspaceId), sha=digest(retained);
  await mkdir(content,{mode:0o700});
  const old=Buffer.from("owned former attachment "+f.workspaceId), oldHash=digest(old);
  const manifest=new Map([[sha,retained.length],[oldHash,old.length]]);
  let restored: Pool | undefined,
    app: Server | undefined,
    provider: Server | undefined,
    created = false;
  const database = "akh_ops_restore_" + randomUUID().replaceAll("-", ""),
    key = "recovery-encryption".repeat(4),
    signing = "independent-current-policy".repeat(3);
  let issuer = "",
    nonce = "";
  const oldFeatures = process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = JSON.stringify({sharing:true,anonymous:true});
  try {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    provider = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/realm/.well-known/openid-configuration")
        return res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: issuer + "/authorize",
            token_endpoint: issuer + "/token",
            jwks_uri: issuer + "/jwks",
            userinfo_endpoint: issuer + "/userinfo",
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
      if (req.url === "/realm/jwks")
        return res.end(
          JSON.stringify({
            keys: [
              {
                ...publicKey.export({ format: "jwk" }),
                kid: "recovery",
                alg: "RS256",
                use: "sig",
              },
            ],
          }),
        );
      if (req.url === "/realm/userinfo")
        return res.end(
          JSON.stringify({ sub: "qualified-reviewer", groups: ["current-org"] }),
        );
      if (req.url === "/realm/token") {
        let body = "";
        for await (const b of req) body += b;
        const d = new URLSearchParams(body);
        if (d.get("code") !== "valid" || !d.get("code_verifier")) {
          res.writeHead(400);
          return res.end("{}");
        }
        const now = Math.floor(Date.now() / 1000),
          unsigned =
            Buffer.from(
              JSON.stringify({ alg: "RS256", kid: "recovery" }),
            ).toString("base64url") +
            "." +
            Buffer.from(
              JSON.stringify({
                iss: issuer,
                sub: "qualified-reviewer",
                aud: "knowledge-hub",
                iat: now,
                exp: now + 300,
                nonce,
              }),
            ).toString("base64url");
        return res.end(
          JSON.stringify({
            access_token: "new-live-token",
            token_type: "Bearer",
            expires_in: 300,
            id_token:
              unsigned +
              "." +
              sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString(
                "base64url",
              ),
          }),
        );
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise<void>((r) => provider!.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(provider.address() as { port: number }).port}/realm`;
    const owner = digest(issuer + "\0owner"),
      reviewer = digest(issuer + "\0qualified-reviewer");
    await f.pool.query(
      "INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,'owner')",
      [owner, issuer],
    );
    await f.pool.query("INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,'qualified-reviewer')",[reviewer,issuer]);
    await f.pool.query("INSERT INTO access_team_members(team_id,principal_id,role) SELECT namespace_id,$2,'member' FROM access_spaces WHERE workspace_id=$1",[f.workspaceId,owner]);
    await f.pool.query("INSERT INTO access_team_members(team_id,principal_id,role) SELECT namespace_id,$2,'owner' FROM access_spaces WHERE workspace_id=$1",[f.workspaceId,reviewer]);
    for (const [principal,role] of [[owner,'admin'],[reviewer,'maintain']]) {
      await f.pool.query("INSERT INTO memberships VALUES($1,$2,'reader') ON CONFLICT DO NOTHING",[f.workspaceId,principal]);
      await f.pool.query("INSERT INTO access_grants(id,workspace_id,principal_id,role) VALUES($1,$2,$3,$4)",[randomUUID(),f.workspaceId,principal,role]);
      await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,$2 FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",[f.workspaceId,principal]);
    }
    await f.pool.query("INSERT INTO access_reviewers(workspace_id,principal_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[f.workspaceId,reviewer]);
    await f.pool.query("INSERT INTO feature_policies(workspace_id,feature,enabled,revision) VALUES($1,'anonymous',true,1)",[f.workspaceId]);
    await f.pool.query("INSERT INTO access_source_policy(workspace_id,source_id,export_allowed) VALUES($1,'source-a',true) ON CONFLICT(workspace_id,source_id) DO UPDATE SET export_allowed=true",[f.workspaceId]);
    await f.pool.query("INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,$2,'source.register','source-a')",[f.workspaceId,owner]);
    const audience = new ControlledAudiences(f.pool);
    const audienceContext=(principalId:string)=>({workspaceId:f.workspaceId,principalId,authorization:{verifiedIssuer:issuer,assertSession:async()=>{},revalidate:async()=>{}}});
    const oldPublic=await audience.create(audienceContext(owner),{pageId:'topic',version:1,mode:'anonymous',expiresAt:new Date(Date.now()+3600000).toISOString(),title:'synthetic',text:'synthetic old publication'});
    await audience.disclose(audienceContext(owner),oldPublic.id,oldPublic.hash);
    await audience.authorizeDisclosure(audienceContext(reviewer),oldPublic.id,oldPublic.hash);
    await audience.review(audienceContext(reviewer),oldPublic.id,oldPublic.hash);
    await audience.publish(audienceContext(reviewer),oldPublic.id,oldPublic.hash);
    expect((await audience.read(f.workspaceId,oldPublic.id)).text).toBe('synthetic old publication');
    await f.pool.query("UPDATE workflow_audience_publications SET data=data || $3::jsonb WHERE workspace_id=$1 AND id=$2",[f.workspaceId,oldPublic.id,JSON.stringify({tokenHash:'synthetic-old-invitation'})]);
    await f.pool.query("INSERT INTO workflow_audience_sessions(workspace_id,id,page_id,publication_id,principal_id,kind,expires_at,data) VALUES($1,'synthetic-old-guest','topic',$2,'guest','session',now()+interval '1 hour','{}')",[f.workspaceId,oldPublic.id]);
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'source','source-a',$2) ON CONFLICT DO NOTHING",
      [f.workspaceId, owner],
    );
    await f.pool.query(
      "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,$3,'csrf','owner','old-token',now()+interval '1 hour')",
      [sessionHash("old-cookie"), f.workspaceId, owner],
    );
    if (
      !(await f.pool.query("SELECT to_regclass('public.imports') AS t")).rows[0]
        .t
    )
      await f.pool.query(
        execFileSync(
          "git",
          ["show", "origin/main:server/migrations/006-imports.sql"],
          { encoding: "utf8" },
        ),
      );
    await f.pool.query(
      "INSERT INTO imports(workspace_id,id,principal_id,title,selection,parsed,request_key,request_hash,status) VALUES($1,'retained-input',$2,'retained input','{}','{\"records\":[],\"warnings\":[]}',$3,$4,'ready')",
      [f.workspaceId, owner, randomUUID(), "a".repeat(64)],
    );
    await f.pool.query(
      "INSERT INTO access_credentials(id,hash,principal_id,workspace_id,actions,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 hour')",
      [
        randomUUID(),
        digest("old-secret"),
        owner,
        f.workspaceId,
        ["knowledge.read"],
      ],
    );
    await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'proof-sibling','source','source-a',$2,$3,'text/plain','fixture','clean','editor')",[f.workspaceId,sha,retained.length]);
    await f.pool.query("INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage,purge_size) VALUES($1,'attachment-version','slot/1/old',$2,'approved','editor',$3,$4)",[f.workspaceId,JSON.stringify([oldHash]),JSON.stringify([{kind:"source",id:"source-a"}]),old.length]);
    const dump = run(["pg_dump", "-U", "knowledge", "-d", sourceDatabase, "-Fc"]);
    await audience.revoke(audienceContext(owner),oldPublic.id);
    // Another subject becomes directory-managed only after this backup.
    const blocked = digest(issuer + "\0blocked-after-backup");
    await f.pool.query("INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,'blocked-after-backup')",[blocked,issuer]);
    await f.pool.query("INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active) SELECT 'post-backup-subject',$1,namespace_id,'synthetic',$2,true FROM access_spaces WHERE workspace_id=$1",[f.workspaceId,owner]);
    await f.pool.query("INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES('post-backup-subject',$1,'blocked-after-backup',1,true,true)",[blocked]);
    const ledger = readRecoveryLedger(
        await captureRecoveryLedger(f.pool, key, signing),
        key,
        signing,
      ),
      sourceSystem = (
        await f.pool.query(
          "SELECT system_identifier::text AS id FROM pg_control_system()",
        )
      ).rows[0].id;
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
    await expect(
      secureRestoredDatabase(restored, {
        ...ledger,
        version: 2,
        legalHolds: undefined,
      }),
    ).rejects.toThrow("CURRENT_LEGAL_HOLDS_REQUIRED");
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    expect(
      (await restored.query("SELECT count(*) FROM runtime_sessions")).rows[0]
        .count,
    ).toBe("0");
    await secureRestoredDatabase(restored, ledger, {
      backupId: "signed-backup-fixture",
      database: sourceDatabase,
      systemIdentifier: sourceSystem,
      databaseSha256: digest(dump),
    }, false, true);
    await expect(bindExtractedContent(restored,content,manifest)).rejects.toThrow("RESTORED_BLOB_MISSING");
    await writeFile(join(content,sha),retained);
    await writeFile(join(content,oldHash),old);
    await bindExtractedContent(restored,content,manifest);

    expect(
      Number(
        (await restored.query("SELECT count(*) FROM runtime_sessions")).rows[0]
          .count,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await restored.query(
            "SELECT count(*) FROM access_credentials WHERE NOT revoked",
          )
        ).rows[0].count,
      ),
    ).toBe(0);
    expect(
      Number(
        (await restored.query("SELECT count(*) FROM approvals")).rows[0].count,
      ),
    ).toBe(0);
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    const savedBefore = (
      await restored.query("SELECT count(*) FROM operations_recovery_acl")
    ).rows[0].count;
    await restored.query(
      "UPDATE operations_recovery_releases SET policy_hash='recovery-ledger:2020-01-01T00:00:00Z' WHERE id='restore-binding'",
    );
    await expect(verifiedRestoreIdentity(restored)).rejects.toThrow(
      "RECOVERY_LEDGER_STALE_REPLAY_REQUIRED",
    );
    await refreshRestoredLedger(restored, ledger);
    expect(
      (await restored.query("SELECT count(*) FROM operations_recovery_acl"))
        .rows[0].count,
    ).toBe(savedBefore);
    const identity = await verifiedRestoreIdentity(restored),
      spaces = (
        await restored.query("SELECT id FROM workspaces ORDER BY id")
      ).rows.map((r) => ({
        workspaceId: r.id,
        namespaceId: "recovery-current-team",
        kind: "team",
        slug: r.id,
        visibility: "private",
        owners: [owner],
        grants: [{ principalId: reviewer, role: "maintain" }],
        reviewers: [
          {
            principalId: reviewer,
            qualified: true,
            qualifiedAt: new Date().toISOString(),
          },
        ],
        minimumApprovals: 1,
        sourceRules: r.id === f.workspaceId ? [{sourceId:"source-a",localCopyAllowed:false,exportAllowed:true}] : [],
        readers:
          r.id === f.workspaceId
            ? [{ kind: "source", id: "source-a", principalIds: [owner,reviewer] },{kind:"page",id:"topic",principalIds:[owner,reviewer]}]
            : [],
      }));
    const policy = {
      version: 2,
      collectedAt: new Date().toISOString(),
      maxAgeMs: 900000,
      organization: {
        id: "current-org",
        active: true,
        members: [owner, reviewer],
      },
      ...identity,
      operators: [owner],
      principals: [
        {
          principalId: owner,
          issuer,
          subject: "owner",
          kind: "human",
          active: true,
          teamCreate: false,
        },
        {
          principalId: reviewer,
          issuer,
          subject: "qualified-reviewer",
          kind: "human",
          active: true,
          teamCreate: false,
        },
      ],
      teams: [
        {
          id: "recovery-current-team",
          slug: "recovery-current-team",
          name: "Current organization team",
          members: [
            { principalId: owner, role: "owner", active: true },
            { principalId: reviewer, role: "member", active: true },
          ],
        },
      ],
      spaces,
    };
    const policySigning = "independent-policy-signing".repeat(4), policyEncryption = "independent-policy-encryption".repeat(4);
    const sameKeyConfig = { encrypted:sealExport(policy,policyEncryption,signing), key:policyEncryption, signingKey:signing, operatorId:owner };
    // Recovery ledger and policy signed by the same actual key cannot be used
    // even if their encryption keys are distinct.
    await expect(previewCurrentPolicyRelease(restored, sameKeyConfig)).rejects.toThrow("RECOVERY_SIGNING_KEYS_MUST_DIFFER");
    const config = { encrypted:sealExport(policy,policyEncryption,policySigning), key:policyEncryption, signingKey:policySigning, operatorId:owner };
    const preview = await previewCurrentPolicyRelease(restored, config);
    await expect(releaseCurrentPolicy(restored,{...sameKeyConfig,previewId:preview.id,previewHash:preview.previewHash,confirm:"RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY"})).rejects.toThrow("RECOVERY_SIGNING_KEYS_MUST_DIFFER");
    expect(() => readRecoveryLedger(sealExport({...ledger,signingKeyId:"0".repeat(64)},key,signing),key,signing)).toThrow("RECOVERY_LEDGER_SIGNING_KEY_MISMATCH");
    const oldV3 = {...ledger}; delete oldV3.signingKeyId;
    expect(() => readRecoveryLedger(sealExport(oldV3,key,signing),key,signing)).toThrow("RECOVERY_LEDGER_SIGNING_KEY_MISMATCH");
    await expect(refreshRestoredLedger(restored,ledger,join(extraction,"other"))).rejects.toThrow("RESTORE_CONTENT_ROOT_MISMATCH");
    const releaseRequest={...config,previewId:preview.id,previewHash:preview.previewHash,confirm:"RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY"};
    await expect(releaseCurrentPolicy(restored,releaseRequest)).rejects.toThrow("RESTORE_CONTENT_BINDING_REQUIRED");
    await refreshRestoredLedger(restored,ledger,content);
    await writeFile(join(content,sha),Buffer.alloc(retained.length));
    await expect(releaseCurrentPolicy(restored,releaseRequest)).rejects.toThrow("BLOB_INTEGRITY_MISMATCH");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    await writeFile(join(content,sha),retained);
    expect(await readFile(join(content,sha))).toEqual(retained);
    await f.pool.query("UPDATE operations_erased_artifacts SET purge_completed=true WHERE workspace_id=$1 AND artifact_id='slot/1/old'",[f.workspaceId]);
    await f.pool.query("INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'late-file-hold','source','source-a','editor')",[f.workspaceId]);
    const signedNow=async()=>readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    await expect(refreshRestoredLedger(restored,await signedNow(),content)).rejects.toThrow("RESTORE_CONTENT_HELD");
    expect(await readFile(join(content,oldHash))).toEqual(old);
    const {checkRetainedBackup}=await import("../../scripts/k8s/operations-storage-graph.mjs");
    const writer=await restored.connect();
    try {await expect(checkRetainedBackup(writer,content)).rejects.toThrow("RESTORE_CONTENT_BINDING_REQUIRED");}
    finally {writer.release();}
    await expect(releaseCurrentPolicy(restored,releaseRequest)).rejects.toThrow("RESTORE_CONTENT_BINDING_REQUIRED");
    await f.pool.query("UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1 AND id='late-file-hold'",[f.workspaceId]);
    const afterHold=await signedNow();
    await refreshRestoredLedger(restored,afterHold,content);
    await expect(readFile(join(content,oldHash))).rejects.toMatchObject({code:"ENOENT"});
    await refreshRestoredLedger(restored,afterHold,content);
    expect(await readFile(join(content,sha))).toEqual(retained);
    const unusedPreview = await previewCurrentPolicyRelease(restored, config);
    await expect(
      releaseCurrentPolicy(restored, {
        ...config,
        previewId: preview.id,
        previewHash: "0".repeat(64),
        confirm: "RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY",
      }),
    ).rejects.toThrow();
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    expect(spaces.some((s) => s.workspaceId === f.workspaceId)).toBe(true);
    const outsider = digest(issuer + "\0outside-acl");
    const widened = {
      ...policy,
      organization:{...policy.organization,members:[...policy.organization.members,outsider]},
      principals:[...policy.principals,{principalId:outsider,issuer,subject:"outside-acl",kind:"human",active:true,teamCreate:false}],
      teams:policy.teams.map(team=>({...team,members:[...team.members,{principalId:outsider,role:"member",active:true}]})),
      spaces: spaces.map((s) =>
        s.workspaceId === f.workspaceId
          ? {
              ...s,
              readers: [
                { kind: "source", id: "source-a", principalIds: [outsider] },
              ],
            }
          : s,
      ),
    };
    await expect(
      previewCurrentPolicyRelease(restored, {
        ...config,
        encrypted: sealExport(widened, policyEncryption, policySigning),
      }),
    ).rejects.toThrow("RAW_ACL_WIDENING");
    expect(
      await releaseCurrentPolicy(restored, {
        ...config,
        previewId: preview.id,
        previewHash: preview.previewHash,
        confirm: "IMPORT_CURRENT_POLICY_KEEP_QUARANTINE",
        keepQuarantined: true,
      }),
    ).toMatchObject({ released: false, quarantined: true });
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    expect(
      (await restored.query("SELECT count(*) FROM resource_readers")).rows[0]
        .count,
    ).toBe("0");
    // A canonical active Owner who is fenced by retired directory authority
    // cannot perform any management action after quarantine is lifted.
    await restored.query(
      "INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active,recovery_blocked) VALUES('synthetic-restored-stream',$1,'recovery-current-team','fixture',$2,false,true)",
      [f.workspaceId, owner],
    );
    await restored.query(
      "INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES('synthetic-restored-stream',$1,'owner',1,true,true)",
      [owner],
    );
    await expect(releaseCurrentPolicy(restored, {
      ...config, previewId: preview.id, previewHash: preview.previewHash,
      confirm: "RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY",
    })).rejects.toThrow("CURRENT_ADMISSIBLE_OWNER_REQUIRED");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
    const reauthorizedAt = new Date().toISOString();
    const independentPolicy = {
      ...policy,
      version:3,
      collectedAt:reauthorizedAt,
      directoryReauthorizations:[],
      teams: policy.teams.map(team => ({...team, members: team.members.map(member =>
        member.principalId === reviewer ? {...member, role:"owner"} : member)})),
      spaces: policy.spaces.map(space => ({...space, owners:[owner, reviewer]})),
    };
    const independentConfig = {...config, encrypted:sealExport(independentPolicy,policyEncryption,policySigning)};
    const independentPreview = await previewCurrentPolicyRelease(restored,independentConfig);
    expect(await releaseCurrentPolicy(restored, {
      ...independentConfig, previewId:independentPreview.id, previewHash:independentPreview.previewHash,
      confirm:"RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY",
    })).toMatchObject({released:true,requiresNewSsoLogin:true});
    const admitted = await restored.connect();
    try {
      await expect(assertDirectoryEventAdmission(admitted,blocked)).rejects.toThrow("UNAUTHENTICATED");
      await expect(assertDirectoryEventAdmission(admitted,owner)).rejects.toThrow("UNAUTHENTICATED");
      await expect(assertDirectoryEventAdmission(admitted,reviewer)).resolves.toBeUndefined();
    } finally { admitted.release(); }
    await assertOperationalStartup(restored);
    expect((await restored.query("SELECT count(*) FROM workflow_audience_sessions WHERE workspace_id=$1",[f.workspaceId])).rows[0].count).toBe("0");
    const oldAudienceRow=(await restored.query("SELECT data FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",[f.workspaceId,oldPublic.id])).rows[0];
    expect(Object.hasOwn(oldAudienceRow.data,"tokenHash")).toBe(false);
    await expect(new ControlledAudiences(restored).read(f.workspaceId,oldPublic.id)).rejects.toThrow("UNAUTHENTICATED");
    const unauthenticatedGuard=await restored.connect();try{
    await expect(
      assertReleasedImportContext(
        unauthenticatedGuard,
        { workspaceId: f.workspaceId, principalId: owner },
        "retained-input",
      ),
    ).rejects.toThrow("AUTHORIZATION_REQUIRED");
    }finally{unauthenticatedGuard.release();}
    expect(
      (
        await restored.query(
          "SELECT count(*) FROM access_team_members WHERE principal_id='fixture-owner' AND active AND role='owner'",
        )
      ).rows[0].count,
    ).toBe("0");
    app = createServer();
    await new Promise<void>((r) => app!.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`,
      oldEnv = { ...process.env };
    let auth: OidcAuth;
    Object.assign(process.env, {
      APP_ORIGIN: origin,
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: "knowledge-hub",
      OIDC_CLIENT_SECRET: "fixture",
      OIDC_ALLOW_HTTP: "true",
      OIDC_GROUP_ROLES: JSON.stringify({ "current-org": "reader" }),
      WORKSPACE_ID: f.workspaceId,
      NODE_ENV: "test",
    });
    try {
      auth = await OidcAuth.create(restored);
    } finally {
      for (const k of Object.keys(process.env))
        if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    app.on(
      "request",
      createRuntimeHandler({
        pool: restored,
        service: new RuntimeService(restored),
        auth,
        origin,
        workspaceId: f.workspaceId,
      }),
    );
    expect(
      (
        await fetch(origin + "/api/v1/sources", {
          headers: { Cookie: "akh_session=old-cookie" },
        })
      ).status,
    ).toBe(401);
    expect((await restored.query("SELECT 1 FROM identity_directory_proofs WHERE principal_id=$1",[reviewer])).rowCount).toBe(0);
    const login = await fetch(origin + "/auth/login", { redirect: "manual" }),
      authorization = new URL(login.headers.get("location")!);
    nonce = authorization.searchParams.get("nonce")!;
    const callback = await fetch(
      origin +
        "/auth/callback?code=valid&state=" +
        authorization.searchParams.get("state"),
      {
        redirect: "manual",
        headers: { Cookie: login.headers.get("set-cookie")!.split(";")[0] },
      },
    );
    expect(callback.status).toBe(302);
    const cookie = callback.headers.get("set-cookie")!.split(";")[0];
    const authenticatedRequest = { headers: { cookie } } as IncomingMessage,
      authenticated = await auth.authenticate(authenticatedRequest);
    expect(authenticated).not.toBeNull();
    expect(authenticated!.principalId).toBe(reviewer);
    expect((await effectiveAccess(restored,{workspaceId:f.workspaceId,principalId:reviewer})).space.owner).toBe(true);
    // In one transaction verify the independently admitted Owner's live proof
    // and the original blocked Owner's unchanged recovered stream and fence.
    const identityCheck=await restored.connect();
    try {
      await identityCheck.query("BEGIN");
      const retainedStream=await identityCheck.query("SELECT c.active,c.recovery_blocked,s.principal_id FROM identity_event_connections c JOIN identity_event_subjects s ON s.connection_id=c.id WHERE c.id='synthetic-restored-stream' FOR SHARE OF c,s");
      expect(retainedStream.rows).toEqual([{active:false,recovery_blocked:true,principal_id:owner}]);
      const proof=await identityCheck.query("SELECT 1 FROM identity_directory_proofs WHERE principal_id=$1 AND issuer=$2 AND valid_until>clock_timestamp()",[reviewer,issuer]);
      expect(proof.rowCount).toBe(1);
      await expect(assertDirectoryEventAdmission(identityCheck,owner)).rejects.toThrow("UNAUTHENTICATED");
      await expect(assertDirectoryEventAdmission(identityCheck,reviewer)).resolves.toBeUndefined();
      await identityCheck.query("COMMIT");
    } catch(e) { await identityCheck.query("ROLLBACK"); throw e; }
    finally { identityCheck.release(); }
    const authenticatedGuard=await restored.connect();try{
    await assertReleasedImportContext(
      authenticatedGuard,
      {
        ...authenticated!,
        authorization: auth.requestGuard(authenticatedRequest, authenticated!),
      },
      "retained-input",
    );
    }finally{authenticatedGuard.release();}
    const read = await fetch(origin + "/api/v1/sources", {
      headers: { Cookie: cookie },
    });
    expect(read.status).toBe(200);
    expect((await read.json()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "source-a", content: source.content }),
      ]),
    );
    expect(
      (await restored.query("SELECT count(*) FROM runtime_sessions")).rows[0]
        .count,
    ).toBe("1");
    await expect(
      releaseCurrentPolicy(restored, {
        ...config,
        previewId: unusedPreview.id,
        previewHash: unusedPreview.previewHash,
        confirm: "RELEASE_VERIFIED_CURRENT_POLICY_NEW_SSO_ONLY",
      }),
    ).rejects.toThrow("RESTORE_NOT_QUARANTINED");
    expect(
      (await restored.query("SELECT count(*) FROM runtime_sessions")).rows[0]
        .count,
    ).toBe("1");
  } finally {
    if (oldFeatures === undefined) delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS; else process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = oldFeatures;
    if (app) await new Promise<void>((r) => app!.close(() => r()));
    if (provider) await new Promise<void>((r) => provider!.close(() => r()));
    await restored?.end();
    await rm(extraction,{recursive:true,force:true});
    await f.pool.end();
    if (created) run(["dropdb", "-U", "knowledge", database]);
    await cleanup();
  }
}, 120000);
