import {expect,test} from "bun:test";
import * as Y from "yjs";
import {ApiError} from "./api";
import {SharedDraftClient,encodeShared,decodeShared} from "./realtime-client";
function initial() {const d=new Y.Doc();d.getText("body").insert(0,"base");return {id:"r",pageId:"p",baseVersion:1,committedRevision:1,state:encodeShared(Y.encodeStateAsUpdate(d)),content:"base",presence:[],checkedAt:"2026-11-17"};}
function gate<T>(){let resolve!:(v:T)=>void;return {promise:new Promise<T>(r=>{resolve=r;}),resolve};}
test("a late acknowledgement cannot mark newer local text saved; concurrent peer text survives",async()=>{
  const start=initial(),response=gate<any>();let posted:any;
  const api={post:async (_path:string,body:any)=>{posted=body;return response.promise;}};
  const client=new SharedDraftClient(api,"r",{...start,clientId:"c"},()=>{});
  client.edit("base A");expect(client.view.status).toBe("pending");
  const saving=client.sync();expect(client.view.status).toBe("saving");
  client.edit("base AB");
  const server=new Y.Doc();Y.applyUpdate(server,decodeShared(start.state));Y.applyUpdate(server,decodeShared(posted.update));server.getText("body").insert(0,"peer ");
  response.resolve({...start,committedRevision:2,state:encodeShared(Y.encodeStateAsUpdate(server)),content:server.getText("body").toString()});
  await saving;expect(client.view.status).toBe("pending");expect(client.view.content).toContain("peer ");expect(client.view.content).toContain("AB");client.dispose();
});
test("offline hides protected state, reconnect reauthorizes then restores memory-only unacknowledged changes",async()=>{
  const start=initial();let denied=false;
  const client=new SharedDraftClient({post:async(_path:string,body:any)=>{if(denied)throw new ApiError("revoked",403);const d=new Y.Doc();Y.applyUpdate(d,decodeShared(start.state));if(body.update)Y.applyUpdate(d,decodeShared(body.update));return {...start,committedRevision:2,state:encodeShared(Y.encodeStateAsUpdate(d)),content:d.getText("body").toString()};}},"r",{...start,clientId:"c"},()=>{});
  client.edit("base pending");client.setOnline(false);expect(client.view.status).toBe("offline");expect(client.view.content).toBe("");expect(client.view.presence).toEqual([]);
  client.setOnline(true);await client.sync();expect(client.view.content).toBe("base pending");expect(client.view.status).toBe("saved");
  denied=true;await client.sync();expect(client.view.status).toBe("revoked");expect(client.view.content).toBe("");expect(()=>client.edit("leak")).toThrow();
});
test("disposed scope rejects late responses and commit errors never produce saved state",async()=>{
  const start=initial(),response=gate<any>();
  const client=new SharedDraftClient({post:()=>response.promise},"r",{...start,clientId:"c"},()=>{});
  const request=client.sync();client.dispose();response.resolve(start);await request;expect(client.view.content).toBe("");expect(client.view.status).toBe("closed");
  const failing=new SharedDraftClient({post:async()=>{throw new Error("commit failed");}},"r",{...start,clientId:"c"},()=>{});
  failing.edit("base unsaved");await failing.sync();expect(failing.view.status).toBe("error");expect(failing.view.content).toBe("");failing.dispose();
});

test("a legal erasure fence closes the room without retrying pending text", async () => {
  let calls = 0;
  const client = new SharedDraftClient({post:async () => {
    calls++;
    throw new ApiError("withdrawn", 409, "ERASURE_PRODUCT_WRITES_FENCED");
  }}, "r", {...initial(), clientId: "c"}, () => {});
  client.edit("base pending");
  await client.sync();
  expect(client.view.status).toBe("revoked");
  expect(client.view.content).toBe("");
  await client.sync();
  expect(calls).toBe(1);
});

test("a response issued before an offline transition cannot reveal text after reconnect",async()=>{
  const start=initial(),response=gate<any>();let calls=0;
  const client=new SharedDraftClient({post:async()=>{calls++;if(calls===1)return response.promise;throw new ApiError("revoked",403);}},"r",{...start,clientId:"c"},()=>{});
  const stale=client.sync();client.setOnline(false);client.setOnline(true);
  response.resolve(start);await stale;
  expect(client.view.content).toBe("");expect(client.view.status).toBe("reconnecting");
  await client.sync();expect(client.view.status).toBe("revoked");expect(client.view.content).toBe("");
});

test("reconnection keeps the editor unavailable until the new response is authorized",async()=>{
  const start=initial(),response=gate<any>();const client=new SharedDraftClient({post:()=>response.promise},"r",{...start,clientId:"c"},()=>{});
  client.edit("base unacknowledged");client.setOnline(false);client.setOnline(true);const pending=client.sync();
  expect(client.view.content).toBe("");expect(client.view.status).toBe("reconnecting");expect(()=>client.edit("replace hidden text")).toThrow("SHARED_EDITOR_UNAVAILABLE");
  response.resolve(start);await pending;expect(client.view.content).toBe("base unacknowledged");client.dispose();
});

test("small edits of a large authorized snapshot use a bounded delta rather than resending the full document",async()=>{
  const server=new Y.Doc();server.getText("body").insert(0,"가".repeat(50000));
  const start={...initial(),content:server.getText("body").toString(),state:encodeShared(Y.encodeStateAsUpdate(server))};
  const client=new SharedDraftClient({post:async(_path,body:any)=>{
    if(decodeShared(body.update).byteLength>131072)throw Error("update too large");
    Y.applyUpdate(server,decodeShared(body.update));return {...start,committedRevision:2,state:encodeShared(Y.encodeStateAsUpdate(server)),content:server.getText("body").toString()};
  }},"r",{...start,clientId:"c"},()=>{});
  client.edit(start.content+" small edit");await client.sync();expect(client.view.status).toBe("saved");expect(server.getText("body").toString()).toBe(start.content+" small edit");client.dispose();
});
