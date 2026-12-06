import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { parse, parseAllDocuments, stringify } from "yaml";
import { kindConfig, localEnvironment, localResources, localUrls } from "./local-config.mjs";
import { splitRelease, migrationJob } from "./release.mjs";
import { localOperationalSecrets,localModelPolicyRegistry } from "./local-secrets.mjs";

process.chdir(fileURLToPath(new URL("../../", import.meta.url)));
const environment = localEnvironment(process.cwd());
const { cluster, context, image, kubeconfig } = environment;
const kubeconfigArgs = kubeconfig ? ["--kubeconfig", kubeconfig] : [];
const namespace = "agent-knowledge-hub-local";
const run = (bin, args, input) =>
  execFileSync(bin, args, {
    ...(input ? { input } : {}),
    encoding: "utf8",
    stdio: input ? ["pipe", "pipe", "pipe"] : ["inherit", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
  });
const k = (args, input) =>
  run("kubectl", [...kubeconfigArgs, "--context", context, "-n", namespace, ...args], input);
const apply = (obj) => k(["apply", "-f", "-"], JSON.stringify(obj));
const command = process.argv[2] || "status";
try {
  if (command === "up") {
    if (
      Number(run("docker", ["info", "--format", "{{.MemTotal}}"]).trim()) <
      3.5 * 1024 ** 3
    )
      throw Error("DOCKER_MEMORY_AT_LEAST_4_GIB_REQUIRED");
    const names = run("kind", ["get", "clusters"]).trim().split("\n");
    if (kubeconfig) mkdirSync(dirname(kubeconfig), { recursive: true, mode: 0o700 });
    if (!names.includes(cluster)) {
      const config = kindConfig(parse(readFileSync("deploy/kind.yaml", "utf8")), environment);
      console.log(
        run("kind", [
          "create", "cluster", "--name", cluster, "--config", "-",
          "--image", "kindest/node:v1.34.0", "--wait", "120s", ...kubeconfigArgs,
        ], stringify(config)),
      );
    } else if (kubeconfig && !existsSync(kubeconfig)) {
      run("kind", ["export", "kubeconfig", "--name", cluster, ...kubeconfigArgs]);
    }
    const urls = localUrls(environment);
    k(["apply", "-f", "deploy/overlays/local/namespace.yaml"]);
    let password;
    try {
      password = Buffer.from(
        JSON.parse(k(["get", "secret", "knowledge-db-secret", "-o", "json"]))
          .data.password,
        "base64",
      ).toString();
    } catch {
      password = randomBytes(32).toString("hex");
    }
    apply({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "knowledge-db-secret" },
      type: "Opaque",
      stringData: { password },
    });
    let existingSecret = { data: {} };
    try {
      existingSecret = JSON.parse(
        k(["get", "secret", "knowledge-secrets", "-o", "json"]),
      );
    } catch {
      /* first install */
    }
    const existingData = { ...existingSecret.data };
    const env = {
      ...localOperationalSecrets(existingData),
      DATABASE_URL: `postgres://knowledge:${encodeURIComponent(password)}@knowledge-db:5432/knowledge`,
      OIDC_CLIENT_SECRET: "local-test-only",
    };
    const modelFile = process.argv.indexOf("--model-env");
    if (modelFile >= 0) {
      // A new provider must never inherit another provider's credential or transmission consent.
      for (const key of Object.keys(existingData))
        if (key.startsWith("AGENT_KNOWLEDGE_HUB_LLM_"))
          delete existingData[key];
      if (!process.argv[modelFile + 1]) throw Error("MODEL_ENV_PATH_REQUIRED");
      const parsed = parseEnv(
        readFileSync(process.argv[modelFile + 1], "utf8"),
      );
      for (const [target, source] of [
        ["AGENT_KNOWLEDGE_HUB_LLM_BASE_URL", "AGENT_OPT_MODEL_BASE_URL"],
        ["AGENT_KNOWLEDGE_HUB_LLM_MODEL", "AGENT_OPT_MODEL_ID"],
        ["AGENT_KNOWLEDGE_HUB_LLM_API_KEY", "AGENT_OPT_MODEL_API_KEY"],
      ]) {
        if (parsed[target] || parsed[source])
          env[target] = parsed[target] || parsed[source];
      }
      if (parsed.AGENT_KNOWLEDGE_HUB_LLM_ALLOW_TRANSMISSION === "true")
        env.AGENT_KNOWLEDGE_HUB_LLM_ALLOW_TRANSMISSION = "true";
      if (parsed.AGENT_KNOWLEDGE_HUB_LLM_THINKING)
        env.AGENT_KNOWLEDGE_HUB_LLM_THINKING =
          parsed.AGENT_KNOWLEDGE_HUB_LLM_THINKING;
      if (
        !env.AGENT_KNOWLEDGE_HUB_LLM_BASE_URL ||
        !env.AGENT_KNOWLEDGE_HUB_LLM_MODEL
      )
        throw Error("MODEL_SETTINGS_INCOMPLETE");
    } else {
      // Keep configured keys across image redeploys without printing/serializing them to disk.
      try {
        const old = existingSecret;
        for (const [key, value] of Object.entries(old.data))
          if (key.startsWith("AGENT_KNOWLEDGE_HUB_LLM_"))
            env[key] = Buffer.from(value, "base64").toString();
      } catch {
        /* first install: explicitly unconfigured */
      }
    }
    if (process.argv.includes("--allow-model-transmission"))
      env.AGENT_KNOWLEDGE_HUB_LLM_ALLOW_TRANSMISSION = "true";
    const thinkingArg = process.argv.indexOf("--model-thinking");
    if (thinkingArg >= 0) {
      const thinking = process.argv[thinkingArg + 1];
      if (!["enabled", "disabled"].includes(thinking))
        throw Error("MODEL_THINKING_INVALID");
      env.AGENT_KNOWLEDGE_HUB_LLM_THINKING = thinking;
    }
    Object.assign(env,localModelPolicyRegistry(env));
    apply({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "knowledge-secrets" },
      type: "Opaque",
      data: existingData,
      stringData: env,
    });
    console.log(
      "로컬 비밀 설정을 Kubernetes Secret에 주입했습니다. 값은 출력하지 않습니다.",
    );
    console.log(
      run("docker", [
        "build",
        "-f",
        "Dockerfile.server",
        "-t",
        image,
        ".",
      ]),
    );
    console.log(
      run("kind", [
        "load",
        "docker-image",
        image,
        "--name",
        cluster,
      ]),
    );
    const resources = parseAllDocuments(
      run("kubectl", ["kustomize", "deploy/overlays/local"]),
    )
      .map((d) => {
        if (d.errors.length) throw Error("YAML_INVALID");
        return d.toJSON();
      })
      .filter(Boolean);
    const { infrastructure, application } = splitRelease(localResources(resources, environment, urls));
    if (application.length !== 1) throw Error("APPLICATION_MANIFEST_REQUIRED");
    console.log(
      apply({ apiVersion: "v1", kind: "List", items: infrastructure }),
    );
    console.log(
      k(["rollout", "status", "statefulset/knowledge-db", "--timeout=180s"]),
    );
    console.log(
      k([
        "rollout",
        "status",
        "deployment/knowledge-keycloak",
        "--timeout=240s",
      ]),
    );
    const jobName = `knowledge-migrate-${Date.now()}`;
    apply(
      migrationJob(
        application.find(
          (r) =>
            r.kind === "Deployment" && r.metadata?.name === "knowledge-app",
        ),
        jobName,
      ),
    );
    console.log(
      k([
        "wait",
        `job/${jobName}`,
        "--for=condition=complete",
        "--timeout=120s",
      ]),
    );
    console.log(apply({ apiVersion: "v1", kind: "List", items: application }));
    console.log(k(["rollout", "restart", "deployment/knowledge-app"]));
    console.log(
      k(["rollout", "status", "deployment/knowledge-app", "--timeout=240s"]),
    );
    console.log(
      k([
        "rollout",
        "status",
        "deployment/knowledge-keycloak",
        "--timeout=240s",
      ]),
    );
    console.log(
      "앱 " + urls.app + " · Keycloak " + urls.idp + " · 합성 계정 reviewer/writer/reader, 비밀번호 local-test-only",
    );
    console.log(
      "로컬 클러스터는 NetworkPolicy 강제/사내 TLS·SSO·운영 백업 검증을 대신하지 않습니다.",
    );
  } else if (command === "urls") console.log(JSON.stringify({ cluster, ...localUrls(environment) }));
  else if (command === "status") console.log(k(["get", "pods,pvc,jobs"]));
  else if (command === "logs")
    console.log(k(["logs", "deployment/knowledge-app", "--tail=100"]));
  else
    throw Error(
      "Use: bun scripts/k8s/local.mjs up [--model-env /absolute/path] | status | logs | urls",
    );
} catch (error) {
  // A child process may have received secrets via stdin. Never echo its command,
  // request body or environment on an error path.
  console.error(
    `로컬 환경 작업 실패 (${command}). 단계별 리소스 상태와 비밀을 제외한 로그를 확인하세요.`,
  );
  if (error?.status) console.error(`하위 명령 종료 코드: ${error.status}`);
  process.exitCode = 1;
}
