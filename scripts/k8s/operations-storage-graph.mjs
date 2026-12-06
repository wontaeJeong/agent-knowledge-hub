/** Every durable CAS reference, including private staged imports and old immutable attachment versions.
 * Keep aligned with fixed storage migrations021/027. Withdrawal is NOT legal deletion.
 */
const graph = `WITH refs AS (
 SELECT b.workspace_id,'resource'::text AS owner_kind,b.parent_kind,b.parent_id AS owner_id,b.sha256,b.size FROM storage_blobs b
 UNION ALL SELECT s.workspace_id,'resource',s.parent_kind,s.parent_id,b.sha256,b.size FROM storage_attachment_slots s JOIN storage_blobs b ON b.workspace_id=s.workspace_id AND b.id=s.head_id
 UNION ALL SELECT s.workspace_id,'resource',s.parent_kind,s.parent_id,b.sha256,b.size FROM storage_attachment_versions v JOIN storage_attachment_slots s ON s.workspace_id=v.workspace_id AND s.id=v.slot_id JOIN storage_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id
 UNION ALL SELECT l.workspace_id,'resource','page',l.page_id,b.sha256,b.size FROM storage_attachment_links l JOIN storage_blobs b ON b.workspace_id=l.workspace_id AND b.id=l.blob_id
 UNION ALL SELECT s.workspace_id,'resource','source',s.source_id,b.sha256,b.size FROM storage_snapshots s JOIN storage_blobs b ON b.workspace_id=s.workspace_id AND b.id=s.blob_id
 UNION ALL SELECT i.workspace_id,'import','import',i.id,p.value->>'sha256',(p.value->>'size')::integer FROM storage_imports i CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.manifest->'stagedBlobs')='array' THEN i.manifest->'stagedBlobs' ELSE '[]'::jsonb END) p WHERE p.value->>'sha256' ~ '^[a-f0-9]{64}$' AND p.value->>'size' ~ '^[0-9]{1,8}$'
 UNION ALL SELECT e.workspace_id,'import','import',e.import_id,b.sha256,b.size FROM storage_import_effects e CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(e.result->'blobMap')='object' THEN e.result->'blobMap' ELSE '{}'::jsonb END) m JOIN storage_blobs b ON b.workspace_id=e.workspace_id AND b.id=m.value
 UNION ALL SELECT e.workspace_id,'import','import',e.import_id,b.sha256,b.size FROM storage_import_effects e CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(e.result->'slotMap')='object' THEN e.result->'slotMap' ELSE '{}'::jsonb END) m JOIN storage_attachment_versions v ON v.workspace_id=e.workspace_id AND v.slot_id=m.value JOIN storage_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id
), live AS (SELECT r.* FROM refs r WHERE
 EXISTS(SELECT 1 FROM operations_legal_holds h WHERE h.workspace_id=r.workspace_id AND h.active AND (h.resource_kind='workspace' OR r.owner_kind='import' OR h.resource_kind=r.parent_kind AND h.resource_id=r.owner_id))
 OR (r.owner_kind='resource' AND NOT EXISTS(SELECT 1 FROM operations_tombstones t WHERE t.workspace_id=r.workspace_id AND t.resource_kind=r.parent_kind AND t.resource_id=r.owner_id AND t.delete_content AND t.blob_hashes ? r.sha256))
 OR (r.owner_kind='import' AND NOT EXISTS(SELECT 1 FROM operations_erased_artifacts e WHERE e.workspace_id=r.workspace_id AND e.artifact_kind='import' AND e.artifact_id=r.owner_id AND e.hashes ? r.sha256)))`;
export async function allContentReferences(db, workspaceId) {
  const rows = (
    await db.query(
      `${graph} SELECT * FROM refs ${workspaceId === undefined ? "" : "WHERE workspace_id=$1"}
       ORDER BY workspace_id,owner_kind,parent_kind,owner_id,sha256 LIMIT 100001`,
      workspaceId === undefined ? [] : [workspaceId],
    )
  ).rows;
  if (rows.length > 100000) throw Error("CONTENT_REFERENCE_GRAPH_BOUND");
  return rows;
}
export async function backupReferenceRows(db) {
  const rows = (
    await db.query(
      `${graph}, required AS (
        SELECT sha256,size FROM live
        UNION ALL
        SELECT h.sha256,a.purge_size FROM operations_erased_artifacts a
        LEFT JOIN LATERAL jsonb_array_elements_text(a.hashes) h(sha256) ON true
        WHERE a.artifact_kind='attachment-version' AND NOT a.purge_completed
      ) SELECT DISTINCT sha256,size FROM required ORDER BY sha256,size LIMIT 100001`,
    )
  ).rows;
  if (rows.length > 100000) throw Error("MANIFEST_REFERENCE_BOUND");
  for (const [i, ref] of rows.entries()) {
    if (!/^[a-f0-9]{64}$/.test(ref.sha256) || !Number.isSafeInteger(ref.size) ||
        ref.size < 1 || ref.size > 5242880 || rows[i-1]?.sha256 === ref.sha256)
      throw Error("MANIFEST_REFERENCE_INTEGRITY");
  }
  return rows;
}
/** Both archive formats authenticate entry bytes before this check. An
 * authenticated archive can still omit a file required by the restored DB. */
export async function requireRestoredBlobReferences(db, available, deletedHashes) {
  const deleted = new Set(deletedHashes);
  for (const ref of await backupReferenceRows(db))
    if (!deleted.has(ref.sha256) && available.get(ref.sha256) !== ref.size)
      throw Error("RESTORED_BLOB_MISSING");
}
export async function hashHasLiveReference(db, sha256) {
  return !!(
    await db.query(`${graph} SELECT 1 FROM live WHERE sha256=$1 LIMIT 1`, [
      sha256,
    ])
  ).rowCount;
}


export async function lockRetainedBackup(db) {
  const bound = await db.query("SELECT 1 FROM operations_tombstones WHERE id='restore-quarantine' LIMIT 1");
  if (!bound.rowCount) return false;
  const {RESTORE_FILES_GATE} = await import("../../server/operations/recovery-files.ts");
  await db.query("SELECT pg_advisory_lock_shared($1)",[RESTORE_FILES_GATE]);
  return true;
}
export async function checkRetainedBackup(db,root) {
  const {checkBoundContent} = await import("../../server/operations/recovery-files.ts");
  await checkBoundContent(db, "backup", root);
}
export async function releaseBackupLocks(db,mutationLock,retainedLock) {
  try {
    if (mutationLock !== undefined) await db.query("SELECT pg_advisory_unlock($1)",[mutationLock]);
    if (retainedLock) {
      const {RESTORE_FILES_GATE}=await import("../../server/operations/recovery-files.ts");
      await db.query("SELECT pg_advisory_unlock_shared($1)",[RESTORE_FILES_GATE]);
    }
  } catch(error) {
    db.release(true);
    throw error;
  }
  db.release();
}
