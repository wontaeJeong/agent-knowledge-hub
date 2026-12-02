import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const commitHash = /^[0-9a-f]{40}$/;
const nonempty = (s) => typeof s === "string" && s.trim().length > 0;

function selectApproval(requirement, approvals = [], target) {
  if (!Array.isArray(approvals)) throw Error("INVALID_APPROVAL_LIST");
  const keys = new Set();
  let selected = null;
  for (const item of approvals) {
    if (
      !item ||
      item.requirementId !== requirement.id ||
      !commitHash.test(item.commit) ||
      ![item.environment, item.approvedBy, item.record, item.acceptance].every(
        nonempty,
      ) ||
      typeof item.approvedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(item.approvedAt) ||
      !Number.isFinite(Date.parse(item.approvedAt))
    )
      throw Error("INVALID_PRODUCTION_APPROVAL: " + requirement.id);
    const key = JSON.stringify([
      item.commit,
      item.environment,
      item.acceptance,
    ]);
    if (keys.has(key))
      throw Error("DUPLICATE_PRODUCTION_APPROVAL: " + requirement.id);
    keys.add(key);
    if (
      target?.commit === item.commit &&
      target.environment === item.environment &&
      item.acceptance === requirement.acceptance
    )
      selected = item;
  }
  return selected;
}

export function buildReleaseStatus(requirements, evidence = {}, target) {
  if (
    target &&
    (!commitHash.test(target.commit) || !nonempty(target.environment))
  )
    throw Error("RELEASE_COMMIT_AND_ENVIRONMENT_REQUIRED");
  const ids = new Set(requirements.map((r) => r.id));
  for (const id of Object.keys(evidence)) {
    if (!ids.has(id)) throw Error("UNKNOWN_REQUIREMENT: " + id);
  }
  const items = requirements.map((r) => {
    const productionApproval = selectApproval(
      r,
      evidence[r.id]?.approvals,
      target,
    );
    const partial = ["implementation", "tests", "limitations"].every((key) => {
      const entries = evidence[r.id]?.[key];
      return (
        Array.isArray(entries) && entries.length > 0 && entries.every(nonempty)
      );
    });
    return {
      id: r.id,
      domain: r.domain,
      title: r.title,
      priority: r.priority,
      acceptance: r.acceptance,
      ownerRole: r.owner_role ?? null,
      baselineStatus: r.status,
      hasPartialEvidence: partial,
      implementationStatus: partial
        ? "부분 구현 근거 있음"
        : "개별 구현·검증 근거 확인 필요",
      evidence: evidence[r.id] ?? null,
      productionAccepted: productionApproval !== null,
      productionApproval,
    };
  });
  return {
    version: 2,
    target: target ?? null,
    summary: {
      total: items.length,
      required: items.filter((r) => r.priority === "필수").length,
      withPartialEvidence: items.filter((r) => r.hasPartialEvidence).length,
      productionAccepted: items.filter((r) => r.productionAccepted).length,
    },
    items,
    notice:
      "구현 경로·회귀 근거는 수용 기준 전체의 통과가 아닙니다. 사내 인수 증거 없이 자동 완료 승격하지 않습니다.",
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const rows = [
    "docs/requirements/requirements.json",
    "docs/requirements/core-requirements.json",
  ].flatMap((p) => JSON.parse(readFileSync(p, "utf8")).requirements);
  const evidence = JSON.parse(
    readFileSync("docs/requirements/operational-evidence.json", "utf8"),
  );
  const { values, positionals } = parseArgs({
    options: { commit: { type: "string" }, environment: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length > 1) throw Error("EXPECTED_AT_MOST_ONE_OUTPUT_PATH");
  const target = values.commit || values.environment ? values : undefined;
  const result = buildReleaseStatus(rows, evidence, target);
  if (positionals[0])
    writeFileSync(positionals[0], JSON.stringify(result, null, 2) + "\n", {
      mode: 0o600,
    });
  console.log(JSON.stringify(result.summary, null, 2));
  console.log(result.notice);
}
