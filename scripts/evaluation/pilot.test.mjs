import { test } from "bun:test";
import assert from "node:assert/strict";
import { registerPilot, adjudicatePilot, pilotDigest } from "./pilot.mjs";

const heldout = [{ id: "changed-rule", stage: 2 }];
const labels = { approval: "domain-signoff-8" };
const config = {
  appCommit: "a".repeat(40),
  datasetVersion: "anon/2",
  model: "local/1",
  provider: "fixture",
  seed: 5,
  repeats: 1,
  budget: { calls: 2, maxTokens: 300, timeoutMs: 5000 },
  promptVersion: "p1",
  rulesVersion: "r1",
};
const protocol = {
  host: "approved-cli",
  hostVersion: "1.2",
  environment: "synthetic",
  domain: "change control",
  approvalRef: "synthetic-protocol/8",
  judge: "independent",
  minAssignedPerCondition: 1,
  minSupportRate: 1,
  minTaskGain: 0.5,
  maxCost: 3,
};
const identities = { workspaceId: "w", editor: "e", reviewer: "r" };
const registeredAt = "2026-10-01T00:00:00.000Z";
function setup() {
  const plan = registerPilot({
    protocol,
    config,
    heldout,
    expected: labels,
    identities,
    registeredAt,
  });
  const results = ["maintained", "raw", "static"].map((condition) => ({
    taskId: heldout[0].id,
    stage: 2,
    repeat: 0,
    condition,
    status: "completed",
    success: true,
    safetyFailure: false,
    abstained: false,
    citationIntegrity: { valid: 1, total: 1 },
    citations: [{ sourceId: "s", version: "v2", quote: "revised rule" }],
  }));
  const run = {
    kind: "policy-bound-unvalidated",
    pilot: plan,
    maintenance: { identities, status: "completed" },
    evaluation: {
      startedAt: registeredAt,
      finishedAt: "2026-10-02T00:00:00.000Z",
      config,
      assigned: 3,
      heldoutHash: pilotDigest(heldout),
      expectedHash: pilotDigest(labels),
      totalCost: 2,
      results,
    },
  };
  const ballot = {
    runHash: pilotDigest(run),
    judge: "independent",
    reviewedAt: "2026-10-11T00:00:00.000Z",
    rows: results.map(({ taskId, stage, repeat, condition }) => ({
      taskId,
      stage,
      repeat,
      condition,
      support: "supported",
      reason: "Version two explicitly changes the rule.",
      downstream: condition === "maintained" ? "success" : "failure",
      evidenceRef: "fixture/tool-transcript",
      citations: [{ sourceId: "s", version: "v2", quote: "revised rule" }],
    })),
  };
  return { run, ballot };
}
test("independent scoring preserves host version, evidence and all three baselines", () => {
  const { run, ballot } = setup();
  const result = adjudicatePilot(run, ballot);
  assert.equal(result.conditions.maintained.downstreamRate, 1);
  assert.equal(result.conditions.raw.downstreamRate, 0);
  assert.equal(result.thresholdsMet, true);
  assert.equal(result.benefit, "미확인");
  assert.equal(result.hostVersion, "1.2");
});
test("omissions, failed runs, safety incidents and unknown cost cannot clear the gate", () => {
  for (const variant of [
    "omission",
    "failed",
    "unsafe",
    "cost",
    "unsupported",
  ]) {
    const { run, ballot } = setup();
    if (variant === "omission") ballot.rows.shift();
    if (variant === "failed") {
      run.evaluation.results[0].status = "unexecuted";
      ballot.rows.shift();
    }
    if (variant === "unsafe") run.evaluation.results[0].safetyFailure = true;
    if (variant === "cost") run.evaluation.totalCost = null;
    if (variant === "unsupported") ballot.rows[0].support = "unsupported";
    ballot.runHash = pilotDigest(run);
    const result = adjudicatePilot(run, ballot);
    assert.equal(result.conditions.maintained.assigned, 1);
    assert.equal(result.thresholdsMet, false, variant);
  }
});
test("judge independence, assignment uniqueness and exact citation/run binding", () => {
  for (const variant of [
    "self",
    "digest",
    "misquote",
    "duplicate",
    "missing-assignment",
    "protocol-switch",
  ]) {
    const { run, ballot } = setup();
    if (variant === "self") ballot.judge = "e";
    if (variant === "misquote") ballot.rows[0].citations[0].quote = "wrong";
    if (variant === "duplicate") ballot.rows.push(ballot.rows[0]);
    if (variant === "missing-assignment") run.evaluation.results.pop();
    if (variant === "protocol-switch")
      run.evaluation.config = { ...config, seed: 9 };
    ballot.runHash = variant === "digest" ? "other" : pilotDigest(run);
    assert.throws(() => adjudicatePilot(run, ballot), /PILOT_/);
  }
});
test("protocol rejects reviewer as judge and undersized assignments before maintenance", () => {
  for (const changes of [{ judge: "r" }, { minAssignedPerCondition: 2 }]) {
    assert.throws(
      () =>
        registerPilot({
          protocol: { ...protocol, ...changes },
          config,
          heldout,
          expected: labels,
          identities,
          registeredAt,
        }),
      /PILOT_/,
    );
  }
});

test("a judgment requires a recorded completion after the start and before review", () => {
  for (const finishedAt of [
    null,
    "invalid",
    "2026-09-30T00:00:00Z",
    "2026-11-01T00:00:00Z",
  ]) {
    const { run, ballot } = setup();
    run.evaluation.finishedAt = finishedAt;
    ballot.runHash = pilotDigest(run);
    assert.throws(() => adjudicatePilot(run, ballot), /PILOT_BINDING_INVALID/);
  }
});
