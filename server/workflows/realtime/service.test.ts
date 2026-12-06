import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, test, expect, spyOn } from "bun:test";
import * as Y from "yjs";
import { fixture, adoptFixture, page, source } from "../../test-support";
import { RuntimeService } from "../../runtime/knowledge";
import { WorkflowService } from "../service";
import { handleWorkflowRoute } from "../http";
import { authorizeInTransaction } from "../../access/index";
import type { Context } from "../../service";
import { approve, publish } from "../../publication";
import { inventory } from "../../retention/inventory";
import { transaction } from "../../database";
import { selectErasureRows,previewErasure,executeErasure,replayProductErasure } from "../../operations/erasure";
import { OperationsService } from "../../operations/service";
import { VersionService } from "../versions/service";
import { mergeSharedState } from "./crdt";
let f: Awaited<ReturnType<typeof fixture>>, workflows: WorkflowService;
let a: Context, b: Context;
beforeEach(async () => {
  f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  workflows = new WorkflowService(f.pool, new RuntimeService(f.pool), authorizeInTransaction);
  const context = async (principalId: string): Promise<Context> => {
    const sessionId = `${f.workspaceId}-${principalId}`;
    await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour',$3,'fixture')", [sessionId,f.workspaceId,principalId]);
    return {workspaceId:f.workspaceId,principalId,authorization:{sessionId,revalidate:async()=>{},assertSession:async(db)=>{
      if (!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND principal_id=$2 AND expires_at>now()",[sessionId,principalId])).rowCount) throw Error("UNAUTHENTICATED");
    }}};
  };
  a=await context("editor"); b=await context("reviewer");
});
afterEach(async()=>{await f?.pool.end();});
async function call(ctx:Context,path:string,body:unknown={},method="POST") {
  let result:any;
  const handled=await handleWorkflowRoute({method,path:"/api/v1/workflows"+path,body,ctx,send:(_status,data)=>{result=data;}},workflows);
  expect(handled,"shared draft route must be connected").toBe(true);
  return result;
}
const state=(doc:Y.Doc)=>Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
const doc=(encoded:string)=>{const d=new Y.Doc();Y.applyUpdate(d,Buffer.from(encoded,"base64"));return d;};
async function room() {return call(a,"/shared-rooms",{pageId:"topic",baseVersion:1});}
test("two authenticated humans merge concurrent text, durable acknowledgements and replay without publishing",async()=>{
  const r=await room();
  const ca=await call(a,`/shared-rooms/${r.id}/join`);
  const cb=await call(b,`/shared-rooms/${r.id}/join`);
  const da=doc(ca.state),db=doc(cb.state);
  da.getText("body").insert(0,"alpha "); db.getText("body").insert(0,"beta ");
  const [ra,rb]=await Promise.all([call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId,update:state(da)}),call(b,`/shared-rooms/${r.id}/sync`,{clientId:cb.clientId,update:state(db)})]);
  expect(ra.committedRevision).toBeGreaterThan(1);expect(rb.committedRevision).toBeGreaterThan(1);
  const latest=await call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId});
  expect(latest.content).toContain("alpha ");expect(latest.content).toContain("beta ");
  expect(latest.presence.map((p:any)=>p.principalId).sort()).toEqual(["editor","reviewer"]);
  expect((await call(b,`/shared-rooms/${r.id}/sync`,{clientId:cb.clientId,update:state(db)})).committedRevision).toBe(latest.committedRevision);
  const stored=(await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,r.id])).rows[0].data;
  expect(stored.content).toBe(latest.content);expect(stored.contributors.sort()).toEqual(["editor","reviewer"]);
  expect((await workflows.runtime.core.readPage(f.ctx,"topic")).version.content).toBe(page.versions[0].content);
  await expect(call(b,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId,update:state(db)})).rejects.toThrow("NOT_FOUND");
  await expect(call({...a,credentialId:"machine"},`/shared-rooms/${r.id}/join`)).rejects.toThrow("FORBIDDEN");
});
test("malformed, nested, oversized and hidden CRDT changes never commit",async()=>{
  const r=await room(),c=await call(a,`/shared-rooms/${r.id}/join`);
  for(const update of ["AAAA", Buffer.from([255,255,255]).toString("base64")])
    await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update})).rejects.toThrow("INVALID_SHARED_UPDATE");
  const bad=doc(c.state);bad.getMap("control").set("owner","attacker");
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update:state(bad)})).rejects.toThrow("INVALID_SHARED_UPDATE");
  const nested=doc(c.state);nested.getText("body").insertEmbed(0,{payload:"hidden"});
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update:state(nested)})).rejects.toThrow("INVALID_SHARED_UPDATE");
  const big=doc(c.state);big.getText("body").insert(0,"x".repeat(100001));
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update:state(big)})).rejects.toThrow("INVALID_SHARED_UPDATE");
  const latest=await call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId});expect(latest.content).toBe("기존 내용");expect(latest.committedRevision).toBe(1);
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,contributors:["reader"]})).rejects.toThrow();
});
test("current ACL and whole historical link lineage govern body, presence, writes and erasure",async()=>{
  const r=await room(),ca=await call(a,`/shared-rooms/${r.id}/join`),cb=await call(b,`/shared-rooms/${r.id}/join`);
  // Narrow B is readable by a but cannot flow into broad A or its peers.
  await f.pool.query("INSERT INTO resources VALUES($1,'page','narrow'),($1,'source','narrow-source')",[f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'page','narrow','editor'),($1,'source','narrow-source','editor')",[f.workspaceId]);
  await f.pool.query("INSERT INTO sources(workspace_id,id,data) VALUES($1,'narrow-source',$2)",[f.workspaceId,{...source,id:"narrow-source"}]);
  await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,'narrow',$2)",[f.workspaceId,{...page,id:"narrow"}]);
  await f.pool.query("INSERT INTO versions VALUES($1,'narrow',1,$2)",[f.workspaceId,{...page.versions[0],sourceIds:["narrow-source"]}]);
  const d=doc(ca.state);d.getText("body").insert(0,`[B](/?app=1&space=${f.workspaceId}&document=narrow)`);
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId,update:state(d)})).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",[f.workspaceId]);
  await expect(call(b,`/shared-rooms/${r.id}/sync`,{clientId:cb.clientId})).rejects.toThrow("NOT_FOUND");
  const next=await call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId});expect(next.presence.map((p:any)=>p.principalId)).toEqual(["editor"]);
  await f.pool.query("DELETE FROM runtime_sessions WHERE id=$1",[a.authorization!.sessionId]);
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId})).rejects.toThrow("UNAUTHENTICATED");
  const rows=await transaction(f.pool,f.workspaceId,db=>inventory(db,f.workspaceId));
  const selected=selectErasureRows(rows,{kind:"source",id:source.id});
  expect(selected.filter(x=>x.table==="workflow_shared_rooms")).toHaveLength(1);
  expect(selected.filter(x=>x.table==="workflow_shared_presence")).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain("기존 내용");
});
test("trusted contributors cannot independently approve or satisfy quorum; third human can publish",async()=>{
  await f.pool.query("INSERT INTO access_reviewers(workspace_id,principal_id) VALUES($1,'fixture-owner')",[f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'page','topic','fixture-owner'),($1,'source','source-a','fixture-owner')",[f.workspaceId]);
  const r=await room(),ca=await call(a,`/shared-rooms/${r.id}/join`),cb=await call(b,`/shared-rooms/${r.id}/join`);
  const da=doc(ca.state);da.getText("body").insert(0,"작성 A ");
  await call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId,update:state(da)});
  const db=doc(cb.state);db.getText("body").insert(0,"작성 B ");
  const saved=await call(b,`/shared-rooms/${r.id}/sync`,{clientId:cb.clientId,update:state(db)});
  const proposal=await call(a,`/shared-rooms/${r.id}/submit`,{expectedRevision:saved.committedRevision,reason:"공동 검토"});
  await expect(approve(f.pool,b,proposal.id,proposal.hash)).rejects.toThrow("FORBIDDEN");
  await expect(approve(f.pool,a,proposal.id,proposal.hash)).rejects.toThrow("FORBIDDEN");
  const third={workspaceId:f.workspaceId,principalId:"fixture-owner"};
  await approve(f.pool,third,proposal.id,proposal.hash);
  expect((await publish(f.pool,third,proposal.id,proposal.hash,"shared-publication")).versions.topic).toBe(2);
  const batch=(await f.pool.query("SELECT data FROM batches WHERE workspace_id=$1 AND id=$2",[f.workspaceId,proposal.id])).rows[0].data;
  expect(batch.contributorIds.sort()).toEqual(["editor","reviewer"]);
});

test("contributors remain ineligible after a partial decision derives a proposal", async () => {
  await f.pool.query("INSERT INTO access_reviewers VALUES($1,'fixture-owner')", [f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'page','topic','fixture-owner'),($1,'source','source-a','fixture-owner')", [f.workspaceId]);
  const r = await room();
  const c = await call(b, `/shared-rooms/${r.id}/join`);
  const edit = doc(c.state);
  edit.getText("body").insert(0, "작성 B ");
  const saved = await call(b, `/shared-rooms/${r.id}/sync`, {clientId:c.clientId, update:state(edit)});
  const proposal = await call(a, `/shared-rooms/${r.id}/submit`, {expectedRevision:saved.committedRevision, reason:"공동 검토"});
  const versions = new VersionService(f.pool, authorizeInTransaction);
  const pick = {batchId:proposal.id, expectedHash:proposal.hash, pageIds:["topic"], decision:"approve"};
  await expect(versions.previewDecision(b, pick)).rejects.toThrow("FORBIDDEN");
  const owner = {workspaceId:f.workspaceId, principalId:"fixture-owner"};
  const derived = await versions.decideSelection(owner, {...pick, reasons:{topic:"선택 범위 검토"}});
  expect(derived.status).toBe("pending");
  await expect(approve(f.pool, b, derived.batchId!, derived.hash!)).rejects.toThrow("FORBIDDEN");
  await approve(f.pool, owner, derived.batchId!, derived.hash!);
});

test("a normal large Markdown replacement can be edited again after commit", async () => {
  const seed = new Y.Doc();
  seed.getText("body").insert(0, "a".repeat(70_000));
  const original = state(seed);
  const vector = Y.encodeStateVector(seed);
  seed.getText("body").delete(0, 70_000);
  seed.getText("body").insert(0, "b".repeat(40_000));
  const first = await mergeSharedState(original, Buffer.from(Y.encodeStateAsUpdate(seed, vector)).toString("base64"));
  expect(first.content.length).toBe(40_000);
  const next = doc(first.state);
  const acknowledged = Y.encodeStateVector(next);
  next.getText("body").insert(40_000, " 다음 입력");
  const result = await mergeSharedState(first.state, Buffer.from(Y.encodeStateAsUpdate(next, acknowledged)).toString("base64"));
  expect(result.content.endsWith(" 다음 입력")).toBe(true);
});

test("a concurrent retry of the same room revision returns one review proposal", async () => {
  const r = await room();
  const c = await call(a, `/shared-rooms/${r.id}/join`);
  const edit = doc(c.state);
  edit.getText("body").insert(0, "공동 편집 ");
  const saved = await call(a, `/shared-rooms/${r.id}/sync`, {clientId:c.clientId, update:state(edit)});
  const path = `/shared-rooms/${r.id}/submit`;
  const input = {expectedRevision:saved.committedRevision, reason:"공동 검토"};
  const proposals = await Promise.all([call(a,path,input),call(a,path,input)]);
  expect(proposals[0].id).toBe(proposals[1].id);
  expect(proposals[0].hash).toBe(proposals[1].hash);
  await expect(call(a,path,{...input,reason:"다른 이유"})).rejects.toThrow("STALE_VERSION");
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='editor'", [f.workspaceId]);
  await expect(call(a,path,input)).rejects.toThrow("NOT_FOUND");
});

test("a source revocation after commit prevents the snapshot response",async()=>{
  const r=await room(),c=await call(b,`/shared-rooms/${r.id}/join`);
  let checks=0;
  const revoking={...b,authorization:{...b.authorization!,revalidate:async()=>{
    if(++checks===2)await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",[f.workspaceId]);
  }}};
  await expect(call(revoking,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId})).rejects.toThrow();
});

test("the response presence projection excludes peers revoked after commit",async()=>{
  const r=await room(),ca=await call(a,`/shared-rooms/${r.id}/join`);await call(b,`/shared-rooms/${r.id}/join`);
  let checks=0;
  const ctx={...a,authorization:{...a.authorization!,revalidate:async()=>{if(++checks===2)await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",[f.workspaceId]);}}};
  const response=await call(ctx,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId});
  expect(response.presence.map((p:any)=>p.principalId)).toEqual(["editor"]);
});
test("oversized initial published text cannot allocate an unusable shared room",async()=>{
  await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1",[f.workspaceId,"x".repeat(100001)]);
  await expect(room()).rejects.toThrow("INVALID_SHARED_UPDATE");
  expect((await f.pool.query("SELECT 1 FROM workflow_shared_rooms WHERE workspace_id=$1",[f.workspaceId])).rowCount).toBe(0);
});
test("leases recover after expiry, enforce per-session ownership and bound admission",async()=>{
  const r=await room(),ca=await call(a,`/shared-rooms/${r.id}/join`),cb=await call(b,`/shared-rooms/${r.id}/join`);
  await f.pool.query("UPDATE workflow_shared_presence SET expires_at=now()-interval '1 minute' WHERE workspace_id=$1 AND id=$2",[f.workspaceId,ca.clientId]);
  expect((await call(b,`/shared-rooms/${r.id}/sync`,{clientId:cb.clientId})).presence.map((p:any)=>p.principalId)).toEqual(["reviewer"]);
  expect((await call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId})).presence).toHaveLength(2);
  await expect(call(f.reader,`/shared-rooms/${r.id}/join`)).rejects.toThrow("FORBIDDEN");
  // Freeze only the rate bucket clock; PostgreSQL lease/session time remains real.
  const bucketClock=spyOn(Date,"now").mockReturnValue(Date.now());
  try {
    await f.pool.query("UPDATE workflow_shared_presence SET rate_second=$3,rate_count=10 WHERE workspace_id=$1 AND id=$2",[f.workspaceId,ca.clientId,Math.floor(Date.now()/1000)]);
    await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId})).rejects.toThrow("RATE_LIMITED");
  } finally {bucketClock.mockRestore();}
  for(let i=0;i<14;i++)await f.pool.query("INSERT INTO workflow_shared_presence(workspace_id,room_id,id,principal_id,session_id,expires_at) VALUES($1,$2,$3,'editor',$4,now()+interval '1 hour')",[f.workspaceId,r.id,randomUUID(),a.authorization!.sessionId]);
  await expect(call(a,`/shared-rooms/${r.id}/join`)).rejects.toThrow("SHARED_ROOM_LIMIT");
  await f.pool.query("UPDATE workflow_shared_presence SET expires_at=now()-interval '1 minute' WHERE workspace_id=$1 AND id=$2",[f.workspaceId,ca.clientId]);
  await call(b, `/shared-rooms/${r.id}/join`);
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:ca.clientId})).rejects.toThrow("SHARED_ROOM_LIMIT");
});
test("a deferred database commit error never acknowledges or changes persisted text",async()=>{
  const r=await room(),c=await call(a,`/shared-rooms/${r.id}/join`),d=doc(c.state);d.getText("body").insert(0,"uncommitted ");
  await f.pool.query("CREATE FUNCTION realtime_commit_failure() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'commit failed'; END$$");
  await f.pool.query("CREATE CONSTRAINT TRIGGER realtime_fail_commit AFTER UPDATE ON workflow_shared_rooms DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION realtime_commit_failure()");
  try{await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update:state(d)})).rejects.toThrow("commit failed");}
  finally{await f.pool.query("DROP TRIGGER realtime_fail_commit ON workflow_shared_rooms");await f.pool.query("DROP FUNCTION realtime_commit_failure()");}
  const saved=await call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId});expect(saved.content).toBe("기존 내용");expect(saved.committedRevision).toBe(1);
});
test("legal holds block source erasure and approved erasure scrubs shared text, CRDT and restored copies",async()=>{
  const r=await room(),c=await call(a,`/shared-rooms/${r.id}/join`),d=doc(c.state);d.getText("body").insert(0,"shared private text ");
  await call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,update:state(d)});
  const before=(await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,r.id])).rows[0].data;
  await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",[f.workspaceId]);
  const ops=new OperationsService(f.pool,authorizeInTransaction),admin={workspaceId:f.workspaceId,principalId:"fixture-owner"},request={scope:"resource",resource:{kind:"source",id:"source-a"}};
  await f.pool.query("INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,active,placed_by) VALUES($1,'shared-hold','page','topic',true,'fixture-owner')",[f.workspaceId]);
  const held=await previewErasure(ops,admin,request);expect(held.legalHold).toBe(true);
  await expect(executeErasure(ops,admin,{...request,previewHash:held.previewHash,confirm:"ERASE_PREVIEWED_RESOURCE_LINEAGE"})).rejects.toThrow("LEGAL_HOLD");
  await f.pool.query("UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1",[f.workspaceId]);
  const preview=await previewErasure(ops,admin,request);expect(preview.counts.workflow_shared_rooms).toBe(1);expect(preview.counts.workflow_shared_presence).toBe(1);
  await executeErasure(ops,admin,{...request,previewHash:preview.previewHash,confirm:"ERASE_PREVIEWED_RESOURCE_LINEAGE"});
  const after=(await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,r.id])).rows[0].data;
  expect(after.content).not.toContain("shared private text");expect(after.crdtState).not.toBe(before.crdtState);
  await f.pool.query("WITH fence AS (SELECT set_config('akh.shared_room_fence','1',true)) UPDATE workflow_shared_rooms SET data=$3 FROM fence WHERE workspace_id=$1 AND id=$2",[f.workspaceId,r.id,before]);
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId})).rejects.toThrow();
  await transaction(f.pool,f.workspaceId,db=>replayProductErasure(db,f.workspaceId,[{kind:"source",id:"source-a"}]));
  expect(JSON.stringify((await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[f.workspaceId,r.id])).rows)).not.toContain(before.crdtState);
});

test("retained source withdrawal blocks later shared snapshots",async()=>{
  const r=await room(),c=await call(a,`/shared-rooms/${r.id}/join`);
  await f.pool.query("INSERT INTO resources VALUES($1,'source','additional')",[f.workspaceId]);
  await f.pool.query("INSERT INTO sources(workspace_id,id,data) VALUES($1,'additional',$2)",[f.workspaceId,{...source,id:"additional"}]);
  await f.pool.query("INSERT INTO resource_readers SELECT $1,'source','additional',principal_id FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic'",[f.workspaceId]);
  await call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId,sourceIds:["additional"]});
  await workflows.withdrawSource(b,"additional","withdraw historical input");
  await expect(call(a,`/shared-rooms/${r.id}/sync`,{clientId:c.clientId})).rejects.toThrow("NOT_FOUND");
});
test("schema drift in shared private storage makes the retention graph fail closed",async()=>{
  await f.pool.query("ALTER TABLE workflow_shared_rooms ADD COLUMN unclassified_dependency text");
  try{await expect(transaction(f.pool,f.workspaceId,db=>inventory(db,f.workspaceId))).rejects.toThrow("RETENTION_GRAPH_UNSUPPORTED");}
  finally{await f.pool.query("ALTER TABLE workflow_shared_rooms DROP COLUMN unclassified_dependency");}
});

test("multibyte seed content must fit the canonical binary state budget",async()=>{
  await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1",[f.workspaceId,"가".repeat(100000)]);
  await expect(room()).rejects.toThrow("INVALID_SHARED_UPDATE");
});
