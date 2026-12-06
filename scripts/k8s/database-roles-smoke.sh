#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
prefix="akh-roles-$(openssl rand -hex 8)"
source_db="$prefix-source"
recovery_db="$prefix-recovery"
trap 'docker rm -fv "$source_db" "$recovery_db" >/dev/null 2>&1 || true' EXIT
start_db() {
  docker run -d --name "$1" -p 127.0.0.1::5432 -e POSTGRES_USER=knowledge \
    -e POSTGRES_PASSWORD=synthetic-dba-only postgres:17.6-alpine >/dev/null
  for ((i=0; i<60; i++)); do
    if docker exec "$1" pg_isready -h 127.0.0.1 -U knowledge >/dev/null; then return; fi
    sleep 1
  done
  return 1
}
start_db "$recovery_db"
docker exec "$recovery_db" psql -U knowledge -c "CREATE ROLE knowledge_restore LOGIN CREATEDB PASSWORD 'restore-synthetic'"
for scenario in fresh legacy; do
  start_db "$source_db"
  port=$(docker port "$source_db" 5432/tcp | cut -d: -f2)
  target="@127.0.0.1:$port/knowledge"
  psql_source() { docker exec -i "$source_db" psql -X -v ON_ERROR_STOP=1 -U knowledge; }
  psql_source <<'SQL'
CREATE ROLE knowledge_app LOGIN PASSWORD 'runtime-synthetic';
CREATE ROLE knowledge_migrator LOGIN PASSWORD 'migrate-synthetic';
CREATE ROLE knowledge_backup LOGIN PASSWORD 'backup-synthetic';
SQL
  if [[ $scenario == legacy ]]; then
    DATABASE_URL="postgres://knowledge:synthetic-dba-only$target" bun run migrate:server
    psql_source <<<"INSERT INTO workspaces VALUES('before-cutover');"
  fi
  psql_source < deploy/database/provision.sql
  export TEST_DATABASE_URL="postgres://knowledge_migrator:migrate-synthetic$target"
  DATABASE_URL="$TEST_DATABASE_URL" bun run migrate:server
  if [[ $scenario == legacy ]]; then
    # The site migrator must also correct existing explicit privileges on reruns.
    psql_source <<<"GRANT ALL ON operations_recovery_class_observations TO knowledge_app"
    DATABASE_URL="$TEST_DATABASE_URL" bun run migrate:server
  fi
  RUNTIME_TEST_URL="postgres://knowledge_app:runtime-synthetic$target" bun scripts/k8s/database-roles-smoke.mts
  clone="akh_ops_restore_$(openssl rand -hex 16)"
  docker exec "$source_db" createdb -U knowledge -O knowledge_migrator -T knowledge "$clone"
  clone_target="@127.0.0.1:$port/$clone"
  TEST_DATABASE_URL="postgres://knowledge_migrator:migrate-synthetic$clone_target" \
    BACKUP_TEST_URL="postgres://knowledge_backup:backup-synthetic$clone_target" \
    bun scripts/k8s/retained-backup-roles.mjs
  dbname="akh_ops_restore_$(openssl rand -hex 16)"
  docker exec "$recovery_db" psql -X -v ON_ERROR_STOP=1 -U knowledge_restore -d postgres -c "CREATE DATABASE \"$dbname\" WITH ALLOW_CONNECTIONS false"
  docker exec "$recovery_db" psql -X -v ON_ERROR_STOP=1 -U knowledge_restore -d postgres -c "REVOKE ALL ON DATABASE \"$dbname\" FROM PUBLIC"
  docker exec "$recovery_db" psql -X -v ON_ERROR_STOP=1 -U knowledge_restore -d postgres -c "ALTER DATABASE \"$dbname\" WITH ALLOW_CONNECTIONS true"
  docker exec "$source_db" pg_dump -U knowledge_backup -d knowledge -Fc |
    docker exec -i "$recovery_db" pg_restore -U knowledge_restore --no-owner --no-acl --exit-on-error -d "$dbname"
  recovery_port=$(docker port "$recovery_db" 5432/tcp | cut -d: -f2)
  env -u ACCESS_BOOTSTRAP_JSON DATABASE_URL="postgres://knowledge_restore:restore-synthetic@127.0.0.1:$recovery_port/$dbname" bun run migrate:server
  unsafe=$(docker exec "$recovery_db" psql -X -At -U knowledge_restore -d "$dbname" -c "SELECT count(*) FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid IN(to_regprocedure('public.identity_recovery_revoke_override()'),to_regprocedure('public.operations_privileged_product_redaction(text,tid,jsonb)')) AND a.grantee=0 AND a.privilege_type='EXECUTE'")
  [[ $unsafe == 0 ]]
  count=$(docker exec "$recovery_db" psql -At -U knowledge_restore -d "$dbname" -c 'SELECT count(*) FROM publications')
  [[ $count == 1 ]]
  if [[ $scenario == legacy ]]; then
    [[ $(docker exec "$recovery_db" psql -At -U knowledge_restore -d "$dbname" -c "SELECT count(*) FROM workspaces WHERE id='before-cutover'") == 1 ]]
  fi
  docker rm -fv "$source_db" >/dev/null
  echo "$scenario: role separation, publication, read, backup and isolated logical restore passed"
done
