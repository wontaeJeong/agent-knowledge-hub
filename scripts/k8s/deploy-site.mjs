import { webhookConfigurationFromEnvironment } from "../../server/integrations/webhook-config.ts";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { stageIdentity, validateStageEvidence, assertSourceBackup, promotionPolicy } from "./promotion-evidence.mjs";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { productionFailures, splitRelease, migrationJob as createMigrationJob } from "./release.mjs";

const expectedNamespace = (environment) => {
  if (!["stg", "prod"].includes(environment))
    throw Error("STG_OR_PROD_REQUIRED");
  return "agent-knowledge-hub-" + environment;
};
const decode = (secret, key) => {
  const encoded = secret?.data?.[key];
  if (typeof encoded !== "string" || !encoded.length) return null;
  return Buffer.from(encoded, "base64").toString("utf8");
};

/** Never emit secret content or a URL with credentials in errors. */
export function liveSecretFailures(secrets, expectedTLS) {
  const errors = [];
  const app = secrets?.app;
  const db = secrets?.db;
  const tls = secrets?.tls;
  // envFrom loads ConfigMap first and Secret second. Restrict keys so a Secret
  // cannot override NODE_ENV, APP_ORIGIN, issuer or OIDC role security policy.
  const allowedAppKeys = new Set([
    "DATABASE_URL", "OIDC_CLIENT_SECRET", "NODE_EXTRA_CA_CERTS",
    "AGENT_KNOWLEDGE_HUB_LLM_BASE_URL",
    "AGENT_KNOWLEDGE_HUB_LLM_MODEL",
    "AGENT_KNOWLEDGE_HUB_LLM_API_KEY",
    "AGENT_KNOWLEDGE_HUB_LLM_ALLOW_TRANSMISSION",
    "AGENT_KNOWLEDGE_HUB_LLM_THINKING",
    "AUDIT_EXPORT_KEY", "AUDIT_SIGNING_KEY", "AKH_METRICS_TOKEN",
    "AKH_ALERT_RELAY_TOKEN",
    "AKH_INBOUND_WEBHOOKS_JSON",
    "AGENT_KNOWLEDGE_HUB_EXECUTION_VERIFIER_HMAC_KEY_BASE64",
  ]);
  if (Object.keys(app?.data ?? {}).some((key) => !allowedAppKeys.has(key)))
    errors.push("unapproved app Secret environment override");
  const strong = (value) => typeof value === "string" &&
    value.length >= 32 && value.length <= 4096 && !value.includes("\0");
  const operational = ["AUDIT_EXPORT_KEY", "AUDIT_SIGNING_KEY", "AKH_METRICS_TOKEN"]
    .map((key) => decode(app, key));
  if (!operational.every(strong) || new Set(operational).size !== operational.length)
    errors.push("independent strong audit and metrics keys required");
  const backup = decode(secrets.backup, "AGENT_KNOWLEDGE_HUB_BACKUP_KEY");
  const backupId = decode(secrets.backup, "BACKUP_KEY_ID");
  const backupRing = decode(secrets.backup, "BACKUP_KEYS_JSON");
  if ([backup, backupId, backupRing].some((value) => value !== null)) {
    try {
      const validId = (value) => typeof value === "string" &&
        /^[a-zA-Z0-9_-]{1,100}$/.test(value) &&
        !["__proto__", "constructor", "prototype"].includes(value);
      const ring = JSON.parse(backupRing ?? "null");
      if (!strong(backup) || operational.includes(backup) || !validId(backupId) ||
        !ring || typeof ring !== "object" || Array.isArray(ring) ||
        Object.keys(ring).length > 128 ||
        !Object.entries(ring).every(([id, key]) => validId(id) && strong(key) && !operational.includes(key)) ||
        !Object.hasOwn(ring, backupId) || ring[backupId] !== backup)
        throw Error();
    } catch { errors.push("backup keyring configuration invalid"); }
  }
  if (Object.hasOwn(app?.data ?? {}, "AKH_INBOUND_WEBHOOKS_JSON")) {
    try {
      const value = decode(app, "AKH_INBOUND_WEBHOOKS_JSON");
      if (value === null) throw Error();
      webhookConfigurationFromEnvironment({ AKH_INBOUND_WEBHOOKS_JSON: value });
    } catch {
      errors.push("inbound webhook configuration invalid");
    }
  }
  const verifier = decode(app, "AGENT_KNOWLEDGE_HUB_EXECUTION_VERIFIER_HMAC_KEY_BASE64");
  if (verifier !== null && (!/^[A-Za-z0-9+/]+={0,2}$/.test(verifier) ||
    Buffer.from(verifier, "base64").length < 32))
    errors.push("execution verifier key invalid");
  const dbPassword = decode(db, "password");
  if (!dbPassword || dbPassword.length < 16)
    errors.push("database password Secret is missing or too short");
  const clientSecret = decode(app, "OIDC_CLIENT_SECRET");
  if (!clientSecret || clientSecret === "local-test-only" || clientSecret.length < 12)
    errors.push("production OIDC client secret missing");
  const passwords = new Set([dbPassword]);
  for (const [secret, role] of [[app, "knowledge_app"], [secrets.migration, "knowledge_migrator"], [secrets.backup, "knowledge_backup"]]) {
    try {
      const url = new URL(decode(secret, "DATABASE_URL"));
      const password = decodeURIComponent(url.password);
      if (secret.type !== "Opaque" || !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.username !== role || url.hostname !== "knowledge-db" ||
        (url.port && url.port !== "5432") || url.pathname !== "/knowledge" ||
        password.length < 16 || passwords.has(password) || url.search || url.hash)
        throw Error();
      passwords.add(password);
    } catch {
      errors.push(role + " DATABASE_URL must use its dedicated namespace role and independent password");
    }
  }
  if (tls?.type !== "kubernetes.io/tls" ||
    !decode(tls, "tls.crt") || !decode(tls, "tls.key") ||
    !expectedTLS)
    errors.push("TLS Secret is missing or invalid");
  if (app?.type !== "Opaque" || db?.type !== "Opaque")
    errors.push("application/database Secret types invalid");
  return errors;
}

export function migrationJob(app, suffix) {
  // One minimal-input factory for local and site releases; never inherit app
  // Secret envFrom, model credentials, operational PVCs or runtime commands.
  return createMigrationJob(app, "knowledge-migrate-" + suffix);
}

export function rolloutPlan(resources) {
  const failures = productionFailures(resources);
  if (failures.length) throw Error("PRODUCTION_PREFLIGHT_FAILED: " + failures.join("; "));
  const split = splitRelease(resources);
  if (split.application.length !== 1) throw Error("SINGLE_APP_REQUIRED");
  return {
    namespace: split.application[0].metadata.namespace,
    image: split.application[0].spec.template.spec.containers
      .find((c) => c.name === "app").image,
    ...split,
  };
}

/** Explicit context + apply flag; no implicit current-context production release. */
export function deploySite({ context, environment, site, apply = false, approveProd = false, stageEvidence, prodBackup },
  executor = execFileSync) {
  const namespace = expectedNamespace(environment);
  if (!context || /\s/.test(context) || context.startsWith("-"))
    throw Error("EXPLICIT_CONTEXT_REQUIRED");
  const run = (args, input) => executor("kubectl", args, {
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const render = run(["kustomize", site]);
  const resources = parseAllDocuments(render).map((doc) => {
    if (doc.errors.length) throw Error("INVALID_KUSTOMIZE_YAML");
    return doc.toJSON();
  }).filter(Boolean);
  const plan = rolloutPlan(resources);
  if (plan.namespace !== namespace) throw Error("ENVIRONMENT_NAMESPACE_MISMATCH");
  if (!apply) return { status: "validated", namespace, image: plan.image };
  if (environment === "prod" && !approveProd)
    throw Error("EXPLICIT_PRODUCTION_APPROVAL_REQUIRED");

  const kube = (args, input) =>
    run(["--context", context, "-n", namespace, ...args], input);
  // Preflight all secrets before applying infrastructure, without logging contents.
  kube(["get", "namespace", namespace, "-o", "name"]);
  const ingress = resources.find((r) =>
    r.kind === "Ingress" && r.metadata.name === "knowledge-app");
  const tlsName = ingress.spec.tls[0].secretName;
  const readSecret = (name) =>
    JSON.parse(kube(["get", "secret", name, "-o", "json"]));
  const failures = liveSecretFailures({
    app: readSecret("knowledge-secrets"),
    db: readSecret("knowledge-db-secret"),
    migration: readSecret("knowledge-migration-secret"),
    backup: readSecret("knowledge-backup-secret"),
    tls: readSecret(tlsName),
  }, tlsName);
  if (failures.length) throw Error("LIVE_SECRETS_INVALID: " + failures.join("; "));

  if (environment === "prod") {
    const stage = JSON.parse(run(["--context", context, "-n",
      "agent-knowledge-hub-stg", "get", "deployment", "knowledge-app",
      "-o", "json"]));
    stageIdentity(stage, plan.image);
    if (!/^knowledge-promotion-[0-9a-f-]{36}$/.test(stageEvidence ?? ""))
      throw Error("STG_EVIDENCE_NAME_REQUIRED");
    const evidence = JSON.parse(run(["--context", context, "-n", "agent-knowledge-hub-stg",
      "get", "configmap", stageEvidence, "-o", "json"]));
    const siteConfig = resources.find(r => r.kind === "ConfigMap" && r.data?.APP_ORIGIN);
    const policy = promotionPolicy(JSON.parse(siteConfig?.data?.AKH_PROMOTION_POLICY ?? "{}"));
    validateStageEvidence(stage, plan.image, evidence, Date.now(), policy);
    const pvc = kube(["get","pvc","data-knowledge-db-0","--ignore-not-found","-o","name"]).trim();
    if (pvc) {
      const existing = kube(["exec","knowledge-db-0","--","psql","-X","-At","-v","ON_ERROR_STOP=1","-U","knowledge_backup","-d","knowledge","-c",
        "SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname='public')"]).trim();
      if (existing !== "f") {
        if (existing !== "t" || !prodBackup) throw Error("EXISTING_PROD_RESTORE_RECEIPT_REQUIRED");
        assertSourceBackup(kube, prodBackup, policy);
      }
    }

  }

  kube(["apply", "-f", "-"], JSON.stringify({
    apiVersion: "v1", kind: "List", items: plan.infrastructure,
  }));
  kube(["rollout", "status", "statefulset/knowledge-db", "--timeout=240s"]);
  const job = migrationJob(plan.application[0],
    Date.now() + "-" + randomBytes(3).toString("hex"));
  kube(["create", "-f", "-"], JSON.stringify(job));
  kube(["wait", "--for=condition=complete",
    "job/" + job.metadata.name, "--timeout=240s"]);
  kube(["apply", "-f", "-"], JSON.stringify({
    apiVersion: "v1", kind: "List", items: plan.application,
  }));
  kube(["rollout", "status", "deployment/knowledge-app", "--timeout=240s"]);
  return { status: "deployed", namespace, image: plan.image,
    migrationJob: job.metadata.name };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [context, environment, site, ...flags] = process.argv.slice(2);
  try {
    if (!site || flags.some((f) => !["--apply", "--approve-prod"].includes(f) && !f.startsWith("--stage-evidence=") && !f.startsWith("--prod-backup=")))
      throw Error("Usage: bun scripts/k8s/deploy-site.mjs CONTEXT stg|prod SITE_DIR [--apply] [--approve-prod]");
    const backupFlag = flags.find(f=>f.startsWith("--prod-backup="));
    const result = deploySite({
      prodBackup: backupFlag && JSON.parse(readFileSync(backupFlag.slice("--prod-backup=".length),"utf8")),
      context, environment, site,
      apply: flags.includes("--apply"),
      approveProd: flags.includes("--approve-prod"),
      stageEvidence: flags.find(f=>f.startsWith("--stage-evidence="))?.slice("--stage-evidence=".length),
    });
    console.log(JSON.stringify(result));
    console.log("Static checks do not verify CNI enforcement, SSO login, backup restoration or load acceptance.");
  } catch (error) {
    // kubectl failures can contain credentials from stdin; never print thrown
    // child-process output/command or a DATABASE_URL.
    const safe = error instanceof Error && !("status" in error) ?
      error.message : "KUBERNETES_COMMAND_FAILED";
    console.error(safe);
    process.exitCode = 1;
  }
}
