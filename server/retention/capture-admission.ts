import type {Pool,PoolClient} from 'pg';
import {MUTATION_GATE} from '../operations/gate';

// Separate transaction-scoped admission, always acquired BEFORE the existing
// mutation gate. It does not replace or weaken that gate.
export const SHARED_CAPTURE_ADMISSION=822026;
type Waiter={finish:(admitted:boolean)=>void;timer:ReturnType<typeof setTimeout>;signal?:AbortSignal;abort?:()=>void};
let active=false;
const waiters:Waiter[]=[];
function checkAbort(signal?:AbortSignal) {if(signal?.aborted)throw Error('REQUEST_ABORTED');}
async function acquireLocal(signal?:AbortSignal):Promise<boolean> {
 checkAbort(signal);
 if(!active){active=true;return true;}
 if(waiters.length>=2)return false;
 return new Promise(resolve=>{
  const waiter:Waiter={finish:(admitted)=>{
    clearTimeout(waiter.timer);if(waiter.abort)waiter.signal?.removeEventListener('abort',waiter.abort);resolve(admitted);
   },timer:setTimeout(()=>{const i=waiters.indexOf(waiter);if(i>=0){waiters.splice(i,1);waiter.finish(false);}},14000),signal};
  waiter.abort=()=>{const i=waiters.indexOf(waiter);if(i>=0){waiters.splice(i,1);waiter.finish(false);}};
  waiters.push(waiter);signal?.addEventListener('abort',waiter.abort,{once:true});
  if(signal?.aborted)waiter.abort();
 });
}
function releaseLocal(){const next=waiters.shift();if(next)next.finish(true);else active=false;}
async function pause(signal?:AbortSignal) {
 checkAbort(signal);
 await new Promise<void>((resolve,reject)=>{
  const done=()=>{signal?.removeEventListener('abort',abort);resolve();};
  const timer=setTimeout(done,50);
  const abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(Error('REQUEST_ABORTED'));};
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 });
}

/** Abort a queued checkout promptly. Keep the local admission slot until the
 * pending checkout settles, so repeated cancellations cannot build an
 * unbounded pool queue. A late client is returned immediately. */
async function connectWithAbort(pool:Pool,signal:AbortSignal|undefined,onDetached:()=>void):Promise<PoolClient> {
 if(!signal)return pool.connect();
 checkAbort(signal);
 const pending=pool.connect();
 return new Promise((resolve,reject)=>{
  let done=false;
  const abort=()=>{
   if(done)return;done=true;signal.removeEventListener('abort',abort);onDetached();
   pending.then(client=>{try{client.release();}finally{releaseLocal();}},()=>releaseLocal()).catch(()=>{});
   reject(Error('REQUEST_ABORTED'));
  };
  pending.then(client=>{if(done)return;done=true;signal.removeEventListener('abort',abort);resolve(client);},error=>{
   if(done)return;done=true;signal.removeEventListener('abort',abort);reject(error);
  });
  signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
 });
}

/** No connection is kept while another process owns admission. Successful
 * admission and capture use one client/transaction, including for a pool of 1. */
export async function captureRetentionTransaction<T>(pool:Pool,workspaceId:string,work:(db:PoolClient)=>Promise<T>,signal?:AbortSignal):Promise<T> {
 if(!(await acquireLocal(signal))){checkAbort(signal);throw Error('RATE_LIMITED');}
 let detached=false;
 try {
  const deadline=performance.now()+14000;
  while(performance.now()<=deadline) {
   checkAbort(signal);
   const db=await connectWithAbort(pool,signal,()=>{detached=true;});let begun=false;let releaseError:Error|undefined;
   let clientError:Error|undefined;
   const onClientError=(error:Error)=>{clientError??=error instanceof Error?error:Error('CAPTURE_CONNECTION_FAILED');};
   db.on('error',onClientError);
   const query=db.query;
   // Check before every capture SQL, including setup. An in-flight statement
   // completes normally; rollback bypasses this wrapper after cancellation.
   (db as {query:typeof db.query}).query=((...args:unknown[])=>{
    checkAbort(signal);if(clientError)throw clientError;return (query as any).apply(db,args);
   }) as typeof db.query;
   try {
    checkAbort(signal);await db.query('BEGIN');begun=true;
    await db.query("SET LOCAL lock_timeout='5s'");await db.query("SET LOCAL statement_timeout='15s'");
    const admission=await db.query('SELECT pg_try_advisory_xact_lock($1) AS admitted',[SHARED_CAPTURE_ADMISSION]);
    const gate=admission.rows[0]?.admitted
      ? await db.query('SELECT pg_try_advisory_xact_lock($1) AS acquired',[MUTATION_GATE]) : undefined;
    if(!gate?.rows[0]?.acquired){await db.query('ROLLBACK');begun=false;}
    else {
     checkAbort(signal);
     let exists:boolean|undefined;
     try {exists=!!(await db.query('SELECT 1 FROM workspaces WHERE id=$1 FOR UPDATE NOWAIT',[workspaceId])).rowCount;}
     catch(error) {
      if(error instanceof Error&&'code' in error&&error.code==='55P03'){await db.query('ROLLBACK');begun=false;}
      else throw error;
     }
     if(begun) {
      if(!exists)throw Error('NOT_FOUND');
      const result=await work(db);
      checkAbort(signal);if(clientError)throw clientError;
      await db.query('COMMIT');begun=false;if(clientError)throw clientError;checkAbort(signal);return result;
     }
    }
   } catch(error) {
    db.query=query;
    if(clientError)releaseError=clientError;
    else if(begun)try{await db.query('ROLLBACK');}catch{releaseError=Error('CAPTURE_ROLLBACK_FAILED');}
    throw error;
   } finally {db.query=query;db.off('error',onClientError);db.release(releaseError??clientError);}
   await pause(signal);
  }
  throw Error('RATE_LIMITED');
 } finally {if(!detached)releaseLocal();}
}
