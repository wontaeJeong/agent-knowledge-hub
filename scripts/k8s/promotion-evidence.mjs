import { schemaFingerprintSQL } from "./backup-schema.mjs";

const defaults = Object.freeze({rpoSeconds:900, recoverySeconds:14400, drillAgeSeconds:86400, smokeAgeSeconds:900});
export function promotionPolicy(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !(Object.hasOwn(defaults,key))) ||
      !Object.values(input).every(seconds => Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 31536000))
    throw Error("INVALID_SITE_PROMOTION_POLICY");
  return {...defaults,...input};
}
const fresh = (timestamp, now, seconds) => {
  const age = now - Date.parse(timestamp);
  return Number.isFinite(age) && age >= 0 && age <= seconds * 1000;
};
const sha = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const backupId = v => typeof v === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const pageId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export function stageIdentity(deployment, image) {
  const {metadata, spec, status} = deployment;
  if (spec?.template?.spec?.containers?.find(c => c.name === "app")?.image !== image)
    throw Error("APP_IMAGE_NOT_PROMOTED_FROM_STG");
  if (!metadata?.uid || !Number.isSafeInteger(metadata.generation) || metadata.generation < 1 ||
      metadata.deletionTimestamp || status?.observedGeneration !== metadata.generation ||
      spec.replicas !== 1 || status.replicas !== 1 || status.updatedReplicas !== 1 ||
      status.readyReplicas !== 1 || status.availableReplicas !== 1 || status.unavailableReplicas ||
      status.conditions?.some(c => c.type === "Progressing" && c.status === "False") ||
      !status.conditions?.some(c => c.type === "Available" && c.status === "True"))
    throw Error("STG_GENERATION_NOT_READY");
  return { uid: metadata.uid, generation: metadata.generation, image };
}
export function assertRestoreReceipt(backup, now = Date.now(), policy = defaults) {
  if (backup?.version !== 1 || !backupId(backup.backupId) ||
      backup.database !== "knowledge" || !/^\d+$/.test(backup.systemIdentifier) ||
      !sha(backup.archiveSha256) || !sha(backup.databaseSha256) || !sha(backup.schemaSha256) ||
      !fresh(backup.verifiedAt, now, policy.drillAgeSeconds) || !fresh(backup.capturedAt, now, policy.drillAgeSeconds) ||
      Date.parse(backup.capturedAt) > Date.parse(backup.verifiedAt) ||
      !Number.isSafeInteger(backup.restoreMs) || backup.restoreMs < 0 || backup.restoreMs > policy.recoverySeconds * 1000)
    throw Error("RECENT_VERIFIED_RESTORE_REQUIRED");
}
export function validateStageEvidence(deployment, image, object, now = Date.now(), policy = defaults) {
  const stage = stageIdentity(deployment, image);
  const record = JSON.parse(object?.data?.["evidence.json"] ?? "null");
  if (object?.immutable !== true || record?.version !== 1 || record.stage?.uid !== stage.uid ||
      record.stage.generation !== stage.generation || record.stage.image !== stage.image ||
      record.imageVerification?.image !== image || !fresh(record.imageVerification.verifiedAt, now, policy.smokeAgeSeconds) ||
      !pageId(record.smoke?.pageId) || !Number.isSafeInteger(record.smoke.version) ||
      record.smoke.version < 1 || !fresh(record.smoke.checkedAt, now, policy.smokeAgeSeconds))
    throw Error("INVALID_STAGE_EVIDENCE");
  assertRestoreReceipt(record.backup, now, policy);
  assertCurrentBackup(record.current, now, policy);
  return record;
}
export async function smokeStage(origin, id, token, request = fetch) {
  const site = new URL(origin);
  if (site.protocol !== "https:" || site.href !== site.origin + "/" || !pageId(id) || !token)
    throw Error("STG_SMOKE_CONFIGURATION");
  const url = new URL("/api/v1/pages/" + id, site);
  const options = {redirect:"error",signal:AbortSignal.timeout(15000)};
  const anon = await request(url, options);
  await anon.body?.cancel();
  if (anon.status !== 401) throw Error("STG_SMOKE_ANONYMOUS_DENIAL_REQUIRED");
  const authorized = await request(url, {...options,headers:{authorization:"Bearer " + token}});
  if (!authorized.ok) throw Error("STG_SMOKE_READ_FAILED");
  const page = await authorized.json();
  if (page.id !== id || !Number.isSafeInteger(page.version?.number) || page.version.number < 1)
    throw Error("STG_SMOKE_UNEXPECTED_PAGE");
  return {pageId:id,version:page.version.number,checkedAt:new Date().toISOString()};
}

// Every SQL literal below is checked against a fixed identifier grammar first.
function assertCurrentBackup(current, now, policy) {
  if (!backupId(current?.id) || !sha(current?.checksum) || !fresh(current?.capturedAt, now, policy.rpoSeconds))
    throw Error("FRESH_DATA_BACKUP_REQUIRED");
}
export function assertSourceBackup(kube, backup, policy = defaults) {
  const now = Date.now();
  assertRestoreReceipt(backup, now, policy);
  const command = ["exec","knowledge-db-0","--","psql","-X","-At","-v","ON_ERROR_STOP=1",
    "-U","knowledge_backup","-d","knowledge","-c"];
  const result = kube([...command,
    `SELECT count(*) FROM operations_backups WHERE id='${backup.backupId}' AND checksum='${backup.archiveSha256}'
      AND status='complete' AND current_database()='knowledge'
      AND (SELECT system_identifier::text FROM pg_control_system())='${backup.systemIdentifier}'
      AND ${schemaFingerprintSQL}='${backup.schemaSha256}'`]);
  if (result.trim() !== "1") throw Error("VERIFIED_BACKUP_SOURCE_MISMATCH");
  const current = JSON.parse(kube([...command,
    "SELECT json_build_object('id',id,'checksum',checksum,'capturedAt',created_at) FROM operations_backups WHERE status='complete' ORDER BY created_at DESC LIMIT 1",
  ]).trim() || "null");
  assertCurrentBackup(current, now, policy);
  return current;
}
