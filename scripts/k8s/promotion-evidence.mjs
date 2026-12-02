const maxEvidenceAge = 15 * 60 * 1000;
const fresh = (timestamp, now) => {
  const age = now - Date.parse(timestamp);
  return Number.isFinite(age) && age >= 0 && age <= maxEvidenceAge;
};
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
export function assertRestoreReceipt(backup, now = Date.now()) {
  if (backup?.version !== 1 || !/^[0-9a-f-]{36}$/.test(backup.backupId) ||
      backup.database !== "knowledge" || !/^\d+$/.test(backup.systemIdentifier) ||
      !/^[a-f0-9]{64}$/.test(backup.archiveSha256) || !/^[a-f0-9]{64}$/.test(backup.databaseSha256) || !fresh(backup.verifiedAt, now) || !fresh(backup.capturedAt, now) ||
      Date.parse(backup.capturedAt) > Date.parse(backup.verifiedAt) ||
      !Number.isSafeInteger(backup.restoreMs) || backup.restoreMs < 0)
    throw Error("RECENT_VERIFIED_RESTORE_REQUIRED");
}
export function validateStageEvidence(deployment, image, object, now = Date.now()) {
  const stage = stageIdentity(deployment, image);
  const record = JSON.parse(object?.data?.["evidence.json"] ?? "null");
  if (object?.immutable !== true || record?.version !== 1 || record.stage?.uid !== stage.uid ||
      record.stage.generation !== stage.generation || record.stage.image !== stage.image ||
      record.imageVerification?.image !== image || !fresh(record.imageVerification.verifiedAt, now) ||
      !pageId(record.smoke?.pageId) || !Number.isSafeInteger(record.smoke.version) ||
      record.smoke.version < 1 || !fresh(record.smoke.checkedAt, now))
    throw Error("INVALID_STAGE_EVIDENCE");
  assertRestoreReceipt(record.backup, now);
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
export function assertSourceBackup(kube, backup) {
  assertRestoreReceipt(backup);
  const result = kube(["exec","knowledge-db-0","--","psql","-X","-At","-v","ON_ERROR_STOP=1",
    "-U","knowledge_backup","-d","knowledge","-c",
    `SELECT count(*) FROM operations_backups WHERE id='${backup.backupId}' AND checksum='${backup.archiveSha256}' AND status='complete' AND completed_at >= now()-interval '15 minutes' AND (SELECT system_identifier::text FROM pg_control_system())='${backup.systemIdentifier}'`]);
  if (result.trim() !== "1") throw Error("VERIFIED_BACKUP_SOURCE_MISMATCH");
}
