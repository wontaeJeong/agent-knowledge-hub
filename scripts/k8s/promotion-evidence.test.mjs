import test from "node:test";
import assert from "node:assert/strict";
import { stageIdentity, validateStageEvidence, smokeStage } from "./promotion-evidence.mjs";
const image = "registry.test/akh@sha256:" + "a".repeat(64);
const stage = {metadata:{uid:"stage-uid",generation:4},spec:{replicas:1,template:{spec:{containers:[{name:"app",image}]}}},status:{observedGeneration:4,replicas:1,availableReplicas:1,updatedReplicas:1,readyReplicas:1,conditions:[{type:"Available",status:"True"}]}};
const now = Date.now();
const record = {version:1,stage:{uid:"stage-uid",generation:4,image},smoke:{pageId:"fixture",version:3,checkedAt:new Date(now).toISOString()},backup:{version:1,backupId:"edb4c586-8698-46a5-81a3-3ea7cb403937",database:"knowledge",systemIdentifier:"12345",archiveSha256:"c".repeat(64),databaseSha256:"b".repeat(64),verifiedAt:new Date(now).toISOString(),capturedAt:new Date(now-3000).toISOString(),restoreMs:235},imageVerification:{image,verifiedAt:new Date(now).toISOString()}};
const object = {immutable:true,data:{"evidence.json":JSON.stringify(record)}};
test("promotion binds a fully ready, observed STG generation, recent restored backup and business read",()=>{
  assert.deepEqual(stageIdentity(stage,image),record.stage);
  assert.doesNotThrow(()=>validateStageEvidence(stage,image,object,now));
  for(const status of [{readyReplicas:0},{observedGeneration:3},{updatedReplicas:0},{unavailableReplicas:1}])
    assert.throws(()=>validateStageEvidence({...stage,status:{...stage.status,...status}},image,object,now));
  for(const changed of [{stage:{...record.stage,uid:"recreated"}},{stage:{...record.stage,generation:3}},{smoke:null},{backup:{...record.backup,verifiedAt:"bad"}},{imageVerification:null}])
    assert.throws(()=>validateStageEvidence(stage,image,{...object,data:{"evidence.json":JSON.stringify({...record,...changed})}},now));
  assert.throws(()=>validateStageEvidence(stage,image,{...object,immutable:false},now));
  assert.throws(()=>validateStageEvidence(stage,image,object,now+86400000));
});
test("stage smoke requires anonymous denial and expected authenticated page/version",async()=>{
  const read = async (url, opts) => new Response(opts.headers?.authorization ? JSON.stringify({id:"fixture",version:{number:3}}) : "{}", {status: opts.headers?.authorization ? 200 : 401});
  assert.equal((await smokeStage("https://stage.test","fixture","synthetic",read)).version,3);
  await assert.rejects(smokeStage("https://stage.test","another","synthetic",read));
  await assert.rejects(smokeStage("https://stage.test","fixture","synthetic",async()=>new Response("{}")));
});
