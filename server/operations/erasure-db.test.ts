import assert from "node:assert/strict";
import { test, expect, afterAll } from "bun:test";
import { Pool } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { fixture, adoptFixture, page } from "../test-support";
import { transaction } from "../database";
import { capturePublishedVersionMetadata, beginVersionMetadataChange } from "../workflows/versions/metadata";
import { authorizeInTransaction } from "../access/index";
import { OperationsService } from "./service";
import { previewErasure, executeErasure, replayProductErasure, hasVersionWorkflowData } from "./erasure";
import { operationsAuthorizer } from "./authorization";
import { recordModelUsage } from "../model-usage";
import { captureRecoveryLedger, readRecoveryLedger } from "./recovery";
import { handleCredentialRequest, pollDevice, startDevice } from "../agent-credentials";
import { QuestionsService } from "../questions/service";
import { RuntimeService } from "../runtime/knowledge";
const pools: Pool[] = [];
test("administrative audit metadata export is explicit opt-in, never reader escalation or raw-source export fallback", async () => {
  const f = await setup();
  const enabled = new OperationsService(
      f.pool,
      operationsAuthorizer(authorizeInTransaction, {
        adminAuditMetadataExport: true,
      }),
    ),
    disabled = new OperationsService(
      f.pool,
      operationsAuthorizer(authorizeInTransaction, {
        adminAuditMetadataExport: false,
      }),
    );
  await expect(disabled.auditRows(f.ctx)).rejects.toThrow(
    "ADMIN_AUDIT_EXPORT_POLICY_DISABLED",
  );
  await expect(enabled.auditRows(f.reader)).rejects.toThrow("FORBIDDEN");
  expect((await enabled.auditRows(f.ctx)).length).toBeGreaterThan(0);
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});
async function setup() {
  const f = await fixture();
  pools.push(f.pool);
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  return {
    ...f,
    ctx: { workspaceId: f.workspaceId, principalId: "fixture-owner" },
    s: new OperationsService(f.pool, authorizeInTransaction),
  };
}
test("workspace erasure redacts immutable version metadata", async () => {
  const f = await setup();
  await transaction(f.pool, f.workspaceId, async db => {
    await db.query("INSERT INTO versions VALUES($1,'topic',2,$2)", [f.workspaceId, {...page.versions[0], number: 2}]);
    await capturePublishedVersionMetadata(db, f.editor, "topic", 2);
  });
  const input = {scope: "workspace" as const};
  const preview = await previewErasure(f.s, f.ctx, input);
  expect((await executeErasure(f.s, f.ctx, {...input, previewHash: preview.previewHash, confirm: "ERASE_ENTIRE_WORKSPACE"})).status).toBe("completed");
  expect((await f.pool.query("SELECT 1 FROM version_metadata WHERE workspace_id=$1", [f.workspaceId])).rowCount).toBe(1);
});
test("workspace erasure redacts immutable metadata events", async () => {
  const f = await setup();
  await f.pool.query("INSERT INTO version_metadata_events(workspace_id,page_id,actor_id,reason,before_snapshot,after_snapshot) VALUES($1,'topic','editor','private reason',$2,$3)", [f.workspaceId, {title: "private before"}, {title: "private after"}]);
  const input = {scope: "workspace" as const};
  const preview = await previewErasure(f.s, f.ctx, input);
  expect((await executeErasure(f.s, f.ctx, {...input, previewHash: preview.previewHash, confirm: "ERASE_ENTIRE_WORKSPACE"})).status).toBe("completed");
  expect((await f.pool.query("SELECT 1 FROM version_metadata_events WHERE workspace_id=$1", [f.workspaceId])).rowCount).toBe(1);
});
test("stale workspace preview leaves no deletion fence or approval", async () => {
  const f = await setup(), input = {scope:"workspace" as const};
  const preview = await previewErasure(f.s,f.ctx,input);
  await f.pool.query("INSERT INTO version_metadata_events(workspace_id,page_id,actor_id,reason,before_snapshot,after_snapshot) VALUES($1,'topic','editor','new reason','{}','{}')",[f.workspaceId]);
  await expect(executeErasure(f.s,f.ctx,{...input,previewHash:preview.previewHash,confirm:"ERASE_ENTIRE_WORKSPACE"})).rejects.toThrow("ERASURE_PREVIEW_STALE");
  expect((await f.pool.query("SELECT 1 FROM operations_tombstones WHERE workspace_id=$1",[f.workspaceId])).rowCount).toBe(0);
  expect((await f.pool.query("SELECT status,error_code FROM operations_erasure_receipts WHERE workspace_id=$1",[f.workspaceId])).rows).toContainEqual({status:"failed",error_code:"ERASURE_PREVIEW_STALE"});
});
test("an existing blocked workspace receipt still fences question and agent writes", async () => {
  const f=await setup();
  await f.pool.query("INSERT INTO operations_erasure_receipts(workspace_id,id,preview_hash,scope,approved_by,status,counts,error_code) VALUES($1,$2,$3,'workspace','fixture-owner','blocked','{}','LEGAL_HOLD')",[f.workspaceId,randomUUID(),'a'.repeat(64)]);
  const questions=new QuestionsService(f.pool,{runtime:new RuntimeService(f.pool),authorize:authorizeInTransaction,runQuery:async()=>{throw Error('NOT_CONFIGURED');}});
  await expect(questions.createThread({...f.editor,authorization:{revalidate:async()=>{},assertSession:async()=>{}}})).rejects.toThrow("ERASURE_QUESTION_WRITES_FENCED");
  await expect(recordModelUsage({pool:f.pool,workspaceId:f.workspaceId,principalId:"editor"},{operation:"query",provider:"openai",backend:"external",model:"fixture",deploymentId:null,succeeded:true,latencyMs:1,inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null,costUsd:null,errorCode:null})).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");
  const old=process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED="true";
  try {await expect(handleCredentialRequest(f.pool,f.ctx,"POST","/api/v1/credentials/keys",{name:"fixture",scope:"read"},"http://localhost")).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");}
  finally {if(old===undefined)delete process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;else process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED=old;}
});
test("legal hold takes precedence over unsupported version preflight", async () => {
  const f=await setup();
  await f.pool.query("INSERT INTO version_metadata_events(workspace_id,page_id,actor_id,reason,before_snapshot,after_snapshot) VALUES($1,'topic','editor','reason','{}','{}')",[f.workspaceId]);
  await f.pool.query("INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'hold','workspace',$1,'fixture-owner')",[f.workspaceId]);
  const input={scope:"workspace" as const},preview=await previewErasure(f.s,f.ctx,input);
  expect(preview.legalHold).toBe(true);
  await expect(executeErasure(f.s,f.ctx,{...input,previewHash:preview.previewHash,confirm:"ERASE_ENTIRE_WORKSPACE"})).rejects.toThrow("LEGAL_HOLD");
  expect((await f.pool.query("SELECT status,error_code FROM operations_erasure_receipts WHERE workspace_id=$1",[f.workspaceId])).rows).toContainEqual({status:"blocked",error_code:"LEGAL_HOLD"});
});
test.each(["resource","workspace"] as const)("%s erasure rechecks metadata committed while waiting for the gate", async scope => {
  const f=await setup(), writer=await f.pool.connect();
  const input=scope==="resource"?{scope,resource:{kind:"source" as const,id:"source-a"}}:{scope};
  const preview=await previewErasure(f.s,f.ctx,input);
  let attempt:Promise<unknown>|undefined;
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT pg_advisory_xact_lock_shared(822025)");
    const pid=(await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await writer.query("INSERT INTO version_metadata_events(workspace_id,page_id,actor_id,reason,before_snapshot,after_snapshot) VALUES($1,'topic','editor','reason','{}','{}')",[f.workspaceId]);
    attempt=executeErasure(f.s,f.ctx,{...input,previewHash:preview.previewHash,confirm:scope==="resource"?"ERASE_PREVIEWED_RESOURCE_LINEAGE":"ERASE_ENTIRE_WORKSPACE"});
    const rejected= assert.rejects(attempt, /ERASURE_PREVIEW_STALE/);
    let blocked:number[]=[];
    for(let i=0;i<1000&&!blocked.length;i++) blocked=(await writer.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND $1=ANY(pg_blocking_pids(pid))",[pid])).rows.map(r=>r.pid);
    expect(blocked.length).toBeGreaterThan(0);
    await writer.query("COMMIT");
    await rejected;
    expect((await f.pool.query("SELECT status,error_code FROM operations_erasure_receipts WHERE workspace_id=$1",[f.workspaceId])).rows).toContainEqual({status:"failed",error_code:"ERASURE_PREVIEW_STALE"});
    expect((await f.pool.query("SELECT 1 FROM operations_tombstones WHERE workspace_id=$1",[f.workspaceId])).rowCount).toBe(0);
  } finally {await writer.query("ROLLBACK");writer.release();if(attempt)await attempt.catch(()=>{});}
});
test("unlineaged restore preview is reported and recovery replay fails closed", async () => {
  const a=await setup(), b=await setup();
  await a.pool.query("INSERT INTO version_restore_previews(workspace_id,principal_id,hash,payload,expires_at) VALUES($1,'editor','preview',$2,now()+interval '1 hour')",[a.workspaceId,{content:'protected'}]);
  const input={scope:'resource' as const,resource:{kind:'source' as const,id:'source-a'}};
  const preview=await previewErasure(a.s,a.ctx,input);
  expect(preview.unresolvedUnlineagedRows).toBeGreaterThan(0);
  const db=await a.pool.connect();
  try {await db.query('BEGIN');await expect(replayProductErasure(db,a.workspaceId,[input.resource])).rejects.toThrow('RECOVERY_ERASURE_INCOMPLETE');}
  finally {await db.query('ROLLBACK');db.release();}
  expect((await a.pool.query("SELECT payload FROM version_restore_previews WHERE workspace_id=$1",[a.workspaceId])).rows[0].payload.content).toBe('protected');
  expect((await previewErasure(b.s,b.ctx,input)).unresolvedUnlineagedRows).toBe(0);
});
test.each(["versions_decisions", "version_restore_plans", "version_restore_applications"])("%s records are redacted by workspace erasure", async table => {
  const f = await setup();
  await f.pool.query("INSERT INTO batches(workspace_id,id,data,hash) VALUES($1,'batch','{}','hash')", [f.workspaceId]);
  if (table === "versions_decisions") {
    await f.pool.query("INSERT INTO versions_decisions(id,workspace_id,original_batch_id,original_hash,actor_id,decision,selected_page_ids,reasons,attribution) VALUES($2,$1,'batch','hash','editor','reject',ARRAY['topic'], $3,$3)", [f.workspaceId, randomUUID(), {reason:"private"}]);
  } else {
    await f.pool.query("INSERT INTO version_restore_plans(workspace_id,batch_id,batch_hash,page_id,plan_hash,payload) VALUES($1,'batch','hash','topic','hash',$2)", [f.workspaceId, {content:"private"}]);
    if (table === "version_restore_applications") await f.pool.query("INSERT INTO version_restore_applications(workspace_id,batch_id,page_id,number,plan_hash,applied_by) VALUES($1,'batch','topic',1,'hash','editor')", [f.workspaceId]);
  }
  const input = {scope:"workspace" as const}, preview = await previewErasure(f.s, f.ctx, input);
  expect(preview.versionWorkflowDataUnsupported).toBe(false);
  expect((await executeErasure(f.s, f.ctx, {...input, previewHash:preview.previewHash, confirm:"ERASE_ENTIRE_WORKSPACE"})).status).toBe("completed");
  expect(JSON.stringify((await f.pool.query(`SELECT * FROM ${table} WHERE workspace_id=$1`,[f.workspaceId])).rows)).not.toContain("private");
});
test("each version workflow EXISTS independently detects its own real row", async () => {
  const f=await setup(), db=await f.pool.connect();
  const tables=["version_metadata","version_metadata_events","versions_decisions","version_restore_previews","version_restore_plans","version_restore_applications"];
  try {
    await db.query("INSERT INTO version_metadata(workspace_id,page_id,number,snapshot,snapshot_hash,anchors,actor_id) VALUES($1,'topic',1,'{}','hash','{}','editor')",[f.workspaceId]);
    await db.query("INSERT INTO version_metadata_events(workspace_id,page_id,actor_id,reason,before_snapshot,after_snapshot) VALUES($1,'topic','editor','reason','{}','{}')",[f.workspaceId]);
    await db.query("INSERT INTO batches(workspace_id,id,data,hash) VALUES($1,'batch','{}','hash')",[f.workspaceId]);
    await db.query("INSERT INTO versions_decisions(id,workspace_id,original_batch_id,original_hash,actor_id,decision,selected_page_ids,reasons,attribution) VALUES($2,$1,'batch','hash','editor','reject',ARRAY['topic'],'{}','{}')",[f.workspaceId,randomUUID()]);
    await db.query("INSERT INTO version_restore_previews(workspace_id,principal_id,hash,payload,expires_at) VALUES($1,'editor','preview','{}',now()+interval '1 hour')",[f.workspaceId]);
    await db.query("INSERT INTO version_restore_plans(workspace_id,batch_id,batch_hash,page_id,plan_hash,payload) VALUES($1,'batch','hash','topic','hash','{}')",[f.workspaceId]);
    await db.query("INSERT INTO version_restore_applications(workspace_id,batch_id,page_id,number,plan_hash,applied_by) VALUES($1,'batch','topic',1,'hash','editor')",[f.workspaceId]);
    for (const target of [...tables, "none"]) {
      let replaced=0;
      const proxy={query:(sql:string,values:unknown[])=>{
        for(const table of tables.filter(t=>t!==target)) {
          const part=`EXISTS(SELECT 1 FROM ${table} WHERE workspace_id=$1)`;
          expect(sql).toContain(part); sql=sql.replace(part,"($1::text IS NULL AND FALSE)"); replaced++;
        }
        return db.query(sql,values);
      }} as unknown as import("pg").PoolClient;
      expect(await hasVersionWorkflowData(proxy,f.workspaceId),target).toBe(target!=="none");
      expect(replaced).toBe(target==="none"?6:5);
    }
  } finally {db.release();}
});
test("trusted metadata change rejects callers without the mutation gate", async () => {
  const f=await setup(), db=await f.pool.connect();
  try {
    await db.query("BEGIN");
    await expect(beginVersionMetadataChange(db,f.editor,'topic')).rejects.toThrow("ERASURE_MUTATION_GATE_REQUIRED");
    await expect(capturePublishedVersionMetadata(db,f.editor,'topic',1)).rejects.toThrow("ERASURE_MUTATION_GATE_REQUIRED");
  } finally {await db.query("ROLLBACK");db.release();}
});
test("question copies follow resource lineage and preserve enum and identity", async () => {
  const a=await setup(), b=await setup();
  await a.pool.query("INSERT INTO question_threads(workspace_id,id,principal_id,revision) VALUES($1,'thread','editor',1)",[a.workspaceId]);
  await a.pool.query("INSERT INTO question_turns(workspace_id,thread_id,id,principal_id,ordinal,nonce,request_hash,question,mode,status,sealed) VALUES($1,'thread','turn','editor',1,'nonce','hash','private copied text','offline','pending',$2)",[a.workspaceId,{sourceIds:['source-a'],history:'private history'}]);
  await a.pool.query("INSERT INTO question_feedback(workspace_id,id,principal_id,nonce,request_hash,answer_id,answer_version,category,reason,evidence,input_envelope) VALUES($1,'feedback','editor','nonce','hash','answer',1,'incorrect','private reason',$2,$3)",[a.workspaceId,{text:'private evidence'},{sourceIds:['source-a']}]);
  const input={scope:'resource' as const,resource:{kind:'source' as const,id:'source-a'}};
  const preview=await previewErasure(a.s,a.ctx,input);
  expect(preview.questionDataUnsupported).toBe(false);
  await executeErasure(a.s,a.ctx,{...input,previewHash:preview.previewHash,confirm:'ERASE_PREVIEWED_RESOURCE_LINEAGE'});
  expect((await a.pool.query("SELECT id,principal_id,question,mode FROM question_turns WHERE workspace_id=$1",[a.workspaceId])).rows[0]).toEqual({id:'turn',principal_id:'editor',question:'[법정 삭제]',mode:'offline'});
  expect((await a.pool.query("SELECT category,reason FROM question_feedback WHERE workspace_id=$1",[a.workspaceId])).rows[0]).toEqual({category:'incorrect',reason:'[법정 삭제]'});
  const other=await previewErasure(b.s,b.ctx,input); expect((await executeErasure(b.s,b.ctx,{...input,previewHash:other.previewHash,confirm:'ERASE_PREVIEWED_RESOURCE_LINEAGE'})).status).toBe('completed');
});
test("question writes wait for erasure and fail closed after its tombstone", async () => {
  const f=await setup(), db=await f.pool.connect();
  const service = new QuestionsService(f.pool,{runtime:new RuntimeService(f.pool),authorize:authorizeInTransaction,runQuery:async()=>{throw Error('NOT_CONFIGURED');}});
  const ctx={...f.editor,authorization:{revalidate:async()=>{},assertSession:async()=>{}}};
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(822025)');
    await db.query("INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,$2,'source','source-a','[]','[]',true,'fixture-owner')",[f.workspaceId,randomUUID()]);
    const pending=service.createThread(ctx);
    const assertion= assert.rejects(pending, /ERASURE_QUESTION_WRITES_FENCED/);
    let waiting=0;
    for(let i=0;i<1000 && !waiting;i++) waiting=(await db.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND objid=822025 AND mode='ShareLock' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;
    expect(waiting).toBeGreaterThan(0);
    await db.query('COMMIT');
    await assertion;
    expect((await f.pool.query('SELECT 1 FROM question_threads WHERE workspace_id=$1',[f.workspaceId])).rowCount).toBe(0);
  } finally { await db.query('ROLLBACK'); db.release(); }
});
test("restored question turns and feedback cannot be written after workspace erasure", async () => {
  const f = await setup();
  const ctx = {...f.editor,authorization:{revalidate:async()=>{},assertSession:async()=>{}}};
  const service = new QuestionsService(f.pool,{runtime:new RuntimeService(f.pool),authorize:authorizeInTransaction,runQuery:async()=>{throw Error('NOT_CONFIGURED');}});
  const thread=await service.createThread(ctx);
  const turn=await service.acceptTurn(ctx,thread.id,{expectedRevision:0,nonce:'old',question:'old',mode:'offline'});
  let submitted=false;
  service.setSubmit(async()=>{submitted=true;return {id:'job',status:'queued'};});
  await f.pool.query("INSERT INTO operations_erasure_receipts(workspace_id,id,preview_hash,scope,approved_by,status,counts) VALUES($1,$2,$3,'workspace','fixture-owner','completed','{}')",[f.workspaceId,randomUUID(),'a'.repeat(64)]);
  await expect(service.acceptTurn(ctx,thread.id,{expectedRevision:1,nonce:'new',question:'new',mode:'offline'})).rejects.toThrow('ERASURE_QUESTION_WRITES_FENCED');
  await expect(service.resumeTurn(ctx,thread.id,turn.turnId)).rejects.toThrow('ERASURE_QUESTION_WRITES_FENCED');
  await expect(service.reportFeedback(ctx,{answerId:'answer',version:1,nonce:'feedback',category:'incorrect',reason:'text'})).rejects.toThrow('ERASURE_QUESTION_WRITES_FENCED');
  expect(submitted).toBe(false);
  expect((await f.pool.query('SELECT count(*)::int AS n FROM question_turns WHERE workspace_id=$1',[f.workspaceId])).rows[0].n).toBe(1);
  expect((await f.pool.query('SELECT 1 FROM question_feedback WHERE workspace_id=$1',[f.workspaceId])).rowCount).toBe(0);
});
test("credential request inventory follows its key workspace without mixing another workspace", async () => {
  const a = await setup(), b = await setup();
  for (const f of [a, b]) {
    const key = randomUUID();
    await f.pool.query(
      "INSERT INTO agent_api_keys(id,workspace_id,principal_id,name,token_hash,suffix,scope,expires_at) VALUES($1,$2,'editor','fixture',$3,'test','read',now()+interval '1 day')",
      [key, f.workspaceId, randomUUID()],
    );
    await f.pool.query("INSERT INTO agent_key_requests(key_id,route) VALUES($1,'/api/v1/pages')", [key]);
  }
  const aPreview = await previewErasure(a.s, a.ctx, { scope: "workspace" });
  const bPreview = await previewErasure(b.s, b.ctx, { scope: "workspace" });
  expect(aPreview.counts.agent_key_requests).toBe(1);
  expect(bPreview.counts.agent_key_requests).toBe(1);
});
test("unlineaged agent usage blocks resource erasure, while workspace erasure redacts it", async () => {
  const a = await setup(), b = await setup();
  const preview = await previewErasure(a.s, a.ctx, {scope: "resource", resource: {kind: "source", id: "source-a"}});
  await a.pool.query("INSERT INTO model_usage_events(workspace_id,principal_id,operation,provider,backend,model,succeeded,latency_ms) VALUES($1,'editor','query','openai','external','fixture',true,1)", [a.workspaceId]);
  const input = {scope: "resource" as const, resource: {kind: "source" as const, id: "source-a"}};
  const current = await previewErasure(a.s, a.ctx, input);
  await expect(executeErasure(a.s, a.ctx, {...input, previewHash: current.previewHash, confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE"})).rejects.toThrow("ERASURE_AGENT_DATA_UNSUPPORTED");
  const workspace = await previewErasure(a.s, a.ctx, {scope: "workspace"});
  expect((await executeErasure(a.s, a.ctx, {scope: "workspace", previewHash: workspace.previewHash, confirm: "ERASE_ENTIRE_WORKSPACE"})).status).toBe("completed");
  const client = await a.pool.connect();
  try {
    await client.query("BEGIN");
    await expect(replayProductErasure(client, a.workspaceId, [input.resource])).rejects.toThrow("ERASURE_AGENT_DATA_UNSUPPORTED");
    await client.query("ROLLBACK");
  } finally { client.release(); }
  expect((await a.pool.query("SELECT data FROM sources WHERE workspace_id=$1 AND id='source-a'", [a.workspaceId])).rowCount).toBe(1);
  expect((await a.pool.query("SELECT model FROM model_usage_events WHERE workspace_id=$1", [a.workspaceId])).rows[0].model).toBe("[법정 삭제]");
  expect((await previewErasure(b.s, b.ctx, input)).previewHash).toBeTruthy();
  expect(preview.previewHash).toBeTruthy();
});
test("completed resource erasure fences later credential issuance and model usage", async () => {
  const f = await setup();
  const input = {scope: "resource" as const, resource: {kind: "source" as const, id: "source-a"}};
  const preview = await previewErasure(f.s, f.ctx, input);
  await executeErasure(f.s, f.ctx, {...input, previewHash: preview.previewHash, confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE"});
  const old = process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;
  process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED = "true";
  try {
    await expect(handleCredentialRequest(f.pool, f.ctx, "POST", "/api/v1/credentials/keys", {name:"fixture",scope:"read"}, "http://localhost")).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");
    await expect(recordModelUsage({pool:f.pool,workspaceId:f.workspaceId,principalId:"editor"}, {operation:"query",provider:"openai",backend:"external",model:"fixture",deploymentId:null,succeeded:true,latencyMs:1,inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null,costUsd:null,errorCode:null})).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");
  } finally {
    if (old === undefined) delete process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;
    else process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED = old;
  }
});
test("recovery replay aborts instead of releasing unresolved unlineaged content", async () => {
  const f = await setup();
  await f.pool.query("INSERT INTO workflow_preferences(workspace_id,principal_id,revision,data) VALUES($1,'editor',1,$2)", [f.workspaceId, {content:"fixture unlineaged"}]);
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await expect(replayProductErasure(db, f.workspaceId, [{kind:"source",id:"source-a"}])).rejects.toThrow("RECOVERY_ERASURE_INCOMPLETE");
  } finally { await db.query("ROLLBACK"); db.release(); }
  expect((await f.pool.query("SELECT data FROM workflow_preferences WHERE workspace_id=$1 AND principal_id='editor'",[f.workspaceId])).rows[0].data.content).toBe("fixture unlineaged");
});

test("exclusive erasure gate fences concurrent key and usage writes after tombstone commit", async () => {
  const f = await setup(), db = await f.pool.connect();
  const old = process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;
  process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED = "true";
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(822025)");
    await db.query("INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,$2,'source','source-a','[]','[]',true,'fixture-owner')",[f.workspaceId,randomUUID()]);
    const key = handleCredentialRequest(f.pool, f.ctx, "POST", "/api/v1/credentials/keys", {name:"fixture",scope:"read"}, "http://localhost");
    const usage = recordModelUsage({pool:f.pool,workspaceId:f.workspaceId,principalId:"editor"}, {operation:"query",provider:"openai",backend:"external",model:"fixture",deploymentId:null,succeeded:true,latencyMs:1,inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null,costUsd:null,errorCode:null});
    const assertions = Promise.all([
      expect(key).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED"),
      expect(usage).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED"),
    ]);
    let waiting = 0;
    for (let i=0; i<1000 && waiting<2; i++) {
      waiting = (await db.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND objid=822025 AND mode='ShareLock' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;
    }
    expect(waiting).toBeGreaterThanOrEqual(2);
    await db.query("COMMIT");
    await assertions;
    expect((await f.pool.query("SELECT count(*)::int AS n FROM agent_api_keys WHERE workspace_id=$1",[f.workspaceId])).rows[0].n).toBe(0);
    expect((await f.pool.query("SELECT count(*)::int AS n FROM model_usage_events WHERE workspace_id=$1",[f.workspaceId])).rows[0].n).toBe(0);
  } finally {
    await db.query("ROLLBACK"); db.release();
    if (old === undefined) delete process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;
    else process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED = old;
  }
});
test("credential rows and resource-bearing routes block erasure without changing either workspace", async () => {
  const a = await setup(), b = await setup(), key = randomUUID();
  await a.pool.query("INSERT INTO agent_api_keys(id,workspace_id,principal_id,name,token_hash,suffix,scope,expires_at) VALUES($1,$2,'editor','fixture',$3,'test','read',now()+interval '1 day')",[key,a.workspaceId,randomUUID()]);
  await a.pool.query("INSERT INTO agent_key_requests(key_id,route) VALUES($1,'/api/v1/pages/topic')",[key]);
  const input = {scope:"resource" as const,resource:{kind:"page" as const,id:"topic"}};
  const preview = await previewErasure(a.s,a.ctx,input);
  await expect(executeErasure(a.s,a.ctx,{...input,previewHash:preview.previewHash,confirm:"ERASE_PREVIEWED_RESOURCE_LINEAGE"})).rejects.toThrow("ERASURE_AGENT_DATA_UNSUPPORTED");
  expect((await a.pool.query("SELECT route FROM agent_key_requests WHERE key_id=$1",[key])).rows[0].route).toBe("/api/v1/pages/topic");
  const other = await previewErasure(b.s,b.ctx,input);
  await executeErasure(b.s,b.ctx,{...input,previewHash:other.previewHash,confirm:"ERASE_PREVIEWED_RESOURCE_LINEAGE"});
  expect((await a.pool.query("SELECT revoked_at FROM agent_api_keys WHERE id=$1",[key])).rows[0].revoked_at).toBeNull();
  const db = await a.pool.connect();
  try { await db.query("BEGIN"); await replayProductErasure(db,a.workspaceId,[],true); expect((await db.query("SELECT revoked_at FROM agent_api_keys WHERE id=$1",[key])).rows[0].revoked_at).not.toBeNull(); }
  finally { await db.query("ROLLBACK"); db.release(); }
});
test("restored device grant cannot issue credentials after an erasure tombstone", async () => {
  const f=await setup(), clientId=randomUUID(), deviceCode="A".repeat(43);
  await f.pool.query("INSERT INTO agent_device_clients(id,workspace_id,principal_id,name) VALUES($1,$2,'editor','fixture')",[clientId,f.workspaceId]);
  await f.pool.query("INSERT INTO agent_device_grants(id,client_id,workspace_id,device_hash,user_code,requested_scope,status,approved_by,expires_at) VALUES($1,$2,$3,$4,'ABCDEFGH','read','approved','editor',now()+interval '5 minutes')",[randomUUID(),clientId,f.workspaceId,createHash("sha256").update(deviceCode).digest("hex")]);
  await f.pool.query("INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,$2,'source','source-a','[]','[]',true,'fixture-owner')",[f.workspaceId,randomUUID()]);
  const old=process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED;
  process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED="true";
  try {
    await expect(startDevice(f.pool,{clientId,scope:"read"},"http://localhost")).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");
    await expect(pollDevice(f.pool,{deviceCode})).rejects.toThrow("ERASURE_AGENT_WRITES_FENCED");
    expect((await f.pool.query("SELECT count(*)::int AS n FROM agent_api_keys WHERE workspace_id=$1",[f.workspaceId])).rows[0].n).toBe(0);
  } finally { if(old===undefined)delete process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED; else process.env.AGENT_KNOWLEDGE_HUB_AGENT_CREDENTIALS_ENABLED=old; }
});
test("actual append-only refinement/draft/answer copies are erased by approved transitive lineage, roots/receipts persist", async () => {
  const f = await setup(),
    secret = "LEGAL_SECRET_72819";
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1",
    [f.workspaceId, secret],
  );
  await f.pool.query(
    "UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1",
    [f.workspaceId, secret],
  );
  await f.pool.query(
    "INSERT INTO workflow_drafts(workspace_id,owner_id,id,revision,data) VALUES($1,'editor','derived-draft',1,$2)",
    [f.workspaceId, { pageId: "topic", content: secret }],
  );
  await f.pool.query(
    "INSERT INTO refinement_claims(workspace_id,id,data) VALUES($1,'derived-claim',$2)",
    [
      f.workspaceId,
      { id: "derived-claim", sourceIds: ["source-a"], claim: secret },
    ],
  );
  await expect(
    f.pool.query(
      "UPDATE refinement_claims SET data='{}' WHERE workspace_id=$1",
      [f.workspaceId],
    ),
  ).rejects.toThrow();
  const request = {
      scope: "resource",
      resource: { kind: "source", id: "source-a" },
    },
    preview = await previewErasure(f.s, f.ctx, request);
  expect(preview.counts.refinement_claims).toBe(1);
  expect(preview.counts.workflow_drafts).toBe(1);
  await expect(
    executeErasure(f.s, f.editor, {
      ...request,
      previewHash: preview.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow();
  const result = await executeErasure(f.s, f.ctx, {
    ...request,
    previewHash: preview.previewHash,
    confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
  });
  expect(["completed", "blocked"]).toContain(result.status);
  expect(result.allCopiesErased).toBe(false);
  for (const table of [
    "sources",
    "versions",
    "workflow_drafts",
    "refinement_claims",
  ])
    expect(
      JSON.stringify(
        (
          await f.pool.query(
            `SELECT to_jsonb(t) AS row FROM ${table} t WHERE workspace_id=$1`,
            [f.workspaceId],
          )
        ).rows,
      ),
    ).not.toContain(secret);
  await expect(
    f.pool.query(
      "UPDATE refinement_claims SET data='{}' WHERE workspace_id=$1",
      [f.workspaceId],
    ),
  ).rejects.toThrow();
  expect(
    (
      await f.pool.query(
        "SELECT status,counts FROM operations_erasure_receipts WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rowCount,
  ).toBeGreaterThan(0);
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM operations_audit_chain WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).not.toBe("0");
});
test("legal hold and stale preview block writes; separate explicit workspace Owner preview required", async () => {
  const f = await setup(),
    request = {
      scope: "resource",
      resource: { kind: "source", id: "source-a" },
    };
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'hold','page','topic','fixture-owner')",
    [f.workspaceId],
  );
  const held = await previewErasure(f.s, f.ctx, request);
  expect(held.legalHold).toBe(true);
  await expect(
    executeErasure(f.s, f.ctx, {
      ...request,
      previewHash: held.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow("LEGAL_HOLD");
  await f.pool.query(
    "UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1",
    [f.workspaceId],
  );
  const p = await previewErasure(f.s, f.ctx, request);
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{content}','\"changed\"') WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await expect(
    executeErasure(f.s, f.ctx, {
      ...request,
      previewHash: p.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow("ERASURE_PREVIEW_STALE");
  const all = await previewErasure(f.s, f.ctx, { scope: "workspace" });
  await expect(
    executeErasure(f.s, f.ctx, {
      scope: "workspace",
      previewHash: all.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    }),
  ).rejects.toThrow("ERASURE_CONFIRMATION_REQUIRED");
  expect(
    (
      await executeErasure(f.s, f.ctx, {
        scope: "workspace",
        previewHash: all.previewHash,
        confirm: "ERASE_ENTIRE_WORKSPACE",
      })
    ).status,
  ).toBe("completed");
});

test('workspace erasure and signed replay retire legacy and collector authority', async () => {
 const f=await setup();
 await f.pool.query("INSERT INTO legacy_compat_memberships(workspace_id,principal_id,role,subject) VALUES($1,'editor','editor','synthetic-editor')",[f.workspaceId]);
 await f.pool.query("INSERT INTO storage_collector_connections(workspace_id,id,principal_id,configuration_hash) VALUES($1,'host','editor',$2)",[f.workspaceId,'a'.repeat(64)]);
 const input={scope:'workspace' as const},preview=await previewErasure(f.s,f.ctx,input);
 expect((await executeErasure(f.s,f.ctx,{...input,previewHash:preview.previewHash,confirm:'ERASE_ENTIRE_WORKSPACE'})).status).toBe('completed');
 expect((await f.pool.query("SELECT revoked FROM legacy_compat_memberships WHERE workspace_id=$1",[f.workspaceId])).rows[0].revoked).toBe(true);
 expect((await f.pool.query("SELECT active FROM storage_collector_connections WHERE workspace_id=$1",[f.workspaceId])).rows[0].active).toBe(false);
 const db=await f.pool.connect(); try {
  await db.query('BEGIN');
  await db.query("UPDATE legacy_compat_memberships SET revoked=false WHERE workspace_id=$1",[f.workspaceId]);
  await db.query("UPDATE storage_collector_connections SET active=true WHERE workspace_id=$1",[f.workspaceId]);
  await replayProductErasure(db,f.workspaceId,[],true);
  expect((await db.query("SELECT revoked FROM legacy_compat_memberships WHERE workspace_id=$1",[f.workspaceId])).rows[0].revoked).toBe(true);
  expect((await db.query("SELECT active FROM storage_collector_connections WHERE workspace_id=$1",[f.workspaceId])).rows[0].active).toBe(false);
 } finally {await db.query('ROLLBACK');db.release();}
});

test('restored pre-adoption legacy identity cannot regain source-write authority after workspace erasure replay', async () => {
 const f=await fixture();pools.push(f.pool);
 const issuer='https://legacy.example.test', subject='recovered-editor', principalId=createHash('sha256').update(issuer+'\0'+subject).digest('hex'), session='a'.repeat(64);
 await f.pool.query("INSERT INTO access_principals(id,issuer,subject) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",[principalId,issuer,subject]);
 await f.pool.query("INSERT INTO memberships VALUES($1,$2,'editor')",[f.workspaceId,principalId]);
 await f.pool.query("INSERT INTO legacy_compat_memberships(workspace_id,principal_id,role,subject) VALUES($1,$2,'editor',$3)",[f.workspaceId,principalId,subject]);
 await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at,legacy_role_ceiling,legacy_verified_at) VALUES($1,$2,$3,'csrf',$4,'token',now()+interval '1 hour','editor',now())",[session,f.workspaceId,principalId,subject]);
 await f.pool.query('INSERT INTO identity_session_activity(session_id) VALUES($1) ON CONFLICT DO NOTHING',[session]);
 const ctx={workspaceId:f.workspaceId,principalId,authorization:{sessionId:session,revalidate:async()=>{},assertSession:async()=>{}}};
 const {effectiveAccess}=await import('../access/index');
 expect((await effectiveAccess(f.pool,ctx)).capabilities).toContain('source.create');
 const db=await f.pool.connect();try{await db.query('BEGIN');await replayProductErasure(db,f.workspaceId,[],true);await db.query('COMMIT');}finally{db.release();}
 const {mkdtemp,rm,realpath}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {StorageService}=await import('../storage/service'),{FileBlobStore}=await import('../storage/content');
 const root=await realpath(await mkdtemp(join(tmpdir(),'erasure-legacy-')));
 try {
  const storage=new StorageService(f.pool,new FileBlobStore(root),authorizeInTransaction);
  let observed='success'; try {await storage.ingestText(ctx,{title:'new',content:'new',project:'test',tool:'manual'});} catch(e) {observed=e instanceof Error ? e.message : String(e);}
  expect(observed).toBe('NOT_FOUND');
 } finally {await rm(root,{recursive:true,force:true});}
});
