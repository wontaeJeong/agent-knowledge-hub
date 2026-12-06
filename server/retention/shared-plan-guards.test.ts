import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { runTestPgTool } from "../operations/test-pg-tools";
import { assertOperationalStartup, captureRecoveryLedger, readRecoveryLedger, secureRestoredDatabase } from "../operations/recovery";
import * as Y from "yjs";
import { fixture, adoptFixture, source } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { RuntimeService } from "../runtime/knowledge";
import { WorkflowService } from "../workflows/service";
import { handleWorkflowRoute } from "../workflows/http";
import { ContentRetentionService } from "./service";
import { transaction } from "../database";
import type { Context } from "../service";
import { sharedRetentionEvidence } from "../workflows/realtime/retention-evidence";
import { sharedAttachmentParents } from "../workflows/realtime/attachment-references";
let f: Awaited<ReturnType<typeof fixture>>, workflows:WorkflowService, service:ContentRetentionService;
let editor:Context, owner:Context, reviewer:Context;
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
async function session(principalId:string):Promise<Context>{
 const sessionId=`${f.workspaceId}-${principalId}`;
 await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour',$3,'fixture')",[sessionId,f.workspaceId,principalId]);
 return {workspaceId:f.workspaceId,principalId,authorization:{sessionId,revalidate:async()=>{},assertSession:async db=>{
   if(!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND workspace_id=$2 AND principal_id=$3 AND expires_at>now()",[sessionId,f.workspaceId,principalId])).rowCount)throw Error("UNAUTHENTICATED");
 }}};
}
async function call(ctx:Context,path:string,body:unknown={}) {
 let result:any;
 const handled=await handleWorkflowRoute({method:"POST",path:"/api/v1/workflows"+path,body,ctx,send:(_status,data)=>{result=data;}},workflows);
 expect(handled).toBe(true);return result;
}
beforeEach(async()=>{
 f=await fixture();await adoptFixture(f.pool,f.workspaceId);
 workflows=new WorkflowService(f.pool,new RuntimeService(f.pool),authorizeInTransaction);
 service=new ContentRetentionService(f.pool,authorizeInTransaction);
 editor=await session("editor");owner=await session("fixture-owner");reviewer=await session("reviewer");
 const access=new AccessService(f.pool);const state=await access.effective(owner);
 await access.setGrant(owner,{principalId:"reviewer",role:"admin",expectedVersion:state.space.policyVersion});
 await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",[f.workspaceId]);
 await f.pool.query("INSERT INTO resources VALUES($1,'source','independent-source')",[f.workspaceId]);
 await f.pool.query("INSERT INTO resource_readers SELECT $1,'source','independent-source',principal_id FROM unnest(ARRAY['fixture-owner','editor','reviewer']) AS principal_id",[f.workspaceId]);
 await f.pool.query("INSERT INTO sources(workspace_id,id,data) VALUES($1,'independent-source',$2)",[f.workspaceId,{...source,id:"independent-source",content:"synthetic independent source"}]);
 const h1=hash(f.workspaceId+'old'),h2=hash(f.workspaceId+'new');
 await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'old-file','source','independent-source',$2,5,'text/plain','fixture.txt','clean','editor'),($1,'head-file','source','independent-source',$3,5,'text/plain','fixture.txt','clean','editor')",[f.workspaceId,h1,h2]);
 await f.pool.query("INSERT INTO storage_attachment_slots VALUES($1,'file-slot','source','independent-source','head-file',2,false)",[f.workspaceId]);
 await f.pool.query("INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')",[f.workspaceId]);
});
afterEach(async()=>{await f?.pool.end();});
const selected={kind:"attachment-version",slotId:"file-slot",revision:1} as const;


test('an executed approved plan retries its saved receipt despite later graph drift',async()=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'});
 const first=await service.executePruning(owner,{planId:plan.id,previewHash:preview.hash});
 expect(first.deleted).toBe(1);
 await f.pool.query('ALTER TABLE workflow_shared_rooms ADD COLUMN synthetic_future_private text');
 try {
  expect(await service.executePruning(owner,{planId:plan.id,previewHash:preview.hash})).toEqual(first);
  await expect(service.executePruning(reviewer,{planId:plan.id,previewHash:preview.hash})).rejects.toThrow('OWNER_REQUIRED');
  await f.pool.query("UPDATE access_team_members SET role='owner' WHERE team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$1) AND principal_id='reviewer'",[f.workspaceId]);
  await expect(service.executePruning(reviewer,{planId:plan.id,previewHash:preview.hash})).rejects.toThrow('FORBIDDEN');
  await expect(service.executePruning(owner,{planId:plan.id,previewHash:'a'.repeat(64)})).rejects.toThrow('RETENTION_REVIEW_REQUIRED');
  await expect(service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'})).rejects.toThrow('RETENTION_REVIEW_REQUIRED');
  await expect(service.executePruning(owner,{planId:plan.id,previewHash:preview.hash,extra:'synthetic'})).rejects.toMatchObject({name:'ZodError'});
  expect((await f.pool.query("SELECT status FROM content_retention_receipts WHERE workspace_id=$1 AND preview_hash IN ($2,$3)",[f.workspaceId,preview.hash,'a'.repeat(64)])).rows).toEqual([{status:'blocked'}]);
 } finally {await f.pool.query('ALTER TABLE workflow_shared_rooms DROP COLUMN synthetic_future_private');}
});

test('plan and review guards precede unrelated graph drift',async()=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await f.pool.query('ALTER TABLE workflow_shared_rooms ADD COLUMN synthetic_future_private text');
 try {
  await expect(service.planPruning(reviewer,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision})).rejects.toThrow('OWNER_REQUIRED');
  await expect(service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision,extra:'synthetic'})).rejects.toMatchObject({name:'ZodError'});
  await expect(service.planPruning(owner,{selection:[selected,selected],previewHash:preview.hash,policyRevision:preview.policyRevision})).rejects.toMatchObject({name:'ZodError'});
  await expect(service.reviewPruning(owner,{planId:plan.id,previewHash:preview.hash,decision:'approve'})).rejects.toThrow('INDEPENDENT_REVIEW_REQUIRED');
  await expect(service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve',extra:'synthetic'})).rejects.toMatchObject({name:'ZodError'});
 } finally {await f.pool.query('ALTER TABLE workflow_shared_rooms DROP COLUMN synthetic_future_private');}
});


test('plan state is rechecked after preflight before any deletion',async()=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 for(let i=1;i<8;i++)await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'});
 const pending=service.executePruning(owner,{planId:plan.id,previewHash:preview.hash}).then(value=>({value}),error=>({error}));
 const until=Date.now()+10000;let wasHeld=false;
 while(Date.now()<until){
  const lock=await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822026 AND mode='ExclusiveLock' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
  if(lock.rowCount)wasHeld=true;else if(wasHeld)break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 expect(wasHeld).toBe(true);
 await transaction(f.pool,f.workspaceId,async db=>{await db.query("UPDATE content_retention_plans SET state='rejected' WHERE workspace_id=$1 AND id=$2",[f.workspaceId,plan.id]);});
 const result=await pending;expect(result).toHaveProperty('error');
 if('error' in result)expect(result.error.message).toBe('RETENTION_REVIEW_REQUIRED');
 expect((await f.pool.query("SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' AND revision=1",[f.workspaceId])).rows).toEqual([{blob_id:'old-file'}]);
},30000);


test('an actually committed execution is never followed by a false failed receipt after a client error',async()=>{
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'});
 const connect=f.pool.connect.bind(f.pool);let written=false,emitted=false;
 const spy=spyOn(f.pool,'connect').mockImplementation((async()=>{
  const client=await connect(),query=client.query;
  client.query=((...args:any[])=>{
   const result=(query as any).apply(client,args);
   if(typeof args[0]==='string'&&args[0].includes("UPDATE content_retention_plans SET state='executed'"))written=true;
   if(written&&!emitted&&args[0]==='COMMIT'){emitted=true;return Promise.resolve(result).then(value=>{client.emit('error',Error('synthetic post-commit disconnect'));return value;});}
   return result;
  }) as typeof client.query;return client;
 }) as any);
 try {await expect(service.executePruning(owner,{planId:plan.id,previewHash:preview.hash})).rejects.toThrow('synthetic post-commit disconnect');}
 finally {spy.mockRestore();}
 expect(emitted).toBe(true);
 const state=await f.pool.query("SELECT state,receipt FROM content_retention_plans WHERE workspace_id=$1 AND id=$2",[f.workspaceId,plan.id]);
 expect(state.rows[0].state).toBe('executed');
 const receipts=await f.pool.query("SELECT status,details FROM content_retention_receipts WHERE workspace_id=$1 AND preview_hash=$2 ORDER BY status",[f.workspaceId,preview.hash]);
 expect(receipts.rows).toHaveLength(1);expect(receipts.rows[0].details).toEqual(state.rows[0].receipt);
 expect(await service.executePruning(owner,{planId:plan.id,previewHash:preview.hash})).toEqual(state.rows[0].receipt);
});

test('a rolled back execution records an actual failure for the matching approved plan',async()=>{
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'});
 const connect=f.pool.connect.bind(f.pool);let injected=false;
 const spy=spyOn(f.pool,'connect').mockImplementation((async()=>{
  const client=await connect(),query=client.query;
  client.query=((...args:any[])=>{
   if(!injected&&typeof args[0]==='string'&&args[0].includes("UPDATE content_retention_plans SET state='executed'")){injected=true;return Promise.reject(Error('SYNTHETIC_EXECUTION_FAILED'));}
   return (query as any).apply(client,args);
  }) as typeof client.query;return client;
 }) as any);
 try {await expect(service.executePruning(owner,{planId:plan.id,previewHash:preview.hash})).rejects.toThrow('SYNTHETIC_EXECUTION_FAILED');}
 finally {spy.mockRestore();}
 expect(injected).toBe(true);
 expect((await f.pool.query("SELECT state FROM content_retention_plans WHERE workspace_id=$1 AND id=$2",[f.workspaceId,plan.id])).rows[0].state).toBe('approved');
 const receipts=await f.pool.query("SELECT status,details FROM content_retention_receipts WHERE workspace_id=$1 AND preview_hash=$2",[f.workspaceId,preview.hash]);
 expect(receipts.rows).toHaveLength(1);expect(receipts.rows[0].status).toBe('failed');expect(receipts.rows[0].details.code).toBe('SYNTHETIC_EXECUTION_FAILED');
 expect((await f.pool.query("SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' AND revision=1",[f.workspaceId])).rowCount).toBe(1);
});
