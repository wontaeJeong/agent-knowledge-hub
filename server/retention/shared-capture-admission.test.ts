import { expect, spyOn, test } from 'bun:test';
import { Client, Pool } from 'pg';
import { spawn } from 'node:child_process';
import { fixture } from '../test-support';
import { captureRetentionTransaction } from './capture-admission';

test('distributed capture wait releases a one-connection pool and aborts without leaking a lock',async()=>{
 const f=await fixture();const single=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:1,connectionTimeoutMillis:1000});
 const blocker=await f.pool.connect(),controller=new AbortController();
 try {
  await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(822026)');
  const pending=captureRetentionTransaction(single,f.workspaceId,async()=>42,controller.signal).then(value=>({value}),error=>({error}));
  await new Promise(resolve=>setTimeout(resolve,100));
  const start=performance.now();expect((await single.query('SELECT 1 AS n')).rows[0].n).toBe(1);
  expect(performance.now()-start).toBeLessThan(1000);
  controller.abort();const result=await pending;
  expect(result).toHaveProperty('error');if('error' in result)expect(result.error.message).toBe('REQUEST_ABORTED');
  await blocker.query('ROLLBACK');
  expect(await captureRetentionTransaction(single,f.workspaceId,async()=>42)).toBe(42);
 } finally {await blocker.query('ROLLBACK').catch(()=>{});blocker.release();await single.end();await f.pool.end();}
},30000);

test('cancelled local admission waiter releases its position and leaves no transaction effect',async()=>{
 const f=await fixture();const controller=new AbortController();let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 try {
  const first=captureRetentionTransaction(f.pool,f.workspaceId,async()=>{entered();await held;return 'first';});
  await started;
  const second=captureRetentionTransaction(f.pool,f.workspaceId,async db=>{await db.query("INSERT INTO workspaces VALUES('should-not-exist')");return 'second';},controller.signal).then(value=>({value}),error=>({error}));
  controller.abort();const result=await second;
  expect(result).toHaveProperty('error');if('error' in result)expect(result.error.message).toBe('REQUEST_ABORTED');
  release();expect(await first).toBe('first');
  expect((await f.pool.query("SELECT 1 FROM workspaces WHERE id='should-not-exist'")).rowCount).toBe(0);
  expect(await captureRetentionTransaction(f.pool,f.workspaceId,async()=>true)).toBe(true);
 } finally {release?.();await f.pool.end();}
},30000);

test('cancellation before capture commit rolls back work and releases admission',async()=>{
 const f=await fixture();const controller=new AbortController();
 try {
  await expect(captureRetentionTransaction(f.pool,f.workspaceId,async db=>{
   await db.query("INSERT INTO workspaces VALUES('cancelled-capture')");controller.abort();return true;
  },controller.signal)).rejects.toThrow('REQUEST_ABORTED');
  expect((await f.pool.query("SELECT 1 FROM workspaces WHERE id='cancelled-capture'")).rowCount).toBe(0);
  expect(await captureRetentionTransaction(f.pool,f.workspaceId,async()=>true)).toBe(true);
 } finally {await f.pool.end();}
});

test('cancellation while a one-connection pool is exhausted returns promptly and releases the late checkout',async()=>{
 const f=await fixture(),single=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:1,connectionTimeoutMillis:1000});
 const held=await single.connect(),controller=new AbortController();
 try {
  const pending=captureRetentionTransaction(single,f.workspaceId,async()=>42,controller.signal).then(value=>({value}),error=>({error}));
  await new Promise(resolve=>setTimeout(resolve,25));controller.abort();
  const early=await Promise.race([pending,new Promise<'timeout'>(resolve=>setTimeout(()=>resolve('timeout'),250))]);
  held.release();await pending;
  expect(early).not.toBe('timeout');
  if(early!=='timeout'){expect(early).toHaveProperty('error');if('error' in early)expect(early.error.message).toBe('REQUEST_ABORTED');}
  expect((await single.query('SELECT 1 AS n')).rows[0].n).toBe(1);
 } finally {if(!(held as any).released)try{held.release();}catch{}await single.end();await f.pool.end();}
},30000);

test('cancellation while the mutation gate is busy does not wait for its holder or retain a connection',async()=>{
 const f=await fixture(),single=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:1,connectionTimeoutMillis:1000});
 const blocker=await f.pool.connect(),controller=new AbortController();
 try {
  await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(822025)');
  const pending=captureRetentionTransaction(single,f.workspaceId,async()=>42,controller.signal).then(value=>({value}),error=>({error}));
  await new Promise(resolve=>setTimeout(resolve,100));controller.abort();
  const early=await Promise.race([pending,new Promise<'timeout'>(resolve=>setTimeout(()=>resolve('timeout'),250))]);
  await blocker.query('ROLLBACK');await pending;
  expect(early).not.toBe('timeout');
  if(early!=='timeout'){expect(early).toHaveProperty('error');if('error' in early)expect(early.error.message).toBe('REQUEST_ABORTED');}
  expect(await captureRetentionTransaction(single,f.workspaceId,async()=>true)).toBe(true);
 } finally {await blocker.query('ROLLBACK').catch(()=>{});blocker.release();await single.end();await f.pool.end();}
},30000);

test('cancellation while the workspace row is busy rolls back without retaining either gate',async()=>{
 const f=await fixture(),single=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:1,connectionTimeoutMillis:1000});
 const blocker=await f.pool.connect(),controller=new AbortController();
 try {
  await blocker.query('BEGIN');await blocker.query('SELECT 1 FROM workspaces WHERE id=$1 FOR UPDATE',[f.workspaceId]);
  const pending=captureRetentionTransaction(single,f.workspaceId,async()=>42,controller.signal).then(value=>({value}),error=>({error}));
  await new Promise(resolve=>setTimeout(resolve,100));controller.abort();
  const early=await Promise.race([pending,new Promise<'timeout'>(resolve=>setTimeout(()=>resolve('timeout'),250))]);
  await blocker.query('ROLLBACK');await pending;
  expect(early).not.toBe('timeout');
  if(early!=='timeout'){expect(early).toHaveProperty('error');if('error' in early)expect(early.error.message).toBe('REQUEST_ABORTED');}
  expect(await captureRetentionTransaction(single,f.workspaceId,async()=>true)).toBe(true);
 } finally {await blocker.query('ROLLBACK').catch(()=>{});blocker.release();await single.end();await f.pool.end();}
},30000);


test('a crashed synthetic capture process releases both transaction-scoped gates',async()=>{
 const f=await fixture();
 const program=`import {Pool} from 'pg';const u=new URL(process.env.TEST_DATABASE_URL);if(!/^akh_server_test_[a-f0-9]{32}$/.test(u.pathname.slice(1)))throw Error('OWNED_TEST_DATABASE_REQUIRED');const p=new Pool({connectionString:u.href,max:1});const c=await p.connect();await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(822026)');await c.query('SELECT pg_advisory_xact_lock(822025)');process.stdout.write('READY\\n');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['-e',program],{env:process.env,stdio:['ignore','pipe','pipe']});let output='';
 const ended=new Promise<number|null>(resolve=>child.once('close',resolve));
 const ready=new Promise<void>((resolve,reject)=>{child.stdout.on('data',chunk=>{output+=String(chunk);if(output.includes('READY\n'))resolve();});child.once('error',reject);child.once('close',()=>{if(!output.includes('READY\n'))reject(Error('SYNTHETIC_CHILD_FAILED'));});});
 try {
  await Promise.race([ready,new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('SYNTHETIC_CHILD_TIMEOUT')),5000))]);
  child.kill('SIGKILL');await ended;
  const start=performance.now();expect(await captureRetentionTransaction(f.pool,f.workspaceId,async()=>true)).toBe(true);
  expect(performance.now()-start).toBeLessThan(5000);
 } finally {if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');await ended;await f.pool.end();}
},15000);

test('capture admission bounds the local wait queue and recovers after cancellation',async()=>{
 const f=await fixture();let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 const a=new AbortController(),b=new AbortController();
 try {
  const first=captureRetentionTransaction(f.pool,f.workspaceId,async()=>{entered();await held;return 1;});await started;
  const second=captureRetentionTransaction(f.pool,f.workspaceId,async()=>2,a.signal).then(value=>({value}),error=>({error}));
  const third=captureRetentionTransaction(f.pool,f.workspaceId,async()=>3,b.signal).then(value=>({value}),error=>({error}));
  await expect(captureRetentionTransaction(f.pool,f.workspaceId,async()=>4)).rejects.toThrow('RATE_LIMITED');
  a.abort();b.abort();const cancelled=await Promise.all([second,third]);
  expect(cancelled.every(result=>'error' in result&&result.error.message==='REQUEST_ABORTED')).toBe(true);
  release();expect(await first).toBe(1);
  expect(await captureRetentionTransaction(f.pool,f.workspaceId,async()=>5)).toBe(5);
 } finally {release?.();await f.pool.end();}
},30000);

test('cancellation during an active statement rolls back after that statement returns',async()=>{
 const f=await fixture(),controller=new AbortController();let entered!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;});
 try {
  const pending=captureRetentionTransaction(f.pool,f.workspaceId,async db=>{
   entered();await db.query('SELECT pg_sleep(0.3)');await db.query("INSERT INTO workspaces VALUES('cancelled-after-sql')");return true;
  },controller.signal).then(value=>({value}),error=>({error}));
  await started;controller.abort();const result=await pending;
  expect(result).toHaveProperty('error');if('error' in result)expect(result.error.message).toBe('REQUEST_ABORTED');
  expect((await f.pool.query("SELECT 1 FROM workspaces WHERE id='cancelled-after-sql'")).rowCount).toBe(0);
  expect(await captureRetentionTransaction(f.pool,f.workspaceId,async()=>true)).toBe(true);
 } finally {await f.pool.end();}
},30000);


test('cancellation stops further SQL after the in-flight statement returns',async()=>{
 const f=await fixture(),controller=new AbortController(),queries=spyOn(Client.prototype,'query');let entered!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;});
 try {
  const pending=captureRetentionTransaction(f.pool,f.workspaceId,async db=>{
   entered();await db.query('SELECT pg_sleep(0.3)');await db.query("INSERT INTO workspaces VALUES('should-not-be-issued')");return true;
  },controller.signal).then(value=>({value}),error=>({error}));
  await started;controller.abort();const result=await pending;
  expect(result).toHaveProperty('error');if('error' in result)expect(result.error.message).toBe('REQUEST_ABORTED');
  expect(queries.mock.calls.some((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('should-not-be-issued'))).toBe(false);
  expect((await f.pool.query("SELECT 1 FROM workspaces WHERE id='should-not-be-issued' ")).rowCount).toBe(0);
 } finally {queries.mockRestore();await f.pool.end();}
});

test('a checked-out client error is contained and its connection is discarded',async()=>{
 const f=await fixture();
 const program=`import {Pool} from 'pg';import {captureRetentionTransaction} from './server/retention/capture-admission.ts';const u=new URL(process.env.TEST_DATABASE_URL);if(!/^akh_server_test_[a-f0-9]{32}$/.test(u.pathname.slice(1)))throw Error('OWNED_TEST_DATABASE_REQUIRED');const p=new Pool({connectionString:u.href,max:1,connectionTimeoutMillis:1000});let failed=false;try{await captureRetentionTransaction(p,process.env.AKH_SYNTHETIC_WORKSPACE,async db=>{setTimeout(()=>db.emit('error',Error('synthetic disconnect')),10);await db.query('SELECT pg_sleep(0.1)');await db.query('SELECT 1');});}catch{failed=true;}if(!failed)throw Error('EXPECTED_CAPTURE_FAILURE');await p.query('SELECT 1');await p.end();process.stdout.write('SAFE\\n');`;
 const child=spawn(process.execPath,['-e',program],{env:{...process.env,AKH_SYNTHETIC_WORKSPACE:f.workspaceId},stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',chunk=>{output+=String(chunk);});
 try {const code=await new Promise<number|null>(resolve=>child.once('close',resolve));expect(code).toBe(0);expect(output).toContain('SAFE');}
 finally {if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');await f.pool.end();}
},15000);

test('a client error delivered during commit is not acknowledged as success',async()=>{
 const f=await fixture();const original=Client.prototype.query;let armed=false;
 const spy=spyOn(Client.prototype,'query').mockImplementation(function(this:Client,...args:any[]){
  const result=(original as any).apply(this,args);
  if(armed&&args[0]==='COMMIT'){
   armed=false;return Promise.resolve(result).then(value=>{this.emit('error',Error('synthetic commit disconnect'));return value;});
  }
  return result;
 } as any);
 try {
  await expect(captureRetentionTransaction(f.pool,f.workspaceId,async db=>{
   await db.query("INSERT INTO workspaces VALUES('commit-ambiguous-fixture')");armed=true;return true;
  })).rejects.toThrow('synthetic commit disconnect');
  // The commit may already have succeeded; a failure is not proof of rollback.
  expect((await f.pool.query("SELECT 1 FROM workspaces WHERE id='commit-ambiguous-fixture'")).rowCount).toBe(1);
  expect((await f.pool.query('SELECT 1 AS n')).rows[0].n).toBe(1);
 } finally {spy.mockRestore();await f.pool.end();}
});

test('cancellation during capture setup prevents the next setup query',async()=>{
 const f=await fixture(),controller=new AbortController(),original=Client.prototype.query;let armed=true;
 const spy=spyOn(Client.prototype,'query').mockImplementation(function(this:Client,...args:any[]){
  const result=(original as any).apply(this,args);
  if(armed&&args[0]==="SET LOCAL lock_timeout='5s'"){
   armed=false;return Promise.resolve(result).then(value=>{controller.abort();return value;});
  }
  return result;
 } as any);
 try {
  await expect(captureRetentionTransaction(f.pool,f.workspaceId,async()=>true,controller.signal)).rejects.toThrow('REQUEST_ABORTED');
  expect(spy.mock.calls.some((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('statement_timeout'))).toBe(false);
  expect((await f.pool.query('SELECT 1 AS n')).rows[0].n).toBe(1);
 } finally {spy.mockRestore();await f.pool.end();}
});
