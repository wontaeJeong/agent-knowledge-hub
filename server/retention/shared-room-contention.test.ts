import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture, adoptFixture, source } from '../test-support';
import { authorizeInTransaction } from '../access/index';
import { RuntimeService } from '../runtime/knowledge';
import { WorkflowService } from '../workflows/service';
import { handleWorkflowRoute } from '../workflows/http';
import { ContentRetentionService } from './service';
import type { Context } from '../service';

test('128 distinct-page rooms: every lock phase allows a concurrent different-space writer',async()=>{
 const f=await fixture(),other=await fixture();await adoptFixture(f.pool,f.workspaceId);await adoptFixture(other.pool,other.workspaceId);
 const workflows=new WorkflowService(f.pool,new RuntimeService(f.pool),authorizeInTransaction);
 const otherWorkflows=new WorkflowService(other.pool,new RuntimeService(other.pool),authorizeInTransaction);
 const service=new ContentRetentionService(f.pool,authorizeInTransaction);
 const sid=`${f.workspaceId}-fixture-owner`,revalidations:number[]=[];
 await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,'fixture-owner','csrf',now()+interval '1 hour','fixture-owner','fixture')",[sid,f.workspaceId]);
 const owner:Context={workspaceId:f.workspaceId,principalId:'fixture-owner',authorization:{sessionId:sid,revalidate:async()=>{revalidations.push(performance.now());},assertSession:async db=>{if(!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND workspace_id=$2 AND principal_id='fixture-owner' AND expires_at>now()",[sid,f.workspaceId])).rowCount)throw Error('UNAUTHENTICATED');}}};
 const editor:Context={workspaceId:f.workspaceId,principalId:'editor',authorization:{sessionId:'synthetic-editor',revalidate:async()=>{},assertSession:async()=>{}}};
 try {
  await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",[f.workspaceId]);
  await f.pool.query("INSERT INTO resources VALUES($1,'source','independent-source')",[f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers SELECT $1,'source','independent-source',who FROM unnest(ARRAY['fixture-owner','editor','reviewer']) who",[f.workspaceId]);
  await f.pool.query("INSERT INTO sources(workspace_id,id,data) VALUES($1,'independent-source',$2)",[f.workspaceId,{...source,id:'independent-source'}]);
  await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'old-file','source','independent-source',repeat('a',64),5,'text/plain','synthetic.txt','clean','editor'),($1,'head-file','source','independent-source',repeat('b',64),5,'text/plain','synthetic.txt','clean','editor')",[f.workspaceId]);
  await f.pool.query("INSERT INTO storage_attachment_slots VALUES($1,'file-slot','source','independent-source','head-file',2,false)",[f.workspaceId]);
  await f.pool.query("INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')",[f.workspaceId]);
  await f.pool.query("INSERT INTO resources(workspace_id,kind,id) SELECT $1,'page','synthetic-page-'||n FROM generate_series(1,128) n",[f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers(workspace_id,kind,resource_id,principal_id) SELECT $1,'page','synthetic-page-'||n,who FROM generate_series(1,128) n CROSS JOIN unnest(ARRAY['fixture-owner','editor','reviewer','reader']) who",[f.workspaceId]);
  await f.pool.query("INSERT INTO pages(workspace_id,id,data) SELECT $1,'synthetic-page-'||n,jsonb_set(p.data,'{id}',to_jsonb('synthetic-page-'||n)) FROM pages p CROSS JOIN generate_series(1,128) n WHERE p.workspace_id=$1 AND p.id='topic'",[f.workspaceId]);
  await f.pool.query("INSERT INTO versions(workspace_id,page_id,number,data) SELECT $1,'synthetic-page-'||n,1,v.data FROM versions v CROSS JOIN generate_series(1,128) n WHERE v.workspace_id=$1 AND v.page_id='topic' AND v.number=1",[f.workspaceId]);
  const setup=performance.now();
  for(let i=1;i<=128;i++){
   const handled=await handleWorkflowRoute({method:'POST',path:'/api/v1/workflows/shared-rooms',body:{pageId:`synthetic-page-${i}`,baseVersion:1},ctx:editor,send:()=>{}},workflows);
   expect(handled).toBe(true);
  }
  const setupMs=Math.round(performance.now()-setup);
  // Instrument this test's own pool only. No global DB hooks or mutable triggers.
  const originalConnect=f.pool.connect.bind(f.pool),lockMs:number[]=[],lockEnds:number[]=[];let starts=0;
  (f.pool as any).connect=async()=>{
   const db=await originalConnect(),query=db.query,release=db.release.bind(db);let acquired:number|undefined;
   (db as any).query=async(...args:any[])=>{
    const result=await (query as any).apply(db,args);const sql=typeof args[0]==='string'?args[0]:'';
    if((sql==='SELECT pg_advisory_xact_lock($1)'||(sql==='SELECT pg_try_advisory_xact_lock($1) AS acquired'&&result.rows[0]?.acquired))&&args[1]?.[0]===822025){acquired=performance.now();starts++;}
    if((sql==='COMMIT'||sql==='ROLLBACK')&&acquired!==undefined){lockMs.push(Math.round(performance.now()-acquired));lockEnds.push(performance.now());acquired=undefined;}
    return result;
   };
   (db as any).release=()=>{(db as any).query=query;(db as any).release=release;release();};
   return db;
  };
  const selection=[{kind:'attachment-version',slotId:'file-slot',revision:1}],started=performance.now();
  const preview=service.previewPruning(owner,{selection}).then(value=>({value}),error=>({error}));
  const waitStart=async(n:number)=>{const until=Date.now()+30000;while(starts<n&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,5));expect(starts).toBeGreaterThanOrEqual(n);};
  await waitStart(2); // short space-admin precheck, then capture
  const times:number[]=[];const write=async(id:string)=>{const at=performance.now();try{await otherWorkflows.saveDraft(other.editor,{id,expectedRevision:0,title:'Synthetic',content:'independent synthetic draft',pageId:'topic',baseVersion:1});return undefined;}catch(error){return error;}finally{times.push(Math.round(performance.now()-at));}};
  const first=await write('other-capture');
  await waitStart(3);
  const second=await write('other-final');
  const result=await preview,total=Math.round(performance.now()-started);
  const outside=total-lockMs.reduce((sum,n)=>sum+n,0);
  const worker=Math.round(revalidations[1]-lockEnds[1]);
  console.log(`synthetic 128 distinct rooms: create=${setupMs}ms preview=${total}ms exclusive phases=${lockMs.join(',')}ms worker=${worker}ms outside-total=${outside}ms other-space writes=${times.join(',')}ms`);
  expect(first).toBeUndefined();expect(second).toBeUndefined();
  expect(Math.max(...times)).toBeLessThan(5000);
  expect(lockMs).toHaveLength(3);expect(revalidations).toHaveLength(2);
  expect(Math.max(...lockMs)).toBeLessThan(5000);
  expect(result).toHaveProperty('value');
  if('value' in result)expect(result.value.records[0].eligible).toBe(true);
  // A writer arriving while two expensive captures compete must not wait for
  // both exclusive transactions back-to-back.
  const previousStarts=starts;
  const parentPreview=service.previewPruning(owner,{selection}).then(value=>({value}),error=>({error}));
  await waitStart(previousStarts+2);
  const child=spawn(process.execPath,[fileURLToPath(new URL('./shared-capture-child.mjs',import.meta.url))],{
    env:{...process.env,AKH_SYNTHETIC_WORKSPACE:f.workspaceId,AKH_SYNTHETIC_SESSION:sid},stdio:['ignore','pipe','pipe'],
  });
  let childOut='',childErr='';
  const ready=new Promise<void>((resolve,reject)=>{child.stdout.on('data',chunk=>{childOut+=String(chunk);if(childOut.includes('STARTED\n'))resolve();});child.once('error',reject);});
  const ended=new Promise<number|null>(resolve=>{child.stderr.on('data',chunk=>{childErr+=String(chunk);});child.once('close',resolve);});
  await ready;await new Promise(resolve=>setTimeout(resolve,100));
  const contenderStart=performance.now(),contender=await write('other-two-previews');
  const contenderMs=Math.round(performance.now()-contenderStart),[parentResult,childExit]=await Promise.all([parentPreview,ended]);
  console.log(`synthetic two-process 128-page previews: other-space write=${contenderMs}ms result=${contender instanceof Error?contender.message:'ok'} child-exit=${childExit}`);
  expect(contender).toBeUndefined();expect(contenderMs).toBeLessThan(5000);
  expect(parentResult).toHaveProperty('value');expect(childExit).toBe(0);expect(childOut).toContain('DONE true');expect(childErr).toBe('');
  // Pause two independently running processes after inspection and before the
  // final graph; the barrier changes only synthetic test callbacks, not DB state.
  let notifyReady!:()=>void,releaseFinal!:()=>void,refreshes=0;
  const parentReady=new Promise<void>(resolve=>{notifyReady=resolve;}),barrier=new Promise<void>(resolve=>{releaseFinal=resolve;});
  const paused={...owner,authorization:{...owner.authorization!,revalidate:async()=>{
   if(++refreshes===2){notifyReady();await barrier;}
  }}};
  const parentFinal=service.previewPruning(paused,{selection}).then(value=>({value}),error=>({error}));
  const finalChild=spawn(process.execPath,[fileURLToPath(new URL('./shared-capture-child.mjs',import.meta.url))],{
    env:{...process.env,AKH_SYNTHETIC_WORKSPACE:f.workspaceId,AKH_SYNTHETIC_SESSION:sid,AKH_PAUSE_FINAL:'1'},stdio:['pipe','pipe','pipe'],
  });
  let finalOut='',finalErr='';
  const childReady=new Promise<void>((resolve,reject)=>{finalChild.stdout.on('data',chunk=>{finalOut+=String(chunk);if(finalOut.includes('FINAL_READY\n'))resolve();});finalChild.once('error',reject);finalChild.once('close',()=>{if(!finalOut.includes('FINAL_READY\n'))reject(Error('SYNTHETIC_CHILD_FAILED'));});});
  const childEnded=new Promise<number|null>(resolve=>{finalChild.stderr.on('data',chunk=>{finalErr+=String(chunk);});finalChild.once('close',resolve);});
  let readyTimer:ReturnType<typeof setTimeout>|undefined;
  try {await Promise.race([Promise.all([parentReady,childReady]),new Promise<never>((_,reject)=>{readyTimer=setTimeout(()=>reject(Error('SYNTHETIC_FINAL_TIMEOUT')),30000);})]);}
  catch(error){releaseFinal();if(finalChild.exitCode===null&&!finalChild.killed)finalChild.kill('SIGTERM');await childEnded;throw error;}
  finally {if(readyTimer)clearTimeout(readyTimer);}
  const blocker=await f.pool.connect();
  try {
   await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(822025)');releaseFinal();finalChild.stdin.end('GO\n');
   await new Promise(resolve=>setTimeout(resolve,150));
   const queued=(await other.pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=822025 AND mode='ExclusiveLock' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;
   const startedWrite=performance.now(),writing=write('other-two-finals');
   await new Promise(resolve=>setTimeout(resolve,50));await blocker.query('ROLLBACK');
   const writer=await writing,writeMs=Math.round(performance.now()-startedWrite),[parentResult,finalExit]=await Promise.all([parentFinal,childEnded]);
   console.log(`synthetic two-process final graphs: queued=${queued} other-space write=${writeMs}ms result=${writer instanceof Error?writer.message:'ok'} child-exit=${finalExit}`);
   expect(writer).toBeUndefined();expect(writeMs).toBeLessThan(5000);expect(parentResult).toHaveProperty('value');
   expect(finalExit).toBe(0);expect(finalOut).toContain('DONE true');expect(finalErr).toBe('');
  } finally {releaseFinal();if(!finalChild.stdin.writableEnded)finalChild.stdin.end();if(finalChild.exitCode===null&&!finalChild.killed)finalChild.kill('SIGTERM');await childEnded;await blocker.query('ROLLBACK').catch(()=>{});blocker.release();}
 } finally {await f.pool.end();await other.pool.end();}
},240000);
