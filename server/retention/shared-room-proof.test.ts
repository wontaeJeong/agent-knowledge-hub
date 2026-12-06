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

test("a pre-retirement dump with an independent room replays signed deletion while quarantined",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const testUrl=new URL(process.env.TEST_DATABASE_URL!);const sourceName=testUrl.pathname.slice(1);
 if(!/^akh_server_test_[a-f0-9]{32}$/.test(sourceName))throw Error("OWNED_TEST_DATABASE_REQUIRED");
 const dump=runTestPgTool(["pg_dump","-d",sourceName,"-Fc"]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:"approve"});
 await service.executePruning(owner,{planId:plan.id,previewHash:preview.hash});
 const key="synthetic-encryption".repeat(4),signing="independent-synthetic-signature".repeat(3);
 const ledger=readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
 const name="akh_ops_restore_"+randomUUID().replaceAll("-","");const restoredUrl=new URL(testUrl);restoredUrl.pathname="/"+name;
 await f.pool.query(`CREATE DATABASE "${name}"`);const restored=new Pool({connectionString:restoredUrl.href});
 try {
   runTestPgTool(["pg_restore","--exit-on-error","--no-owner","-d",name],dump);
   await secureRestoredDatabase(restored,ledger);
   expect((await restored.query("SELECT revision,blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot'",[f.workspaceId])).rows).toEqual([{revision:2,blob_id:"head-file"}]);
   expect((await restored.query("SELECT count(*)::int AS n FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0].n).toBe(1);
   await expect(assertOperationalStartup(restored)).rejects.toThrow("RESTORED_DATABASE_QUARANTINED_CURRENT_IDENTITY_IMPORT_REQUIRED");
   await expect(restored.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{content}',to_jsonb('old server'::text)) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rejects.toThrow("SHARED_ROOM_FENCE_REQUIRED");
 } finally {await restored.end();await f.pool.query(`DROP DATABASE "${name}"`);}
},30000);

test("independent seed shared room after leave allows fresh independently approved attachment retirement",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 await call(editor,`/shared-rooms/${room.id}/leave`,{clientId:joined.clientId});
 const before=await service.previewPruning(owner,{selection:[selected]});
 expect(before.records[0].eligible).toBe(true);
 expect(JSON.stringify(before)).not.toContain("기존 내용");
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:before.hash,policyRevision:before.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:before.hash,decision:"approve"});
 const receipt=await service.executePruning(owner,{planId:plan.id,previewHash:before.hash});
 expect(receipt.deleted).toBe(1);
 expect((await f.pool.query("SELECT revision,blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot'",[f.workspaceId])).rows).toEqual([{revision:2,blob_id:"head-file"}]);
 expect((await f.pool.query("SELECT count(*)::int n FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0].n).toBe(1);
});


test("edited shared room with verified complete CRDT state allows unrelated retirement",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const doc=new Y.Doc();
 try {
   Y.applyUpdate(doc,Buffer.from(joined.state,"base64"));
   doc.getText("body").insert(0,"synthetic independent update ");
   await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")});
   await call(editor,`/shared-rooms/${room.id}/leave`,{clientId:joined.clientId});
   const preview=await service.previewPruning(owner,{selection:[selected]});
   expect(preview.records[0].eligible).toBe(true);
   expect(JSON.stringify(preview)).not.toContain("synthetic independent update");
 } finally {doc.destroy();}
});

test("unverified legacy, malformed or ACL-revoked room stays a generic blocker",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("UPDATE workflow_shared_rooms SET data=data-'retentionEvidence' WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id]);
 const before=await service.previewPruning(owner,{selection:[selected]});
 expect(before.records[0]).toMatchObject({eligible:false,reasons:["UNKNOWN_REFERENCE"],retainedBy:[]});
 expect(JSON.stringify(before)).not.toContain("기존 내용");
});

test.each([
  "[old](/api/v1/storage/attachments/file-slot/versions/1)",
  "[old](/api/v1/storage/attachments/file\\-slot/versions/1)",
  "[old](/api/v1/storage/attachments/file&#45;slot/versions/1)",
  "![old](/api/v1/storage/blobs/old-file)",
])("an offline update cannot reinsert retired attachment reference %s",async (link)=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const before=await service.previewPruning(owner,{selection:[selected]});
 expect(before.records[0].eligible).toBe(true);
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:before.hash,policyRevision:before.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:before.hash,decision:"approve"});
 await service.executePruning(owner,{planId:plan.id,previewHash:before.hash});
 const doc=new Y.Doc();
 try {
   Y.applyUpdate(doc,Buffer.from(joined.state,"base64"));
   doc.getText("body").insert(0,link);
   await expect(call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")})).rejects.toThrow("NOT_FOUND");
   const row=(await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0];
   expect(row.data.content).not.toContain(link);
 } finally {doc.destroy();}
});


test("an unrelated offline update remains usable after attachment retirement",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const before=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:before.hash,policyRevision:before.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:before.hash,decision:"approve"});
 await service.executePruning(owner,{planId:plan.id,previewHash:before.hash});
 const doc=new Y.Doc();try {Y.applyUpdate(doc,Buffer.from(joined.state,"base64"));doc.getText("body").insert(0,"independent safe edit ");
 const updated=await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")});
 expect(updated.content).toContain("independent safe edit");} finally {doc.destroy();}
});

test("a malformed shared submission cannot be treated as proven independent state",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{lastSubmission}',$3::jsonb) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id,JSON.stringify({revision:1,submitter:'editor',reasonHash:'a'.repeat(64),id:'batch',hash:'b'.repeat(64),unclassified:'old-file'})]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
 expect(JSON.stringify(preview)).not.toContain('unclassified');
});

test("a verified room referring to the selected attachment stays blocked",async()=>{
 await f.pool.query("INSERT INTO resource_readers VALUES($1,'source','independent-source','reader')",[f.workspaceId]);
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1}),joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const doc=new Y.Doc();try {
   Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));
   doc.getText('body').insert(0,'[retained](/api/v1/storage/attachments/file-slot/versions/1)');
   await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')});
   const preview=await service.previewPruning(owner,{selection:[selected]});
   expect(preview.records[0].eligible).toBe(false);
   expect(preview.records[0].reasons).toContain('UNKNOWN_REFERENCE');
 } finally {doc.destroy();}
});

test("revoking room source readership keeps room content hidden behind the same blocker",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='fixture-owner'",[f.workspaceId]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
 expect(JSON.stringify(preview)).not.toContain('기존 내용');
 expect(JSON.stringify(preview)).not.toContain(room.id);
});

test.each(['missing','tampered'] as const)("%s legacy evidence cannot become trusted just by editing",async variant=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 if(variant==='missing')await f.pool.query("UPDATE workflow_shared_rooms SET data=data-'retentionEvidence' WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id]);
 else await f.pool.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{retentionEvidence,contentHash}',to_jsonb($3::text)) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id,'a'.repeat(64)]);
 const joined=await call(editor,`/shared-rooms/${room.id}/join`),doc=new Y.Doc();
 try {
   Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));doc.getText('body').insert(0,'unclassified legacy edit ');
   await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')});
   const preview=await service.previewPruning(owner,{selection:[selected]});
   expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
 } finally {doc.destroy();}
});


test("a bound Yjs state retaining deleted plaintext stays an unknown blocker",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const doc=new Y.Doc({gc:false});try {
   const body=doc.getText("body");body.insert(0,"deleted synthetic private text");body.delete(0,body.length);
   const row=(await f.pool.query("SELECT data,revision,page_id FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0];
   row.data.crdtState=Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");row.data.content="";
   row.data.retentionEvidence=sharedRetentionEvidence(f.workspaceId,room.id,row.page_id,row.revision,row.data);
   await f.pool.query("WITH fence AS (SELECT set_config('akh.shared_room_fence','1',true)) UPDATE workflow_shared_rooms SET data=$3 FROM fence WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id,row.data]);
   const preview=await service.previewPruning(owner,{selection:[selected]});
   expect(preview.records[0]).toMatchObject({eligible:false,reasons:["UNKNOWN_REFERENCE"],retainedBy:[]});
   expect(JSON.stringify(preview)).not.toContain("deleted synthetic private text");
 } finally {doc.destroy();}
});


test("a legacy in-flight writer cannot change persisted room text after the fence",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await expect(f.pool.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{content}',to_jsonb('stale writer'::text)) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rejects.toThrow("SHARED_ROOM_FENCE_REQUIRED");
});


test("a hold on the selected attachment origin still blocks despite an independent room",async()=>{
 await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'source-hold','source','independent-source','fixture-owner')",[f.workspaceId]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0].eligible).toBe(false);
 expect(preview.records[0].reasons).toContain("LEGAL_HOLD");
});

test("an approved preview becomes stale after a verified room edit",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const before=await service.previewPruning(owner,{selection:[selected]});
 expect(before.records[0].eligible).toBe(true);
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:before.hash,policyRevision:before.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:before.hash,decision:"approve"});
 const doc=new Y.Doc();try {
   Y.applyUpdate(doc,Buffer.from(joined.state,"base64"));doc.getText("body").insert(0,"another synthetic edit ");
   await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")});
   await expect(service.executePruning(owner,{planId:plan.id,previewHash:before.hash})).rejects.toThrow("RETENTION_PREVIEW_STALE");
 } finally {doc.destroy();}
});


test("a plausible but unverified shared submission remains an opaque blocker",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{lastSubmission}',$3::jsonb) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id,JSON.stringify({revision:1,submitter:'editor',reasonHash:'a'.repeat(64),id:'missing-batch',hash:'b'.repeat(64)})]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
 expect(JSON.stringify(preview)).not.toContain('missing-batch');
});

test("repeated attachment references have bounded database work",async()=>{
 const db=await f.pool.connect();const spy=spyOn(db,'query');const started=performance.now();
 try {
  const content=Array(500).fill('[same](/api/v1/storage/attachments/file-slot/versions/1)').join('\n');
  expect(await sharedAttachmentParents(db,editor,content)).toEqual([{kind:'source',id:'independent-source'}]);
  const elapsed=Math.round(performance.now()-started);
  console.log(`synthetic repeated references: 500 links, ${spy.mock.calls.length} SQL calls, ${elapsed} ms`);
  expect(spy.mock.calls.length).toBeLessThan(30);
 } finally {spy.mockRestore();db.release();}
},30000);

test("attachment reference upper limit rejects atomically without changing an approved plan",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:preview.hash,policyRevision:preview.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:preview.hash,decision:'approve'});
 const before=(await f.pool.query("SELECT data,revision FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0];
 const doc=new Y.Doc();try {
  Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));
  doc.getText('body').insert(0,Array.from({length:101},(_,i)=>`[a](/api/v1/storage/attachments/file-slot/versions/${i+1})`).join('\n'));
  await expect(call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')})).rejects.toThrow('SHARED_ATTACHMENT_LIMIT');
  expect((await f.pool.query("SELECT data,revision FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0]).toEqual(before);
  expect((await service.executePruning(owner,{planId:plan.id,previewHash:preview.hash})).deleted).toBe(1);
 } finally {doc.destroy();}
});


test("editing an attested state with deleted hidden text cannot upgrade its proof",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const hidden=new Y.Doc({gc:false});const edited=new Y.Doc();try {
  const text=hidden.getText('body');text.insert(0,'synthetic old hidden text');text.delete(0,text.length);
  const row=(await f.pool.query("SELECT data,revision,page_id FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id])).rows[0];
  row.data.crdtState=Buffer.from(Y.encodeStateAsUpdate(hidden)).toString('base64');row.data.content='';
  row.data.retentionEvidence=sharedRetentionEvidence(f.workspaceId,room.id,row.page_id,row.revision,row.data);
  await f.pool.query("WITH fence AS (SELECT set_config('akh.shared_room_fence','1',true)) UPDATE workflow_shared_rooms SET data=$3 FROM fence WHERE workspace_id=$1 AND id=$2",[f.workspaceId,room.id,row.data]);
  const joined=await call(editor,`/shared-rooms/${room.id}/join`);
  Y.applyUpdate(edited,Buffer.from(joined.state,'base64'));edited.getText('body').insert(0,'normal follow-up');
  await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(edited)).toString('base64')});
  const preview=await service.previewPruning(owner,{selection:[selected]});
  expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
  expect(JSON.stringify(preview)).not.toContain('synthetic old hidden text');
 } finally {hidden.destroy();edited.destroy();}
});


test("room proof does not bypass the page erasure fence",async()=>{
 await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) VALUES($1,'synthetic-page-erasure','page','topic','[]','[]',true,'fixture-owner')",[f.workspaceId]);
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
});

test("many unique attachments are resolved in one batch and authorize distinct parents once",async()=>{
 await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) SELECT $1,'batch-blob-'||n,'source','independent-source',repeat('a',64),5,'text/plain','synthetic.txt','clean','editor' FROM generate_series(1,100) n",[f.workspaceId]);
 await f.pool.query("INSERT INTO storage_attachment_slots SELECT $1,'batch-slot-'||n,'source','independent-source','batch-blob-'||n,1,false FROM generate_series(1,100) n",[f.workspaceId]);
 await f.pool.query("INSERT INTO storage_attachment_versions SELECT $1,'batch-slot-'||n,1,'batch-blob-'||n FROM generate_series(1,100) n",[f.workspaceId]);
 const db=await f.pool.connect(),spy=spyOn(db,'query'),started=performance.now();try {
  const content=Array.from({length:100},(_,i)=>`[f](/api/v1/storage/attachments/batch-slot-${i+1}/versions/1)`).join('\n');
  expect(await sharedAttachmentParents(db,editor,content)).toEqual([{kind:'source',id:'independent-source'}]);
  console.log(`synthetic unique references: 100 links, ${spy.mock.calls.length} SQL calls, ${Math.round(performance.now()-started)} ms`);
  expect(spy.mock.calls.length).toBeLessThan(30);
 } finally {spy.mockRestore();db.release();}
});


test("128 real independent rooms remain usable for attachment retirement preview",async()=>{
 const started=performance.now();
 for(let i=0;i<128;i++)await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const created=Math.round(performance.now()-started),began=performance.now();
 const preview=await service.previewPruning(owner,{selection:[selected]});
 const elapsed=Math.round(performance.now()-began);
 console.log(`synthetic 128 rooms: create ${created} ms, preview ${elapsed} ms`);
 expect(preview.records[0].eligible).toBe(true);
},120000);


test("revoked source authority prevents fetching private CRDT bytes",async()=>{
 await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='fixture-owner'",[f.workspaceId]);
 const original=f.pool.connect.bind(f.pool);const queries:ReturnType<typeof spyOn>[]=[];
 const connections=spyOn(f.pool,'connect').mockImplementation((async()=>{const db=await original();queries.push(spyOn(db,'query'));return db;}) as any);
 try {
  const preview=await service.previewPruning(owner,{selection:[selected]});
  expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
  const statements=queries.flatMap(spy=>spy.mock.calls.map((args:unknown[])=>typeof args[0]==='string'?args[0]:''));
  expect(statements.some(sql=>/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(sql))).toBe(false);
 } finally {connections.mockRestore();for(const spy of queries)spy.mockRestore();}
});


test("a batch of distinct references enforces each distinct source parent",async()=>{
 await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'second-parent-blob','source','source-a',repeat('b',64),5,'text/plain','synthetic.txt','clean','editor')",[f.workspaceId]);
 const db=await f.pool.connect();try {
  const content='[one](/api/v1/storage/attachments/file-slot/versions/1) [two](/api/v1/storage/blobs/second-parent-blob)';
  expect((await sharedAttachmentParents(db,editor,content)).map(p=>p.id).sort()).toEqual(['independent-source','source-a']);
  await db.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='editor'",[f.workspaceId]);
  await expect(sharedAttachmentParents(db,editor,content)).rejects.toThrow('NOT_FOUND');
 } finally {db.release();}
});


test("a normally submitted room and opaque batch remain generic blockers",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const submission=await call(editor,`/shared-rooms/${room.id}/submit`,{expectedRevision:1,reason:'synthetic submitted room'});
 const preview=await service.previewPruning(owner,{selection:[selected]});
 expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
 expect(JSON.stringify(preview)).not.toContain(submission.id);
});

test("128-room retention does not block other spaces or concurrent room and hold writes",async()=>{
 const other=await fixture();await adoptFixture(other.pool,other.workspaceId);
 const otherWorkflows=new WorkflowService(other.pool,new RuntimeService(other.pool),authorizeInTransaction);
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 for(let i=1;i<128;i++)await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const doc=new Y.Doc();try {
  Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));doc.getText('body').insert(0,'concurrent synthetic room edit ');
  const previewPromise=service.previewPruning(owner,{selection:[selected]}).then(value=>({value}),error=>({error}));
  const waitUntil=Date.now()+10000;let held=false;
  while(Date.now()<waitUntil) {
   const locks=await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822025 AND mode='ExclusiveLock' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
   if(locks.rowCount){held=true;break;}
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  expect(held).toBe(true);
  const began=performance.now(),durations=[0,0,0];let sampling=true;const spans:number[]=[];
  const sampler=(async()=>{let heldSince:number|undefined;
   while(sampling){
    const locks=await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822025 AND mode='ExclusiveLock' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
    if(locks.rowCount&&heldSince===undefined)heldSince=performance.now();
    if(!locks.rowCount&&heldSince!==undefined){spans.push(performance.now()-heldSince);heldSince=undefined;}
    await new Promise(resolve=>setTimeout(resolve,10));
   }
   if(heldSince!==undefined)spans.push(performance.now()-heldSince);
  })();
  const measure=async(i:number,fn:()=>Promise<unknown>)=>{const at=performance.now();try{return await fn();}finally{durations[i]=Math.round(performance.now()-at);}};
  const writes=await Promise.allSettled([
   measure(0,()=>otherWorkflows.saveDraft(other.editor,{id:'other-space-draft',expectedRevision:0,title:'Synthetic',content:'independent synthetic draft',pageId:'topic',baseVersion:1})),
   measure(1,()=>call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')})),
   measure(2,()=>service.setHold(owner,{contentClass:'sourceVersions',enabled:true,reason:'synthetic concurrent hold',expectedPolicyRevision:0})),
  ]);
  const elapsed=Math.round(performance.now()-began),preview=await previewPromise;sampling=false;await sampler;
  console.log(`synthetic 128-room concurrent writes: ${elapsed} ms; each=${durations.join(',')} ms; sampled longest exclusive=${Math.round(Math.max(0,...spans))} ms; ${writes.map(w=>w.status).join(',')}`);
  expect(writes.map(w=>w.status)).toEqual(['fulfilled','fulfilled','fulfilled']);
  expect(Math.max(...durations)).toBeLessThan(5000);
  expect(preview).toHaveProperty('value');
  if('value' in preview) {
    expect(preview.value.records[0].eligible).toBe(false);
    expect(preview.value.records[0].reasons).toContain('LEGAL_HOLD');
  }
 } finally {doc.destroy();await other.pool.end();}
},120000);


test("non-attachment selection never captures or inspects shared CRDT state",async()=>{
 await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 await f.pool.query("INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('synthetic-job',$1,'editor','query','succeeded')",[f.workspaceId]);
 const original=f.pool.connect.bind(f.pool);const queries:ReturnType<typeof spyOn>[]=[];
 const connections=spyOn(f.pool,'connect').mockImplementation((async()=>{const db=await original();queries.push(spyOn(db,'query'));return db;}) as any);
 try {
  const preview=await service.previewPruning(owner,{selection:[{kind:'runtime-job',id:'synthetic-job'}]});
  expect(preview.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE']});
  const statements=queries.flatMap(spy=>spy.mock.calls.map((args:unknown[])=>typeof args[0]==='string'?args[0]:''));
  expect(statements.some(sql=>/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(sql))).toBe(false);
 } finally {connections.mockRestore();for(const spy of queries)spy.mockRestore();}
});

test("approved retirement becomes stale after a concurrent room edit and hold",async()=>{
 const room=await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1}),joined=await call(editor,`/shared-rooms/${room.id}/join`);
 for(let i=1;i<8;i++)await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const before=await service.previewPruning(owner,{selection:[selected]});
 const plan=await service.planPruning(owner,{selection:[selected],previewHash:before.hash,policyRevision:before.policyRevision});
 await service.reviewPruning(reviewer,{planId:plan.id,previewHash:before.hash,decision:'approve'});
 const doc=new Y.Doc();try {
  Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));doc.getText('body').insert(0,'concurrent post-approval edit ');
  const execution=service.executePruning(owner,{planId:plan.id,previewHash:before.hash}).then(value=>({value}),error=>({error}));
  const until=Date.now()+10000;let held=false;
  while(Date.now()<until){
   const lock=await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822025 AND mode='ExclusiveLock' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
   if(lock.rowCount){held=true;break;}await new Promise(resolve=>setTimeout(resolve,5));
  }
  expect(held).toBe(true);
  await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')});
  await service.setHold(owner,{contentClass:'sourceVersions',enabled:true,reason:'hold before final retirement',expectedPolicyRevision:0});
  const result=await execution;
  expect('error' in result).toBe(true);
  if('error' in result)expect(result.error.message).toBe('RETENTION_PREVIEW_STALE');
  expect((await f.pool.query("SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' AND revision=1",[f.workspaceId])).rows).toEqual([{blob_id:'old-file'}]);
 } finally {doc.destroy();}
},120000);



test("source ACL revoked after capture is rechecked before any pruning decision",async()=>{
 await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 for(let i=1;i<8;i++)await call(editor,"/shared-rooms",{pageId:"topic",baseVersion:1});
 const pending=service.previewPruning(owner,{selection:[selected]}).then(value=>({value}),error=>({error}));
 const until=Date.now()+10000;let wasHeld=false;
 while(Date.now()<until){
  const r=await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822025 AND mode='ExclusiveLock' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
  if(r.rowCount)wasHeld=true;else if(wasHeld)break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 expect(wasHeld).toBe(true);
 await transaction(f.pool,f.workspaceId,async db=>{await db.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='fixture-owner'",[f.workspaceId]);});
 const result=await pending;expect(result).toHaveProperty('value');
 if('value' in result)expect(result.value.records[0]).toMatchObject({eligible:false,reasons:['UNKNOWN_REFERENCE'],retainedBy:[]});
});
