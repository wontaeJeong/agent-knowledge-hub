import { expect, spyOn, test } from 'bun:test';
import { createServer } from 'node:http';
import { Client } from 'pg';
import * as oidc from 'openid-client';
import { fixture, adoptFixture } from '../test-support';
import { OidcAuth, sessionHash } from '../runtime/auth';
import { createRuntimeHandler } from '../runtime/http';
import { RuntimeService } from '../runtime/knowledge';

test('an aborted authenticated HTTP preview stops admission retries without holding a pool connection',async()=>{
 const f=await fixture();await adoptFixture(f.pool,f.workspaceId);
 const provider=createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({sub:'fixture-owner',groups:['members']}));});
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const issuer=`http://127.0.0.1:${(provider.address() as {port:number}).port}`;
 const config=new oidc.Configuration({issuer,userinfo_endpoint:issuer+'/userinfo'},'client','synthetic-secret');oidc.allowInsecureRequests(config);
 const auth=new OidcAuth(f.pool,config,'http://localhost',f.workspaceId,{members:'editor'});
 await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,'fixture-owner','csrf',now()+interval '1 hour','fixture-owner','fixture-owner')",[sessionHash('fixture-owner'),f.workspaceId]);
 const app=createServer(createRuntimeHandler({pool:f.pool,service:new RuntimeService(f.pool),auth,origin:'http://localhost',workspaceId:f.workspaceId}));
 await new Promise<void>(resolve=>app.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${(app.address() as {port:number}).port}/api/v1/retention/pruning/preview`;
 const blocker=await f.pool.connect(),queries=spyOn(Client.prototype,'query');const controller=new AbortController();
 const attempts=()=>queries.mock.calls.filter((args:unknown[])=>typeof args[0]==='string'&&args[0].includes('pg_try_advisory_xact_lock')).length;
 try {
  await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(822026)');
  const request=fetch(base,{method:'POST',headers:{Cookie:'akh_session=fixture-owner',Origin:'http://localhost','X-CSRF-Token':'csrf','Content-Type':'application/json'},body:JSON.stringify({selection:[{kind:'attachment-version',slotId:'synthetic',revision:1}]}),signal:controller.signal}).catch(()=>undefined);
  const until=Date.now()+5000;while(!attempts()&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
  expect(attempts()).toBeGreaterThan(0);controller.abort();await request;
  await new Promise(resolve=>setTimeout(resolve,200));const after=attempts();
  await new Promise(resolve=>setTimeout(resolve,200));expect(attempts()).toBe(after);
  expect((await f.pool.query('SELECT 1 AS n')).rows[0].n).toBe(1);
 } finally {
  controller.abort();queries.mockRestore();await blocker.query('ROLLBACK');blocker.release();
  app.closeAllConnections();provider.closeAllConnections();await new Promise<void>(r=>app.close(()=>r()));await new Promise<void>(r=>provider.close(()=>r()));await f.pool.end();
 }
},30000);
