#!/usr/bin/env bash
# Build once and run both release paths with the same immutable local image ID.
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
  -e POSTGRES_PASSWORD=smoke-only postgres:17.6-alpine >/dev/null
psql_db() { docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres "$@"; }
for ((i=0; i<60; i++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
psql_db -c 'CREATE DATABASE fresh'
psql_db -c 'CREATE DATABASE upgraded'
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=issuer \
  -addext subjectAltName=DNS:issuer -keyout "$temp/key.pem" -out "$temp/cert.pem" >/dev/null 2>&1
docker run -d --network "$project" --network-alias issuer --name "$issuer" --user 0 \
  -v "$temp:/fixture:ro" -v "$PWD/scripts/server-image/issuer.mjs:/issuer.mjs:ro" \
  "$image" bun /issuer.mjs >/dev/null

# Materialize a real earlier schema with its original migration hashes.
mkdir "$temp/previous"
for migration in server/migrations/*.sql; do
  version=${migration##*/}
  if ((10#${version%%-*} <= 147)); then cp "$migration" "$temp/previous/"; fi
done
bootstrap='{"spaces":[{"workspaceId":"smoke","team":{"slug":"smoke","name":"Smoke"},"owners":[{"issuer":"https://issuer:8443","subject":"smoke-reader"}]}]}'
seed_session() {
  psql_db -d "$database" <<'SQL'
INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at)
SELECT encode(sha256('synthetic-cookie'::bytea),'hex'),'smoke',id,'synthetic-csrf',subject,'image-smoke',now()+interval '1 hour'
FROM access_principals WHERE subject='smoke-reader';
INSERT INTO identity_session_activity(session_id) SELECT id FROM runtime_sessions;
SQL
}
for database in fresh upgraded; do
  connection="postgres://postgres:smoke-only@db:5432/$database"
  migrate=(docker run --rm --network "$project" -e "DATABASE_URL=$connection" -e "ACCESS_BOOTSTRAP_JSON=$bootstrap")
  if [[ $database == upgraded ]]; then
    "${migrate[@]}" -v "$temp/previous:/app/server/migrations:ro" "$image" bun run migrate:server
    [[ $(psql_db -At -d "$database" -c 'SELECT max(version) FROM schema_migrations') == 147 ]]
    seed_session
  fi
  "${migrate[@]}" "$image" bun run migrate:server
  if [[ $database == fresh ]]; then seed_session; fi
  docker run -d --name "$app" --network "$project" --read-only --tmpfs /tmp \
    --tmpfs /blobs:uid=1000,gid=1000 -v "$temp/cert.pem:/issuer.pem:ro" \
    -e NODE_EXTRA_CA_CERTS=/issuer.pem -e APP_ORIGIN=https://smoke.invalid -e OIDC_ISSUER=https://issuer:8443 \
    -e OIDC_CLIENT_ID=image-smoke -e OIDC_CLIENT_SECRET=synthetic -e 'OIDC_GROUP_ROLES={"readers":"reader"}' \
    -e "DATABASE_URL=$connection" -e AKH_BLOB_ROOT=/blobs -e AKH_AUDIT_ROOT=/tmp/audit \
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
  echo "$database: migration, readiness, anonymous denial and authenticated read passed for $image"
done
