import { execFileSync, spawn } from "node:child_process";
import {
  readFile, writeFile,
  mkdtemp,
  realpath,
  open,
  rm,
  unlink,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomUUID, createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { openBundle, restoreFiles } from "./operations-backup.mjs";
import {
  verifyArchive,
  promoteVerifiedArchive,
  discardVerifiedArchive,
} from "./operations-stream.mjs";
import { bindExtractedContent, rejectHeldArchiveExclusions } from "../../server/operations/recovery-files.ts";
import { requireRestoredBlobReferences } from "./operations-storage-graph.mjs";
import { createPrivateRestoreDatabase } from "./restore-database-isolation.mjs";
const [file] = process.argv.slice(2);
const env = process.env;
if (
  !file ||
  !env.DATABASE_URL ||
  !env.RECOVERY_LEDGER_FILE ||
  !env.AUDIT_EXPORT_KEY ||
  !env.AUDIT_SIGNING_KEY
) {
  console.error(
    "Usage: DATABASE_URL=local-forward RECOVERY_LEDGER_FILE=... AUDIT_EXPORT_KEY=... AUDIT_SIGNING_KEY=... BACKUP_KEYS_JSON=... bun scripts/k8s/verify-restore.mjs FILE",
  );
  process.exit(1);
}
// Site restores are confined to a separate cluster, reached through an explicit
// loopback tunnel using a restore-only account. The local Kind rehearsal remains supported.
const url = new URL(env.DATABASE_URL);
const isolated = env.RESTORE_TARGET === "ISOLATED_RECOVERY_CLUSTER";
if (url.hostname !== "127.0.0.1" || !url.port ||
    (isolated ? (url.username !== "knowledge_restore" || url.pathname !== "/postgres" || url.search || url.hash)
              : url.port !== "55459"))
  throw Error("LOCAL_RESTORE_FORWARD_REQUIRED");
const role = isolated ? "knowledge_restore" : "knowledge";
const base = ["--context","kind-knowledge-hub-dev","-n","agent-knowledge-hub-local","exec","-i","knowledge-db-0","--"];
const clientEnv = isolated ? {
  PATH: env.PATH, PGHOST: url.hostname, PGPORT: url.port, PGUSER: role,
  PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: "postgres", PGCONNECT_TIMEOUT: "5",
} : env;
const command = args => isolated ? args : ["kubectl", ...base, ...args];
const run = (args, input) => {
  const [bin,...flags] = command(args);
  return execFileSync(bin,flags,{input,env:clientEnv,maxBuffer:512 * 1024 * 1024,stdio:"pipe"});
};
const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
let created = false,
  pool,
  verified,
  recoveryRoot,
  successful = false, receipt;
const started = Date.now();
try {
  const { readRecoveryLedger, secureRestoredDatabase } = await import("../../server/operations/recovery.ts");
  const ledger = readRecoveryLedger(
    await readFile(env.RECOVERY_LEDGER_FILE, "utf8"),
    env.AUDIT_EXPORT_KEY,
    env.AUDIT_SIGNING_KEY,
  );
  const keys = env.BACKUP_KEYS_JSON
    ? JSON.parse(env.BACKUP_KEYS_JSON)
    : { current: env.AGENT_KNOWLEDGE_HUB_BACKUP_KEY };
  const first = await open(file, "r"),
    magic = Buffer.alloc(6);
  try {
    await first.read(magic, 0, 6, 0);
  } finally {
    await first.close();
  }
  const streaming = magic.toString() === "AKH3\r\n";
  let bundle;

  if (streaming)
    verified = await verifyArchive({
      file,
      keys,
      stagingRoot: env.RESTORE_STAGING_DIRECTORY ?? (await realpath(tmpdir())),
      maxStagingBytes: Number(env.BACKUP_MAX_PLAINTEXT_BYTES ?? 16 * 1024 ** 3),
    });
  else bundle = openBundle(await readFile(file, "utf8"), keys);
  const manifest = streaming ? verified.manifest : bundle.manifest;
  if (isolated && !env.RESTORE_STAGING_DIRECTORY) throw Error("PRIVATE_RESTORE_STAGING_REQUIRED");
  if (isolated) {
    const restoredSystem = run(["psql","-X","-At","-d","postgres","-c","SELECT system_identifier::text FROM pg_control_system()"]).toString().trim();
    if (!/^\d+$/.test(manifest.metadata?.systemIdentifier) || manifest.metadata.systemIdentifier === restoredSystem)
      throw Error("SEPARATE_RESTORE_CLUSTER_REQUIRED");
  }
  // A newly created PostgreSQL DB grants PUBLIC CONNECT/TEMP by default.
  // Disable connections from creation until those grants have been removed.
  const adminPool = new pg.Pool({connectionString:url.href,connectionTimeoutMillis:5000});
  try {
    const actualRole = (await adminPool.query("SELECT current_user AS role")).rows[0].role;
    if (actualRole !== role) throw Error("RESTORE_ROLE_MISMATCH");
    await createPrivateRestoreDatabase(adminPool,database,()=>{created=true;});
  } finally { await adminPool.end(); }
  const restoreArgs = [
    "pg_restore",
    "-U",
    role,
    "--exit-on-error",
    "--no-owner",
    "--no-acl",
    "-d",
    database,
  ];
  if (streaming) {
    const [bin,...flags] = command(restoreArgs);
    const child = spawn(bin, flags, {
      env: clientEnv,
      stdio: ["pipe", "pipe", "pipe"],
      signal: AbortSignal.timeout(Number(env.RESTORE_TIMEOUT_MS ?? 1800000)),
    });
    child.stdout.resume();
    child.stderr.resume();
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(Error("RESTORE_FAILED")),
      );
    });
    await Promise.all([
      pipeline(createReadStream(verified.databaseFile), child.stdin),
      done,
    ]);
  } else run(restoreArgs, bundle.dump);
  url.pathname = "/" + database;
  pool = new pg.Pool({
    connectionString: url.href,
    connectionTimeoutMillis: 5000,
  });
  const identity = manifest.metadata?.systemIdentifier
    ? {
        backupId: manifest.metadata.backupId,
        database: manifest.metadata.database,
        systemIdentifier: manifest.metadata.systemIdentifier,
        databaseSha256: streaming
          ? manifest.entries[0].sha256
          : manifest.database.sha256,
      }
    : undefined;
  const security = await secureRestoredDatabase(pool, ledger, identity, false, !!identity);
  recoveryRoot = await mkdtemp(
    join(await realpath(env.RESTORE_STAGING_DIRECTORY || tmpdir()), "akh-verified-restore-"),
  );
  const destination = join(recoveryRoot, "content");
  const available = new Map(
    streaming
      ? verified.manifest.entries
          .filter((e) => e.kind === "blob")
          .map((e) => [e.name, e.size])
      : bundle.files.map((f) => [f.sha256, f.size]),
  );
  const referenceClient = await pool.connect();
  try {
    await requireRestoredBlobReferences(referenceClient, available, security.deletedHashes);
    await rejectHeldArchiveExclusions(referenceClient,available,security.deletedHashes);
  } finally {
    referenceClient.release();
  }
  if (streaming) {
    await promoteVerifiedArchive(verified, destination, security.deletedHashes);
    verified = null;
    // The dump is a temporary restore input, NOT content. Never retain pre-erasure plaintext DB copies.
    await unlink(join(destination, "database.dump"));
    const dir = await open(destination, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } else await restoreFiles(bundle, destination, security.deletedHashes);
  if (identity) await bindExtractedContent(pool, destination, available);
  else if (process.argv.includes("--retain-quarantined")) throw Error("VERIFIED_BACKUP_BINDING_REQUIRED");
  receipt = identity && {version:1,...identity,capturedAt:manifest.metadata.capturedAt,schemaSha256:manifest.metadata.schemaSha256};
  successful = true;
} catch {
  console.error("복원 검증 실패. 기존 운영 DB는 수정하지 않았습니다.");
  process.exitCode = 1;
} finally {
  const retain = successful && process.argv.includes("--retain-quarantined") &&
    env.CONFIRM_RETAIN_ISOLATED_RESTORE === "KEEP_QUARANTINED_FOR_CURRENT_POLICY";
  try {
    if (verified) await discardVerifiedArchive(verified);
  } catch { console.error("검증용 평문 staging 정리 실패"); process.exitCode = 1; }
  try {
    if (recoveryRoot && !retain) await rm(recoveryRoot, {recursive:true,force:true});
  } catch { console.error("격리 복원 파일 정리 실패"); process.exitCode = 1; }
  await pool?.end();
  if (created && !retain) {
    try { run(["dropdb", "-U", role, database]); }
    catch { console.error(`직접 생성한 임시 DB 정리 실패: ${database}`); process.exitCode = 1; }
  }
  if (successful && !process.exitCode) {
    const restoreMs = Date.now() - started;
    console.log(`격리 DB+파일 복원 및 삭제/권한 제한 재적용 검증: ${restoreMs} ms`);
    if (retain) console.log(`격리 보존: ${database}, ${join(recoveryRoot,"content")}`);
    else console.log(`정리한 복원 디렉터리: ${recoveryRoot}`);
    if (env.RESTORE_RECEIPT_FILE) {
      if (!isolated || !receipt || !Number.isFinite(Date.parse(receipt.capturedAt)) || retain) throw Error("ISOLATED_CLEAN_RESTORE_REQUIRED_FOR_RECEIPT");
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      await writeFile(env.RESTORE_RECEIPT_FILE, JSON.stringify({...receipt,archiveSha256:hash.digest("hex"),restoreMs,verifiedAt:new Date().toISOString()})+"\n", {mode:0o600,flag:"wx"});
    }
  }
}
