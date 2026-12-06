#!/usr/bin/env bash
# Build once and run each supported upgrade baseline with the same immutable image.
set -euo pipefail
cd "$(dirname "$0")/../.."
temp=$(mktemp -d "${PWD%/*}/.akh-server-image.XXXXXXXX")
project="akh-image-$(openssl rand -hex 8)"
db="$project-db"
app="$project-app"
issuer="$project-issuer"
cleanup() {
  if [[ $? != 0 ]]; then docker logs "$issuer" 2>&1 || true; fi
  docker rm -fv "$app" "$issuer" "$db" >/dev/null 2>&1 || true
  docker network rm "$project" >/dev/null 2>&1 || true
  rm -rf "$temp"
}
trap cleanup EXIT
if [[ $# == 0 ]]; then
  docker build -f Dockerfile.server --iidfile "$temp/image" .
  image=$(cat "$temp/image")
else
  image=$(docker image inspect --format '{{.Id}}' "$1")
fi
# Exercise the packaged parser with the same restrictions as the deployment and
# without the official Bun image's optional Node-command compatibility shim.
docker run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  -e PATH=/usr/local/bin:/usr/bin:/bin "$image" bun - <<'JS'
import assert from "node:assert/strict";
import { defaultSelection } from "./src/domain/imports.ts";
import { hash } from "./server/imports/parser.ts";
import { isolatedParse } from "./server/imports/isolated-parser.ts";
const bytes = Buffer.from("image parser smoke");
const source = { id: "one", name: "note.txt", bytes, sha256: hash(bytes) };
assert.equal((await isolatedParse([source], defaultSelection)).records[0].text, "image parser smoke");
JS
docker network create --internal "$project" >/dev/null
docker run -d --name "$db" --network "$project" --network-alias db \
  -e POSTGRES_USER=knowledge -e POSTGRES_PASSWORD=smoke-only postgres:17.6-alpine >/dev/null
psql_db() { docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U knowledge "$@"; }
for ((i=0; i<60; i++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U knowledge >/dev/null; then break; fi
  sleep 1
done
psql_db -d knowledge <<'SQL'
CREATE ROLE knowledge_app LOGIN PASSWORD 'runtime-synthetic';
CREATE ROLE knowledge_migrator LOGIN PASSWORD 'migrate-synthetic';
CREATE ROLE knowledge_backup LOGIN PASSWORD 'backup-synthetic';
SQL
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=issuer \
  -addext subjectAltName=DNS:issuer -keyout "$temp/key.pem" -out "$temp/cert.pem" >/dev/null 2>&1
docker run -d --network "$project" --network-alias issuer --name "$issuer" --user 0 \
  -v "$temp:/fixture:ro" -v "$PWD/scripts/server-image/issuer.mjs:/issuer.mjs:ro" \
  "$image" bun /issuer.mjs >/dev/null

# Materialize a real earlier schema with its original migration hashes.
mkdir "$temp/previous" "$temp/released150"
for migration in server/migrations/*.sql; do
  version=${migration##*/}
  if ((10#${version%%-*} <= 147)); then cp "$migration" "$temp/previous/"; fi
  # Main shipped feedback migration 150 before release migration 149.
  if ((10#${version%%-*} <= 148)) || [[ $version == 150-feedback-resolution.sql ]]; then
    cp "$migration" "$temp/released150/"
  fi
done
bootstrap='{"spaces":[{"workspaceId":"smoke","team":{"slug":"smoke","name":"Smoke"},"owners":[{"issuer":"https://issuer:8443","subject":"smoke-reader"}]}]}'
seed_legacy_owner() {
  # Identity registration in the final image can require tables absent from the old schema.
  psql_db -Atq -d knowledge <<'SQL'
INSERT INTO access_principals(id,issuer,subject)
VALUES (encode(sha256(convert_to('https://issuer:8443','UTF8') || decode('00','hex') || convert_to('smoke-reader','UTF8')),'hex'),
        'https://issuer:8443','smoke-reader')
RETURNING id;
SQL
}
seed_session() {
  psql_db -d knowledge <<'SQL'
INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at)
SELECT encode(sha256('synthetic-cookie'::bytea),'hex'),'smoke',id,'synthetic-csrf',subject,'image-smoke',now()+interval '1 hour'
FROM access_principals WHERE subject='smoke-reader';
INSERT INTO identity_session_activity(session_id) SELECT id FROM runtime_sessions;
SQL
}
admin_url=postgres://knowledge:smoke-only@db:5432/knowledge
# Construct only the historical fixture. The final migration entry point requires
# current security functions, so it cannot itself manufacture a pre-163 schema.
baseline_migrate() {
  local baseline=$1 bootstrap_json=${2:-}
  docker run --rm -i --network "$project" -e "DATABASE_URL=$admin_url" \
    -e "ACCESS_BOOTSTRAP_JSON=$bootstrap_json" -v "$temp/$baseline:/app/server/migrations:ro" "$image" bun - <<'JS'
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { bootstrapAccess, validateAccessBootstrap } from "./server/access/index.ts";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = await pool.connect();
try {
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(720291)");
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY, hash text NOT NULL)");
  const directory = "/app/server/migrations/";
  const names = (await readdir(directory)).filter(n => /^\d+-.*\.sql$/.test(n)).sort();
  if (!names.length || names.some(n => Number(n.split("-")[0]) >= 163)) throw Error("BASELINE_FIXTURE_ONLY");
  for (const name of names) {
    const version = Number(name.split("-")[0]);
    const sql = await readFile(directory + name, "utf8");
    const hash = createHash("sha256").update(sql).digest("hex");
    const previous = await db.query("SELECT hash FROM schema_migrations WHERE version=$1", [version]);
    if (previous.rowCount && previous.rows[0].hash !== hash) throw Error("Migration checksum mismatch");
    if (!previous.rowCount) {
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations VALUES($1,$2)", [version, hash]);
    }
  }
  await db.query("COMMIT");
} catch (error) {
  await db.query("ROLLBACK");
  throw error;
} finally {
  db.release();
}
if (process.env.ACCESS_BOOTSTRAP_JSON) {
  const input = validateAccessBootstrap(JSON.parse(process.env.ACCESS_BOOTSTRAP_JSON));
  for (const space of input.spaces ?? [])
    await pool.query("INSERT INTO workspaces VALUES($1) ON CONFLICT DO NOTHING", [space.workspaceId]);
  await bootstrapAccess(pool, input);
}
await pool.end();
JS
}
migrator_url=postgres://knowledge_migrator:migrate-synthetic@db:5432/knowledge
app_url=postgres://knowledge_app:runtime-synthetic@db:5432/knowledge
for scenario in fresh upgraded released150; do
  migrate=(docker run --rm --network "$project")
  if [[ $scenario != fresh ]]; then
    baseline=previous
    last=147
    if [[ $scenario == released150 ]]; then baseline=released150; last=150; fi
    # Reset only this smoke's private container. Model the previous release's DBA-owned PVC.
    psql_db -d postgres -c 'DROP DATABASE knowledge' -c 'CREATE DATABASE knowledge'
    baseline_migrate "$baseline"
    [[ $(psql_db -At -d knowledge -c 'SELECT max(version) FROM schema_migrations') == "$last" ]]
    [[ $(psql_db -At -d knowledge -c 'SELECT count(*) FROM schema_migrations WHERE version=149') == 0 ]]
    legacy_owner=$(seed_legacy_owner)
    legacy_bootstrap='{"spaces":[{"workspaceId":"smoke","team":{"slug":"smoke","name":"Smoke"},"owners":[{"principalId":"'"$legacy_owner"'"}]}]}'
    baseline_migrate "$baseline" "$legacy_bootstrap"
    seed_session
  fi
  psql_db -d knowledge < deploy/database/provision.sql
  "${migrate[@]}" -e "DATABASE_URL=$migrator_url" -e "ACCESS_BOOTSTRAP_JSON=$bootstrap" "$image" bun run migrate:server
  if [[ $scenario == fresh ]]; then seed_session; fi
  docker run -d --name "$app" --network "$project" --read-only --tmpfs /tmp \
    --tmpfs /blobs:uid=1000,gid=1000 -v "$temp/cert.pem:/issuer.pem:ro" \
    -e NODE_EXTRA_CA_CERTS=/issuer.pem -e APP_ORIGIN=https://smoke.invalid -e OIDC_ISSUER=https://issuer:8443 \
    -e OIDC_CLIENT_ID=image-smoke -e OIDC_CLIENT_SECRET=synthetic -e 'OIDC_GROUP_ROLES={"readers":"reader"}' \
    -e "DATABASE_URL=$app_url" -e AKH_BLOB_ROOT=/blobs -e AKH_AUDIT_ROOT=/tmp/audit \
    -e AUDIT_EXPORT_KEY="$(openssl rand -hex 32)" -e AUDIT_SIGNING_KEY="$(openssl rand -hex 32)" \
    "$image" >/dev/null
  for ((i=0; i<60; i++)); do
    if docker exec "$app" bun -e 'fetch("http://localhost:8080/readyz").then(async r=>process.exit(r.ok && (await r.json()).ready===true?0:1)).catch(()=>process.exit(1))'; then break; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$app") != true || $i == 59 ]]; then docker logs "$app"; exit 1; fi
    sleep 1
  done
  docker exec -i "$app" bun - <<'JS'
import assert from "node:assert/strict";
const url = "http://localhost:8080/api/v1/me";
assert.equal((await fetch(url)).status, 401);
const response = await fetch(url, { headers: { cookie: "akh_session=synthetic-cookie" } });
assert.equal(response.status, 200);
const me = await response.json();
assert.equal(me.workspaceId, "smoke");
assert.equal(me.principalId, (await import("node:crypto")).createHash("sha256").update("https://issuer:8443\0smoke-reader").digest("hex"));
JS
  docker rm -fv "$app" >/dev/null
  echo "$scenario: site-role migration, readiness, anonymous denial and authenticated read passed for $image"
done
