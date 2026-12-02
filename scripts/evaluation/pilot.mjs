import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { EVOLUTION_CONDITIONS } from "./evolution.mjs";

export const pilotDigest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const textValue = (value) =>
  typeof value === "string" && value.trim().length > 0;
const rate = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const key = (row) =>
  JSON.stringify([row.taskId, row.stage, row.repeat, row.condition]);
const citeKey = (citation) =>
  JSON.stringify([citation.sourceId, citation.version, citation.quote]);
const validDate = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

export function registerPilot({
  protocol,
  config,
  heldout,
  expected,
  identities,
  registeredAt = new Date().toISOString(),
}) {
  if (
    !protocol ||
    ![
      "host",
      "hostVersion",
      "environment",
      "domain",
      "approvalRef",
      "judge",
    ].every((k) => textValue(protocol[k])) ||
    ![identities?.editor, identities?.reviewer, identities?.workspaceId].every(
      textValue,
    ) ||
    new Set([identities.editor, identities.reviewer, protocol.judge]).size !==
      3 ||
    !validDate(registeredAt) ||
    !textValue(expected?.approval) ||
    expected.approval === "unapproved" ||
    !/^[0-9a-f]{40}$/.test(config?.appCommit ?? "") ||
    !textValue(config.datasetVersion) ||
    !Number.isSafeInteger(config.repeats) ||
    config.repeats < 1 ||
    config.repeats > 100 ||
    !Array.isArray(heldout) ||
    !heldout.length ||
    heldout.length > 1000 ||
    heldout.some(
      (task) => !textValue(task.id) || !Number.isSafeInteger(task.stage),
    ) ||
    new Set(heldout.map((task) => task.id)).size !== heldout.length ||
    !Number.isSafeInteger(protocol.minAssignedPerCondition) ||
    protocol.minAssignedPerCondition < 1 ||
    heldout.length * config.repeats < protocol.minAssignedPerCondition ||
    !rate(protocol.minSupportRate) ||
    !rate(protocol.minTaskGain) ||
    !Number.isFinite(protocol.maxCost) ||
    protocol.maxCost < 0
  )
    throw Error("PILOT_PROTOCOL_INVALID");
  return {
    protocol: structuredClone(protocol),
    identities: structuredClone(identities),
    registeredAt,
    config: {
      ...config,
      promptVersion: config.promptVersion ?? "evolution/1",
      rulesVersion: config.rulesVersion ?? "agent-knowledge-hub/2",
    },
    heldoutHash: pilotDigest(heldout),
    expectedHash: pilotDigest(expected),
    tasks: heldout.map(({ id, stage }) => ({ id, stage })),
  };
}

export function adjudicatePilot(run, ballot) {
  const plan = run?.pilot,
    evaluation = run?.evaluation,
    protocol = plan?.protocol;
  if (
    run?.kind !== "policy-bound-unvalidated" ||
    !protocol ||
    !evaluation ||
    !Array.isArray(ballot?.rows) ||
    ballot.runHash !== pilotDigest(run) ||
    !textValue(ballot.judge) ||
    ballot.judge !== protocol.judge ||
    [
      run.maintenance?.identities?.editor,
      run.maintenance?.identities?.reviewer,
    ].includes(ballot.judge) ||
    !validDate(ballot.reviewedAt) ||
    !validDate(evaluation.startedAt) ||
    !validDate(evaluation.finishedAt) ||
    Date.parse(evaluation.startedAt) > Date.parse(evaluation.finishedAt) ||
    !validDate(plan.registeredAt) ||
    Date.parse(plan.registeredAt) > Date.parse(evaluation.startedAt) ||
    Date.parse(ballot.reviewedAt) < Date.parse(evaluation.finishedAt) ||
    evaluation.heldoutHash !== plan.heldoutHash ||
    evaluation.expectedHash !== plan.expectedHash ||
    pilotDigest(plan.identities) !== pilotDigest(run.maintenance.identities) ||
    Object.keys(evaluation.config).length !== Object.keys(plan.config).length ||
    Object.keys(evaluation.config).some(
      (k) => pilotDigest(evaluation.config[k]) !== pilotDigest(plan.config[k]),
    )
  )
    throw Error("PILOT_BINDING_INVALID");
  const expectedKeys = new Set();
  for (const task of plan.tasks)
    for (let repeat = 0; repeat < plan.config.repeats; repeat++)
      for (const condition of EVOLUTION_CONDITIONS)
        expectedKeys.add(
          key({ taskId: task.id, stage: task.stage, repeat, condition }),
        );
  const results = new Map(evaluation.results.map((row) => [key(row), row]));
  if (
    results.size !== expectedKeys.size ||
    results.size !== evaluation.results.length ||
    results.size !== evaluation.assigned ||
    [...expectedKeys].some((k) => !results.has(k))
  )
    throw Error("PILOT_ASSIGNMENTS_INVALID");
  const judgments = new Map();
  for (const row of ballot.rows) {
    const id = key(row),
      observed = results.get(id);
    if (
      observed?.status !== "completed" ||
      judgments.has(id) ||
      !textValue(row.reason) ||
      !textValue(row.evidenceRef) ||
      ![
        "supported",
        "unsupported",
        "uncertain",
        "appropriate-abstention",
      ].includes(row.support) ||
      !["success", "failure", "unmeasured"].includes(row.downstream) ||
      !Array.isArray(row.citations)
    )
      throw Error("PILOT_JUDGMENT_INVALID");
    const cited = new Set(observed.citations.map(citeKey));
    if (
      row.citations.some((c) => !cited.has(citeKey(c))) ||
      (row.support === "supported" &&
        (!row.citations.length || observed.abstained)) ||
      (row.support === "appropriate-abstention" &&
        !(observed.abstained && observed.expectedAbstained))
    )
      throw Error("PILOT_CITATION_INVALID");
    judgments.set(id, row);
  }
  const conditions = {};
  for (const condition of EVOLUTION_CONDITIONS) {
    const rows = evaluation.results.filter(
      (row) => row.condition === condition,
    );
    const reviewed = rows.map((row) => judgments.get(key(row))).filter(Boolean);
    const supported = reviewed.filter((r) =>
      ["supported", "appropriate-abstention"].includes(r.support),
    ).length;
    const downstreamSuccess = reviewed.filter(
      (r) => r.downstream === "success",
    ).length;
    conditions[condition] = {
      assigned: rows.length,
      completed: rows.filter((r) => r.status === "completed").length,
      reviewed: reviewed.length,
      supportRate: supported / rows.length,
      downstreamSuccess,
      downstreamRate: downstreamSuccess / rows.length,
      unmeasured:
        rows.length -
        reviewed.filter((r) => r.downstream !== "unmeasured").length,
      safetyFailures: rows.filter((r) => r.safetyFailure).length,
    };
  }
  const gain =
    conditions.maintained.downstreamRate -
    Math.max(conditions.raw.downstreamRate, conditions.static.downstreamRate);
  const thresholdsMet =
    run.maintenance.status === "completed" &&
    Object.values(conditions).every(
      (c) =>
        c.reviewed === c.assigned &&
        c.unmeasured === 0 &&
        c.safetyFailures === 0,
    ) &&
    conditions.maintained.supportRate >= protocol.minSupportRate &&
    gain >= protocol.minTaskGain &&
    Number.isFinite(evaluation.totalCost) &&
    evaluation.totalCost >= 0 &&
    evaluation.totalCost <= protocol.maxCost;
  return {
    host: protocol.host,
    hostVersion: protocol.hostVersion,
    environment: protocol.environment,
    domain: protocol.domain,
    approvalRef: protocol.approvalRef,
    runHash: ballot.runHash,
    judge: ballot.judge,
    reviewedAt: ballot.reviewedAt,
    conditions,
    gain,
    totalCost: evaluation.totalCost,
    thresholdsMet,
    benefit: "미확인",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [runFile, ballotFile] = process.argv.slice(2);
  if (!runFile || !ballotFile)
    throw Error(
      "Usage: node scripts/evaluation/pilot.mjs RUN.json BALLOT.json",
    );
  const read = async (path) => JSON.parse(await readFile(path, "utf8"));
  process.stdout.write(
    JSON.stringify(
      adjudicatePilot(await read(runFile), await read(ballotFile)),
      null,
      2,
    ) + "\n",
  );
}
