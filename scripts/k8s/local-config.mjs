import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const principalId = (issuer, subject) => hash(issuer + "\0" + subject);

export function localEnvironment(
  root,
  linked = statSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile(),
) {
  root = resolve(root);
  const cluster = linked
    ? "knowledge-hub-" + hash(root).slice(0, 12)
    : "knowledge-hub-dev";
  return {
    cluster,
    context: "kind-" + cluster,
    image: linked ? "knowledge-hub:" + cluster : "knowledge-hub:dev",
    kubeconfig: linked ? join(root, ".local-kind", "kubeconfig") : undefined,
  };
}

export function kindConfig(template, environment) {
  if (!environment.kubeconfig) return template;
  const config = structuredClone(template);
  config.name = environment.cluster;
  for (const node of config.nodes) {
    for (const mapping of node.extraPortMappings ?? []) mapping.hostPort = 0;
  }
  return config;
}

export function localUrls(
  environment,
  dockerPort = (port) =>
    execFileSync(
      "docker",
      ["port", environment.cluster + "-control-plane", port + "/tcp"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
) {
  if (!environment.kubeconfig)
    return { app: "http://localhost:28080", idp: "http://localhost:28081" };
  const [app, idp] = [30080, 30081].map((port) => {
    const match = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(
      dockerPort(port).trim(),
    );
    if (!match || Number(match[1]) > 65535)
      throw Error("KIND_LOOPBACK_PORT_REQUIRED");
    return "http://localhost:" + match[1];
  });
  if (app === idp) throw Error("KIND_DISTINCT_PORTS_REQUIRED");
  return { app, idp };
}

export function localResources(template, environment, urls) {
  if (!environment.kubeconfig) return template;
  const resources = structuredClone(template);
  const config = resources.find((item) => item.data?.OIDC_ISSUER).data;
  const realmMap = resources.find(
    (item) => item.data?.["knowledge-realm.json"],
  ).data;
  const realm = JSON.parse(realmMap["knowledge-realm.json"]);
  const oldIssuer = config.OIDC_ISSUER;
  const issuer = urls.idp + new URL(oldIssuer).pathname;
  const client = realm.clients.find(
    (entry) => entry.clientId === config.OIDC_CLIENT_ID,
  );
  client.redirectUris = client.redirectUris.map((uri) =>
    new URL(uri).href.replace(config.APP_ORIGIN, urls.app),
  );
  client.webOrigins = [urls.app];
  realmMap["knowledge-realm.json"] = JSON.stringify(realm);

  const ids = new Map(
    realm.users.map(({ id }) => [
      principalId(oldIssuer, id),
      principalId(issuer, id),
    ]),
  );
  function replaceId(id) {
    const replacement = ids.get(id);
    if (!replacement) throw Error("KIND_FIXTURE_SUBJECT_REQUIRED");
    return replacement;
  }
  const bootstrap = JSON.parse(config.ACCESS_BOOTSTRAP_JSON);
  for (const space of bootstrap.spaces) {
    for (const owner of space.owners) {
      if (owner.issuer !== oldIssuer)
        throw Error("KIND_FIXTURE_ISSUER_MISMATCH");
      owner.issuer = issuer;
    }
    for (const grant of space.grants)
      grant.principalId = replaceId(grant.principalId);
    space.reviewers = space.reviewers.map(replaceId);
  }
  config.APP_ORIGIN = urls.app;
  config.OIDC_ISSUER = issuer;
  config.ACCESS_BOOTSTRAP_JSON = JSON.stringify(bootstrap);

  const app = resources.find(
    (item) =>
      item.kind === "Deployment" && item.metadata.name === "knowledge-app",
  );
  app.spec.template.spec.containers.find(
    (container) => container.name === "app",
  ).image = environment.image;
  const keycloak = resources.find(
    (item) =>
      item.kind === "Deployment" && item.metadata.name === "knowledge-keycloak",
  );
  keycloak.spec.template.spec.containers
    .find((container) => container.name === "keycloak")
    .env.find((entry) => entry.name === "KC_HOSTNAME").value = urls.idp;
  return resources;
}
