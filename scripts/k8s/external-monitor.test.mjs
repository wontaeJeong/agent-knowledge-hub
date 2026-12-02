import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { observe, deliverTransition } from "./external-monitor.mjs";

test("relay receives outage and recovery across observer restarts; delivery retry keeps the event ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "akh-observer-"));
  const state = join(root, "state");
  const events = [];
  let ready = true, oldest = 0, metricsAge = 0, refuse = false;
  const server = createServer(async (req, res) => {
    if (req.url === "/readyz") {
      res.writeHead(ready ? 200 : 503); res.end(JSON.stringify({ready})); return;
    }
    if (req.url === "/metrics") {
      assert.equal(req.headers.authorization, "Bearer synthetic");
      res.end(`akh_oldest_pending_alert_seconds ${oldest}\nakh_telemetry_age_seconds ${metricsAge}\n`); return;
    }
    let body = ""; for await (const chunk of req) body += chunk;
    events.push(JSON.parse(body));
    res.writeHead(refuse ? 503 : 204); res.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const run = async () => deliverTransition(state, await observe(url, "synthetic", 30), async event => {
    if (!(await fetch(url + "/relay", {method:"POST",body:JSON.stringify(event)})).ok) throw Error("relay failed");
  });
  try {
    await run();
    ready = false; refuse = true; await assert.rejects(run(), /relay failed/);
    refuse = false; await run(); await run();
    assert.equal(events[0].id, events[1].id);
    ready = true; await run();
    oldest = 100; await run(); oldest = 0; metricsAge = 100; await run();
    assert.deepEqual(events.map(e => e.code), ["READINESS_FAILED", "READINESS_FAILED", "RECOVERED", "ALERT_DELIVERY_DELAYED", "TELEMETRY_DELAYED"]);
  } finally {
    server.close(); await once(server, "close"); await rm(root, {recursive:true, force:true});
  }
});
