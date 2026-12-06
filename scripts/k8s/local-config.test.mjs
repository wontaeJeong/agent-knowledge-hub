import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import { parse, parseAllDocuments } from "yaml";
import {
  kindConfig,
  localEnvironment,
  localResources,
  localUrls,
} from "./local-config.mjs";

const hash = (issuer, subject) =>
  createHash("sha256")
    .update(issuer + "\0" + subject)
    .digest("hex");

test("the main checkout keeps its existing cluster and two worktrees get independent resources", () => {
  const main = localEnvironment("/repo", false);
  const first = localEnvironment("/worktrees/first", true);
  const second = localEnvironment("/worktrees/second", true);
  assert.equal(main.cluster, "knowledge-hub-dev");
  assert.equal(main.kubeconfig, undefined);
  assert.notEqual(first.cluster, second.cluster);
  assert.deepEqual(first, localEnvironment("/worktrees/first/", true));
  assert.notEqual(first.image, second.image);
  assert.notEqual(first.kubeconfig, second.kubeconfig);
  const template = parse(readFileSync("deploy/kind.yaml", "utf8"));
  assert.deepEqual(kindConfig(template, main), template);
  const mapped = kindConfig(template, first).nodes[0].extraPortMappings;
  assert.deepEqual(
    mapped.map((p) => [p.containerPort, p.hostPort, p.listenAddress]),
    [
      [30080, 0, "127.0.0.1"],
      [30081, 0, "127.0.0.1"],
    ],
  );
});

test("only distinct Docker-assigned loopback ports can configure a linked worktree", () => {
  const env = localEnvironment("/worktrees/test", true);
  assert.deepEqual(
    localUrls(env, (port) =>
      port === 30080 ? "127.0.0.1:49200\n" : "127.0.0.1:49201\n",
    ),
    {
      app: "http://localhost:49200",
      idp: "http://localhost:49201",
    },
  );
  assert.throws(() => localUrls(env, () => "0.0.0.0:49200"));
  assert.throws(() => localUrls(env, () => "127.0.0.1:49200"));
});

test("rendered app, realm, migration image and grants agree with the second worktree's origins", () => {
  const env = localEnvironment("/worktrees/second", true);
  const urls = { app: "http://localhost:49200", idp: "http://localhost:49201" };
  const manifests = parseAllDocuments(
    execFileSync("kubectl", ["kustomize", "deploy/overlays/local"], {
      encoding: "utf8",
    }),
  ).map((doc) => doc.toJSON());
  const resources = localResources(manifests, env, urls);
  const config = resources.find((item) => item.data?.OIDC_ISSUER);
  const realm = JSON.parse(
    resources.find((item) => item.data?.["knowledge-realm.json"]).data[
      "knowledge-realm.json"
    ],
  );
  const keycloak = resources.find(
    (item) =>
      item.kind === "Deployment" && item.metadata.name === "knowledge-keycloak",
  );
  const app = resources.find(
    (item) =>
      item.kind === "Deployment" && item.metadata.name === "knowledge-app",
  );
  const client = realm.clients.find(
    (entry) => entry.clientId === "knowledge-hub",
  );
  const workspace = JSON.parse(config.data.ACCESS_BOOTSTRAP_JSON).spaces[0];
  const userId = (name) =>
    realm.users.find((user) => user.username === name).id;
  const issuer = urls.idp + "/realms/knowledge";

  assert.equal(config.data.APP_ORIGIN, urls.app);
  assert.equal(config.data.OIDC_ISSUER, issuer);
  assert.equal(config.data.OIDC_INTERNAL_URL, "http://knowledge-keycloak:8080");
  assert.deepEqual(client.redirectUris, [urls.app + "/auth/callback"]);
  assert.deepEqual(client.webOrigins, [urls.app]);
  assert.equal(
    keycloak.spec.template.spec.containers[0].env.find(
      (entry) => entry.name === "KC_HOSTNAME",
    ).value,
    urls.idp,
  );
  assert.equal(app.spec.template.spec.containers[0].image, env.image);
  assert.deepEqual(workspace.owners, [{ issuer, subject: userId("reviewer") }]);
  assert.deepEqual(workspace.grants, [
    { principalId: hash(issuer, userId("writer")), role: "write" },
    { principalId: hash(issuer, userId("reader")), role: "read" },
  ]);
  assert.deepEqual(workspace.reviewers, [hash(issuer, userId("reviewer"))]);
  assert.equal(
    manifests.find((item) => item.data?.OIDC_ISSUER).data.OIDC_ISSUER,
    "http://localhost:28081/realms/knowledge",
  );
});
