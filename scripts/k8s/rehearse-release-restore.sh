#!/usr/bin/env bash
# Disposable, independently initialized PostgreSQL clusters. No existing database is used.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d)
root=$(cd "$root" && pwd -P)
cleanup() {
  for name in source recovery; do
    if [[ -s "$root/$name/postmaster.pid" ]]; then pg_ctl -D "$root/$name" -m fast stop >/dev/null; fi
  done
  rm -rf "$root"
}
trap cleanup EXIT
start() {
  initdb -D "$root/$1" -U postgres --auth-local=trust --auth-host=scram-sha-256 --pwfile="$root/admin-pass" --no-locale >/dev/null
  mkdir "$root/$1-socket"
  # Separate socket directories allow the same port for local management.
  pg_ctl -D "$root/$1" -l "$root/$1.log" -o "-p $2 -h 127.0.0.1 -k $root/$1-socket" start >/dev/null
}
nextport() {
  node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
}
sourceport=$(nextport)
openssl rand -hex 24 > "$root/admin-pass"
start source "$sourceport"
recoveryport=$(nextport)
start recovery "$recoveryport"
createdb -h "$root/source-socket" -p "$sourceport" -U postgres knowledge
psql -X -v ON_ERROR_STOP=1 -h "$root/recovery-socket" -p "$recoveryport" -U postgres -d postgres \
  -c "CREATE ROLE knowledge_restore LOGIN CREATEDB PASSWORD 'isolated-test-only'" \
  -c 'GRANT EXECUTE ON FUNCTION pg_control_system() TO knowledge_restore' >/dev/null
export PGHOST="$root/source-socket" PGPORT="$sourceport" PGUSER=postgres PGDATABASE=knowledge
export DATABASE_URL="postgres://postgres:$(cat "$root/admin-pass")@127.0.0.1:$sourceport/knowledge"
export AUDIT_EXPORT_KEY="$(openssl rand -hex 32)" AUDIT_SIGNING_KEY="$(openssl rand -hex 32)"
export AGENT_KNOWLEDGE_HUB_BACKUP_KEY="$(openssl rand -hex 32)"
export BACKUP_MAX_PLAINTEXT_BYTES=33554432
export RECOVERY_LEDGER_FILE="$root/ledger" RESTORE_RECEIPT_FILE="$root/receipt.json" AKH_DRILL_ROOT="$root"
npm run migrate:server >/dev/null
node --input-type=module <<'JS'
import pg from "pg";
import {execFileSync} from "node:child_process";
import {mkdir,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {FileTarget} from "./scripts/k8s/operations-backup.mjs";
import {coordinatedArchiveBackup} from "./scripts/k8s/operations-stream-coordinator.mjs";
const root=process.env.AKH_DRILL_ROOT, content=join(root,"content"), bytes=Buffer.from("fixture attachment");
const hash=createHash("sha256").update(bytes).digest("hex"), pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
try {
  await mkdir(content); await writeFile(join(content,hash),bytes);
  await pool.query("INSERT INTO workspaces VALUES('drill'); INSERT INTO memberships VALUES('drill','old-reader','reader'); INSERT INTO resources VALUES('drill','source','s'); INSERT INTO sources(workspace_id,id,data) VALUES('drill','s','{}'); INSERT INTO resource_readers VALUES('drill','source','s','old-reader')");
  await pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES('drill','b','source','s',$1,$2,'text/plain','test.txt','clean','test')",[hash,bytes.length]);
  const target = new FileTarget(join(root,"backup"),content);
  const backup = await coordinatedArchiveBackup({pool,target,contentDirectory:content,key:process.env.AGENT_KNOWLEDGE_HUB_BACKUP_KEY,keyId:"current",gateConfirmed:true,maxStagingBytes:Number(process.env.BACKUP_MAX_PLAINTEXT_BYTES),dumpDatabase:async function*(){yield execFileSync("pg_dump",["-Fc"])}});
  await writeFile(join(root,"archive-path"),target.name(backup.name));
  await pool.query("DELETE FROM resource_readers WHERE principal_id='old-reader'");
  await writeFile(join(root,"simulated-incident"),new Date().toISOString());
} finally {await pool.end()}
JS
node --import tsx scripts/k8s/operations-recovery-ledger.mts "$RECOVERY_LEDGER_FILE"
export DATABASE_URL="postgres://knowledge_restore:isolated-test-only@127.0.0.1:$recoveryport/postgres"
export RESTORE_TARGET=ISOLATED_RECOVERY_CLUSTER RESTORE_STAGING_DIRECTORY="$root"
node scripts/k8s/verify-restore.mjs "$(cat "$root/archive-path")"
node --input-type=module <<'JS'
import {readFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
import {assertRestoreReceipt, assertSourceBackup} from "./scripts/k8s/promotion-evidence.mjs";
const receipt=JSON.parse(await readFile(process.env.RESTORE_RECEIPT_FILE,"utf8")); assertRestoreReceipt(receipt);
execFileSync("psql",["-X","-v","ON_ERROR_STOP=1","-c","CREATE ROLE knowledge_backup LOGIN","-c","GRANT SELECT ON ALL TABLES IN SCHEMA public TO knowledge_backup","-c","GRANT EXECUTE ON FUNCTION pg_control_system() TO knowledge_backup"]);
const onSource = args => execFileSync("psql",args.slice(args.indexOf("psql")+1),{encoding:"utf8"});
assert.equal(assertSourceBackup(onSource,receipt).id,receipt.backupId);
assert.throws(()=>assertSourceBackup(onSource,{...receipt,systemIdentifier:"9999"}), /VERIFIED_BACKUP_SOURCE_MISMATCH/);
assert.throws(()=>assertSourceBackup(onSource,{...receipt,schemaSha256:"0".repeat(64)}), /VERIFIED_BACKUP_SOURCE_MISMATCH/);
execFileSync("psql",["-X","-v","ON_ERROR_STOP=1","-c","UPDATE operations_backups SET created_at = now()-interval '2 hours'"]);
assert.throws(()=>assertSourceBackup(onSource,receipt), /FRESH_DATA_BACKUP_REQUIRED/);
const lossWindowMs=Date.parse(await readFile(process.env.AKH_DRILL_ROOT+"/simulated-incident","utf8"))-Date.parse(receipt.capturedAt);
console.log("local simulated data-loss window (ms):",lossWindowMs,"verified restore and cleanup (ms):",receipt.restoreMs);
JS
[[ -z $(psql -X -At -h "$root/recovery-socket" -p "$recoveryport" -U postgres -d postgres -c "SELECT datname FROM pg_database WHERE datname LIKE 'akh_ops_restore_%'") ]]
