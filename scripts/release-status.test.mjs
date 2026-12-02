import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildReleaseStatus } from "./release-status.mjs";
test("all 251 original acceptance rows remain visible and unproven rows never pass", () => {
  const baseline = JSON.parse(
    readFileSync("docs/requirements/requirements.json"),
  ).requirements;
  const core = JSON.parse(
    readFileSync("docs/requirements/core-requirements.json"),
  ).requirements;
  const result = buildReleaseStatus([...baseline, ...core], {
    "CORE-002": {
      implementation: ["server/service.ts"],
      tests: ["server/service.test.ts"],
      limitations: ["site acceptance pending"],
    },
  });
  assert.equal(result.items.length, 251);
  assert.equal(result.summary.productionAccepted, 0);
  assert.equal(
    result.items.find((r) => r.id === "CORE-002").implementationStatus,
    "부분 구현 근거 있음",
  );
  assert.equal(
    result.items.find((r) => r.id === "IAM-001").implementationStatus,
    "개별 구현·검증 근거 확인 필요",
  );
  for (const [i, row] of [...baseline, ...core].entries()) {
    assert.equal(result.items[i].acceptance, row.acceptance);
    assert.equal(result.items[i].ownerRole, row.owner_role);
    assert.equal(result.items[i].productionApproval, null);
  }
});

const release = { commit: "1".repeat(40), environment: "acceptance-site" };
const requirement = {
  id: "EDT-001",
  priority: "필수",
  acceptance: "대표 문서 왕복",
};
const approval = {
  requirementId: requirement.id,
  acceptance: requirement.acceptance,
  commit: release.commit,
  environment: "acceptance-site",
  approvedBy: "fixture-reviewer",
  approvedAt: "2026-12-02T00:00:00Z",
  record: "fixture-record-01",
};

test("a reviewed operational decision counts only for its exact release and acceptance", () => {
  const evidence = {
    [requirement.id]: { implementation: ["reader"], approvals: [approval] },
  };
  const status = buildReleaseStatus([requirement], evidence, release);
  assert.equal(status.summary.productionAccepted, 1);
  assert.deepEqual(status.items[0].productionApproval, approval);
  for (const candidate of [
    undefined,
    { ...release, commit: "2".repeat(40) },
    { ...release, environment: "another-site" },
  ]) {
    assert.equal(
      buildReleaseStatus([requirement], evidence, candidate).summary
        .productionAccepted,
      0,
    );
  }
  assert.equal(
    buildReleaseStatus(
      [{ ...requirement, acceptance: "변경됨" }],
      evidence,
      release,
    ).summary.productionAccepted,
    0,
  );
});

test("incomplete, misattributed and duplicate approvals cannot become release evidence", () => {
  for (const invalid of [
    { ...approval, approvedBy: " " },
    { ...approval, record: "" },
    { ...approval, environment: "" },
    { ...approval, approvedAt: "invalid" },
    { ...approval, requirementId: "CORE-006" },
    { ...approval, commit: "main" },
  ]) {
    assert.throws(() =>
      buildReleaseStatus(
        [requirement],
        { [requirement.id]: { approvals: [invalid] } },
        release,
      ),
    );
  }
  assert.throws(() =>
    buildReleaseStatus(
      [requirement],
      { [requirement.id]: { approvals: [approval, approval] } },
      release,
    ),
  );
});
test("approval bookkeeping alone is not partial implementation evidence", () => {
  for (const data of [
    {},
    { approvals: [] },
    { implementation: [" "] },
    { implementation: ["file"], tests: [], limitations: ["site"] },
  ]) {
    const result = buildReleaseStatus([requirement], {
      [requirement.id]: data,
    });
    assert.equal(result.summary.withPartialEvidence, 0);
    assert.equal(
      result.items[0].implementationStatus,
      "개별 구현·검증 근거 확인 필요",
    );
  }
});
