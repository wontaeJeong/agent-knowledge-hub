import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { runTestPgTool } from "../operations/test-pg-tools";
import { assertOperationalStartup, captureRecoveryLedger, readRecoveryLedger, secureRestoredDatabase } from "../operations/recovery";
import * as Y from "yjs";
import { fixture, adoptFixture, source, page } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { RuntimeService } from "../runtime/knowledge";
import { WorkflowService } from "../workflows/service";
import { handleWorkflowRoute } from "../workflows/http";
import { ContentRetentionService } from "./service";
import { transaction } from "../database";
import type { Context } from "../service";
import { sharedRetentionEvidence } from "../workflows/realtime/retention-evidence";
import { sharedAttachmentParents } from "../workflows/realtime/attachment-references";
import { inspectPreparedSharedRooms } from "./shared-room-proof";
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



test('two simultaneous attachment previews leave a worker available for room editing',async()=>{
 const room=await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const joined=await call(editor,`/shared-rooms/${room.id}/join`);
 for(let i=1;i<64;i++)await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const doc=new Y.Doc();const originalConnect=f.pool.connect.bind(f.pool);let captures=0;
 try {
  Y.applyUpdate(doc,Buffer.from(joined.state,'base64'));doc.getText('body').insert(0,'synthetic concurrent edit ');
  (f.pool as any).connect=async()=>{
   const db=await originalConnect(),query=db.query,release=db.release.bind(db);let admitted=false,held=false;
   (db as any).query=async(...args:any[])=>{const result=await (query as any).apply(db,args);const sql=typeof args[0]==='string'?args[0]:'';
    if(sql==='SELECT pg_try_advisory_xact_lock($1) AS admitted'&&args[1]?.[0]===822026&&result.rows[0]?.admitted)admitted=true;
    if(admitted&&sql==='SELECT pg_try_advisory_xact_lock($1) AS acquired'&&args[1]?.[0]===822025&&result.rows[0]?.acquired)held=true;
    if(sql==='COMMIT'&&held)captures++;
    if(sql==='COMMIT'||sql==='ROLLBACK'){held=false;admitted=false;}return result;};
   (db as any).release=()=>{(db as any).query=query;(db as any).release=release;release();};return db;
  };
  const previews=[service.previewPruning(owner,{selection:[selected]}),service.previewPruning(owner,{selection:[selected]})].map(p=>p.then(value=>({value}),error=>({error})));
  const until=Date.now()+10000;while(captures<2&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,5));
  expect(captures).toBeGreaterThanOrEqual(2);await new Promise(resolve=>setTimeout(resolve,100));
  const started=performance.now();
  const sync=await call(editor,`/shared-rooms/${room.id}/sync`,{clientId:joined.clientId,update:Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')}).then(value=>({value}),error=>({error}));
  const elapsed=Math.round(performance.now()-started),results=await Promise.all(previews);
  console.log(`synthetic concurrent previews: editor sync ${elapsed}ms, result=${'value' in sync?'ok':sync.error.message}`);
  expect(sync).toHaveProperty('value');
  expect(results.every(r=>'value' in r)).toBe(true);
 } finally {(f.pool as any).connect=originalConnect;doc.destroy();}
},120000);

test('runtime-only list does not capture shared CRDT state',async()=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 await f.pool.query("DELETE FROM storage_attachment_versions WHERE workspace_id=$1",[f.workspaceId]);
 await f.pool.query("DELETE FROM storage_attachment_slots WHERE workspace_id=$1",[f.workspaceId]);
 await f.pool.query("DELETE FROM storage_blobs WHERE workspace_id=$1",[f.workspaceId]);
 await f.pool.query("INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('synthetic-job',$1,'fixture-owner','query','succeeded')",[f.workspaceId]);
 const original=f.pool.connect.bind(f.pool);const queries:ReturnType<typeof spyOn>[]=[];
 const connections=spyOn(f.pool,'connect').mockImplementation((async()=>{const db=await original();queries.push(spyOn(db,'query'));return db;}) as any);
 try {
  const result=await service.listPruning(owner);expect(result.items.some(item=>item.selection.kind==='runtime-job')).toBe(true);
  const statements=queries.flatMap(spy=>spy.mock.calls.map((args:unknown[])=>typeof args[0]==='string'?args[0]:''));
  expect(statements.some(sql=>/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(sql))).toBe(false);
  const uniqueQueries=[...new Set(queries)];
  expect(uniqueQueries.flatMap(spy=>spy.mock.calls).some((args:unknown[])=>typeof args[0]==='string'&&/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(args[0]))).toBe(false);
  const admissions=uniqueQueries.flatMap(spy=>spy.mock.calls).filter((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('pg_try_advisory_xact_lock')&&Array.isArray(args[1])&&args[1][0]===822026);
  expect(admissions).toHaveLength(2); // Uniform metadata admission and final graph; no CRDT capture.
 } finally {connections.mockRestore();for(const spy of queries)spy.mockRestore();}
});


test('background inspection queue is bounded and releases its slot',async()=>{
 const doc=new Y.Doc();try {
  doc.getText('body').insert(0,'synthetic queue');
  const state=Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),contentHash=hash('synthetic queue');
  const items=Array.from({length:4},(_,i)=>({key:`synthetic-${i}`,state,contentHash}));
  const first=inspectPreparedSharedRooms(items),second=inspectPreparedSharedRooms(items),third=inspectPreparedSharedRooms(items);
  expect((await inspectPreparedSharedRooms(items)).size).toBe(0);
  expect((await Promise.all([first,second,third])).map(result=>result.size)).toEqual([4,4,4]);
  expect((await inspectPreparedSharedRooms(items)).size).toBe(4);
 } finally {doc.destroy();}
});

test('cancelling a queued or active background inspection releases its worker slot',async()=>{
 const doc=new Y.Doc();try {
  doc.getText('body').insert(0,'synthetic cancellation');
  const state=Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),contentHash=hash('synthetic cancellation');
  const items=Array.from({length:8},(_,i)=>({key:`abort-${i}`,state,contentHash}));
  const active=inspectPreparedSharedRooms(items),queuedController=new AbortController();
  const queued=inspectPreparedSharedRooms(items,queuedController.signal).then(value=>({value}),error=>({error}));
  queuedController.abort();const result=await queued;
  expect(result).toHaveProperty('error');if('error' in result)expect(result.error.message).toBe('REQUEST_ABORTED');
  expect((await active).size).toBe(8);
  const runningController=new AbortController(),running=inspectPreparedSharedRooms(items,runningController.signal);
  await new Promise(resolve=>setTimeout(resolve,20));runningController.abort();
  await expect(running).rejects.toThrow('REQUEST_ABORTED');
  expect((await inspectPreparedSharedRooms(items)).size).toBe(8);
 } finally {doc.destroy();}
});


test('a non-admin cannot occupy capture admission ahead of a valid preview',async()=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 const blocker=await f.pool.connect();
 try {
  await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(822026)');
  const unauthorized=service.previewPruning(editor,{selection:[selected]}).then(value=>({value}),error=>({error}));
  await new Promise(resolve=>setTimeout(resolve,50));
  const valid=service.previewPruning(owner,{selection:[selected]}).then(value=>({value}),error=>({error}));
  const early=await Promise.race([unauthorized,new Promise<'timeout'>(resolve=>setTimeout(()=>resolve('timeout'),400))]);
  await blocker.query('ROLLBACK');const [u,v]=await Promise.all([unauthorized,valid]);
  expect(early).not.toBe('timeout');expect(u).toHaveProperty('error');
  if('error' in u)expect(u.error.message).toBe('FORBIDDEN');
  expect(v).toHaveProperty('value');
 } finally {await blocker.query('ROLLBACK').catch(()=>{});blocker.release();}
},30000);

test.each(['unreadable','withdrawn'] as const)('a %s attachment does not trigger private-room capture for a runtime-only listing',async variant=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 await f.pool.query("INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES($2,$1,'fixture-owner','query','succeeded')",[f.workspaceId,`synthetic-job-${f.workspaceId}`]);
 if(variant==='unreadable')await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='independent-source' AND principal_id='fixture-owner'",[f.workspaceId]);
 else await f.pool.query("INSERT INTO workflow_source_state(workspace_id,source_id,state) VALUES($1,'independent-source','withdrawn')",[f.workspaceId]);
 const original=f.pool.connect.bind(f.pool);const queries:ReturnType<typeof spyOn>[]=[];
 const connections=spyOn(f.pool,'connect').mockImplementation((async()=>{const db=await original();queries.push(spyOn(db,'query'));return db;}) as any);
 try {
  const result=await service.listPruning(owner);expect(result.items.map(item=>item.selection.kind)).toEqual(['runtime-job']);
  expect(JSON.stringify(result)).not.toContain('independent-source');expect(JSON.stringify(result)).not.toContain('file-slot');
  const uniqueQueries=[...new Set(queries)];
  expect(uniqueQueries.flatMap(spy=>spy.mock.calls).some((args:unknown[])=>typeof args[0]==='string'&&/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(args[0]))).toBe(false);
  const admissions=uniqueQueries.flatMap(spy=>spy.mock.calls).filter((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('pg_try_advisory_xact_lock')&&Array.isArray(args[1])&&args[1][0]===822026);
  expect(admissions).toHaveLength(2);
 } finally {connections.mockRestore();for(const spy of queries)spy.mockRestore();}
});


test.each(['historical-link','historical-version'] as const)('a %s dependency outside current access does not trigger room capture',async variant=>{
 await call(editor,'/shared-rooms',{pageId:'topic',baseVersion:1});
 await f.pool.query("UPDATE storage_blobs SET parent_kind='page',parent_id='topic' WHERE workspace_id=$1",[f.workspaceId]);
 await f.pool.query("UPDATE storage_attachment_slots SET parent_kind='page',parent_id='topic' WHERE workspace_id=$1",[f.workspaceId]);
 const {versions,...metadata}=page;
 await f.pool.query("INSERT INTO resources VALUES($1,'page','historical-private')",[f.workspaceId]);
 await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,'historical-private',$2)",[f.workspaceId,{...metadata,id:'historical-private'}]);
 await f.pool.query("INSERT INTO versions VALUES($1,'historical-private',1,$2)",[f.workspaceId,{...versions[0],number:1,sourceIds:[],pageIds:[],dependencyVersions:{},linkReferences:[]}]);
 const extra=variant==='historical-link'?{linkReferences:[{targetPageId:'historical-private',label:'synthetic',sourceBlockId:null}]}:{dependencyVersions:{'historical-private':1}};
 await f.pool.query("INSERT INTO versions VALUES($1,'topic',2,$2),($1,'topic',3,$3)",[f.workspaceId,{...versions[0],number:2,...extra},{...versions[0],number:3,linkReferences:[],dependencyVersions:{}}]);
 await f.pool.query("INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES($2,$1,'fixture-owner','query','succeeded')",[f.workspaceId,`synthetic-job-${f.workspaceId}`]);
 const original=f.pool.connect.bind(f.pool);const queries:ReturnType<typeof spyOn>[]=[];
 const connections=spyOn(f.pool,'connect').mockImplementation((async()=>{const db=await original();queries.push(spyOn(db,'query'));return db;}) as any);
 try {
  const result=await service.listPruning(owner);expect(result.items.map(item=>item.selection.kind)).toEqual(['runtime-job']);
  expect(JSON.stringify(result)).not.toContain('historical-private');expect(JSON.stringify(result)).not.toContain('file-slot');
  expect([...new Set(queries)].flatMap(spy=>spy.mock.calls).some((args:unknown[])=>typeof args[0]==='string'&&/SELECT\s+(?:r\.)?data->>'crdtState'\s+AS\s+state/i.test(args[0]))).toBe(false);
  const admissions=[...new Set(queries)].flatMap(spy=>spy.mock.calls).filter((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('pg_try_advisory_xact_lock')&&Array.isArray(args[1])&&args[1][0]===822026);
  expect(admissions).toHaveLength(2);
 } finally {connections.mockRestore();for(const spy of queries)spy.mockRestore();}
});
