import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { observe } from "./external-monitor.mjs";

const kube = (...args) => execFileSync("kubectl", ["--context","kind-knowledge-hub-dev","-n","agent-knowledge-hub-local",...args], {encoding:"utf8"});
const app = "http://127.0.0.1:28080";
const root = await mkdtemp(join(tmpdir(),"disposable-akh-observer-"));
const key = join(root,"tls.key"), cert = join(root,"tls.crt");
const relayToken = randomUUID();
const token = Buffer.from(kube("get","secret","knowledge-secrets","-o","jsonpath={.data.AKH_METRICS_TOKEN}"),"base64").toString();
assert.ok(token.length>=32);
execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1","-keyout",key,"-out",cert],{stdio:"ignore"});
const events = [];
const service = createServer({cert:await readFile(cert),key:await readFile(key)},async(req,res)=>{
  try {
    if(req.method==="GET" && ["/readyz","/metrics"].includes(req.url)) {
      const result=await fetch(app+req.url,{headers:req.url==="/metrics"?{authorization:req.headers.authorization??""}:{},signal:AbortSignal.timeout(3000)});
      res.writeHead(result.status);res.end(await result.text());return;
    }
    if(req.method==="POST" && req.url==="/relay" && req.headers.authorization==="Bearer "+relayToken) {
      const chunks=[];for await (const chunk of req)chunks.push(chunk);
      const event=JSON.parse(Buffer.concat(chunks).toString());
      if(["READINESS_FAILED","RECOVERED","TELEMETRY_DELAYED","ALERT_DELIVERY_DELAYED"].includes(event.code) && req.headers["idempotency-key"]===event.id) {
        events.push(event.code);console.log("Independent receiver",new Date().toISOString(),event.code);
        res.writeHead(204);res.end();return;
      }
    }
    res.writeHead(403);res.end();
  } catch {res.writeHead(503);res.end();}
});
async function until(check) {
  for(let i=0;i<90;i++){if(await check())return;await setTimeout(1000);}
  throw Error("Condition did not become true after 90 seconds");
}
service.listen(0,"127.0.0.1");await once(service,"listening");
const origin="https://127.0.0.1:"+service.address().port;
let observer;
try {
  await until(async()=> (await observe(app,token,180))==="RECOVERED");
  observer=spawn(process.execPath,["scripts/k8s/external-monitor.mjs"],{env:{...process.env,NODE_EXTRA_CA_CERTS:cert,APP_ORIGIN:origin,AKH_EXTERNAL_MONITOR_STATE:join(root,"state"),AKH_METRICS_TOKEN:token,AKH_ALERT_RELAY_URL:origin+"/relay",AKH_ALERT_ALLOWED_ORIGINS:JSON.stringify([origin]),AKH_ALERT_RELAY_TOKEN:relayToken,AKH_EXTERNAL_MONITOR_INTERVAL_MS:"1000"},stdio:["ignore","inherit","inherit"]});
  kube("scale","statefulset/knowledge-db","--replicas=0");
  kube("wait","--for=delete","pod/knowledge-db-0","--timeout=120s");
  await until(()=>events.includes("READINESS_FAILED"));
  kube("scale","statefulset/knowledge-db","--replicas=1");
  kube("rollout","status","statefulset/knowledge-db","--timeout=180s");
  await until(()=>events.at(-1)==="RECOVERED");
  assert.ok(await (await fetch(app+"/readyz")).json().then(r=>r.ready===true));
  console.log("Independent receiver confirmed PostgreSQL outage and later heartbeat recovery");
} finally {
  if(observer){observer.kill();if(observer.exitCode===null&&observer.signalCode===null)await once(observer,"exit");}
  service.closeAllConnections();await new Promise(resolve=>service.close(resolve));
  await rm(root,{recursive:true,force:true});
}
