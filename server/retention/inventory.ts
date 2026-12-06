import {assertSavedViewsSchema,isPersonalViewTable,savedViewProjection} from "../convenience/views-schema";
import {assertPublishedLinksSchema} from "../convenience/links";
import {assertDocumentOrderSchema} from "../convenience/structure-schema";
import { directoryEventControlSchemas, assertDirectoryEventControlSchema } from '../identity/directory-event-controls';
import {assertAudienceSchema,audienceTable,audienceProjection,audienceSessionTable,audienceSessionProjection} from '../audiences/inventory';
import { sourceSyncSchemas } from "../source-sync/retention";
import { assertSharedDraftSchema } from "../workflows/realtime/schema";
import { assertWebhookReceiptColumns, maxWebhookReceipts, webhookReceiptTable } from "../integrations/webhook-lifecycle";
import type { PoolClient } from "pg";
import type { ProductRow } from "../operations/erasure";
import { releasedImportTables, releasedImportProjection } from "../operations/released-imports";
// The same storage/product graph classes as operations erasure, including immutable
// histories and released private imports. Unknown/new classes are never deleted.
const productTables = new Set([
  "content_retention_plans",
  audienceTable,audienceSessionTable,
  "source_sync_connections", "source_sync_files",
  "workflow_shared_rooms","workflow_shared_presence",
  webhookReceiptTable,
  "personal_saved_views","personal_saved_view_mutations",
  "workflow_bulk_requests","workflow_bulk_items",
  "published_page_links","workflow_document_order","scheduled_publications","sources","pages","versions","batches","requests","publications","approvals",
  "workflow_access_requests","workflow_activity","workflow_comments","workflow_document_state","workflow_draft_disclosures","workflow_draft_recovery_grants","workflow_draft_revision_history","workflow_draft_save_mutations","workflow_drafts","workflow_events","workflow_notifications","workflow_preferences","workflow_source_state","workflow_subscriptions","workflow_templates",
  "runtime_answers","runtime_execution_grants","runtime_jobs","runtime_lints","runtime_request_traces",
  "agent_api_keys","agent_device_clients","agent_device_grants","agent_key_audit","agent_key_requests","agent_outcomes","agent_personal_pages","agent_personal_revisions","agent_requests","agent_review_signals",
  "refinement_authority_policies","refinement_authority_sources",
  "refinement_claims","refinement_evidence","refinement_outcomes","refinement_requests","refinement_reviews",
  "durable_jobs","durable_job_outbox","durable_model_calls","durable_schedules","durable_schedule_versions","durable_schedule_runs",
  "storage_imports","storage_import_sources","storage_import_effects","storage_snapshots","storage_attachment_links","storage_attachment_slots","storage_attachment_versions","storage_blobs",
  "board_posts","board_comments","board_reads","identity_emergencies","import_model_calls","model_usage_events","model_source_policies","policy_events","policy_private_import_sources",
  "question_feedback","question_feedback_work","question_threads","question_turns",
  "version_metadata","version_metadata_events","version_restore_applications","version_restore_plans","version_restore_previews","versions_decisions",
  "collaboration_events","collaboration_subscriptions",
  "collaboration_delivery_events","collaboration_delivery_receipts","collaboration_digest_outbox","collaboration_digest_plans","collaboration_review_cadence","collaboration_review_due_work",
  "governance_business_owners","governance_events","governance_handoffs","governance_review_assignments","governance_type_policies",
]);
export function contains(value: unknown, target: string): boolean {
  if (value === target) return true;
  if (Array.isArray(value)) return value.some((v) => contains(v, target));
  return (
    !!value &&
    typeof value === "object" &&
    Object.entries(value).some(([k, v]) => k === target || contains(v, target))
  );
}
/** Keep private bodies/titles inside PostgreSQL. Hash changes into the preview
 * without materializing them in the service or exposing them in a receipt. */
function privateProjection(table:string):string | undefined {
  if(isPersonalViewTable(table))return savedViewProjection;
  if(table === "refinement_authority_policies" || table === "refinement_authority_sources")
    return `(to_jsonb(t)-'domain'-'exception_rule') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if(table === "workflow_bulk_requests" || table === "workflow_bulk_items") return `(to_jsonb(t)-'reason'-'patch'-'result'-'session_id'-'token_hash') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "batches") return `(to_jsonb(t)-'data') || jsonb_build_object('sourceIds',(SELECT jsonb_agg(s->'id') FROM jsonb_array_elements(t.data->'snapshots') s),'pageIds',(SELECT jsonb_agg(u->'id') FROM jsonb_array_elements(t.data->'updates') u),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "scheduled_publications") return `(to_jsonb(t)-'session_id'-'request_key'-'result') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if(table===audienceTable)return audienceProjection;
  if(table===audienceSessionTable)return audienceSessionProjection;
  if (table === "workflow_shared_rooms") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('sourceIds',t.data->'sourceIds','dependencyVersions',t.data->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "workflow_shared_presence") return `(to_jsonb(t)-'session_id')`;
  if (table === "collaboration_subscriptions") return `(to_jsonb(t)-'target') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "versions") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('at',t.data->'at','sourceIds',t.data->'sourceIds','pageIds',t.data->'pageIds','provenance',CASE WHEN NOT (t.data ? 'provenance') OR t.data->'provenance'='null'::jsonb THEN NULL WHEN jsonb_typeof(t.data->'provenance')='object' THEN jsonb_build_object('pageIds',t.data->'provenance'->'pageIds','sourceIds',t.data->'provenance'->'sourceIds') ELSE 'false'::jsonb END,'dependencyVersions',t.data->'dependencyVersions','linkReferences',CASE
      WHEN NOT (t.data ? 'linkReferences') THEN NULL
      WHEN jsonb_typeof(t.data->'linkReferences') <> 'array' THEN 'false'::jsonb
      ELSE (SELECT coalesce(jsonb_agg(jsonb_build_object('targetPageId', CASE
        WHEN jsonb_typeof(ref->'targetPageId')='string' AND (ref->>'targetPageId') ~ '^[a-zA-Z0-9_-]{1,100}$'
        THEN ref->'targetPageId' ELSE NULL END)), '[]'::jsonb)
        FROM jsonb_array_elements(t.data->'linkReferences') ref)
      END),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "sources") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('id',t.data->'id','createdAt',t.data->'createdAt','targetPageId',t.data->'targetPageId','importId',t.data->'importId','importRunId',t.data->'importRunId','manualProvenance',t.data->'manualProvenance'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "pages") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('id',t.data->'id','links',t.data->'links'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "runtime_execution_grants") return `(to_jsonb(t)-'credential_id'-'parent_credential_id'-'parent_session_id'-'parent_session_snapshot'-'request_key') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "durable_jobs") return `(to_jsonb(t)-'input'-'checkpoint'-'result'-'idempotency_key'-'credential_id') || jsonb_build_object('input',jsonb_build_object('pageIds',t.input->'pageIds','sourceIds',t.input->'sourceIds'),'private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "durable_job_outbox") return `(to_jsonb(t)-'payload') || jsonb_build_object('job_kind',(SELECT j.kind FROM durable_jobs j WHERE j.id=t.job_id),'private_payload_sha256',encode(sha256(convert_to(t.payload::text,'UTF8')),'hex'))`;
  if (table === "workflow_events") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('pageId',t.data->'pageId','sourceId',t.data->'sourceId','draftId',t.data->'draftId','version',t.data->'version','replacementId',CASE WHEN t.kind='source.correct' THEN t.data->'replacementId' END),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "workflow_templates") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('producerDraftIds',t.data->'producerDraftIds','sourceDraftId',t.data->'sourceDraftId','sourceDraftRevision',t.data->'sourceDraftRevision','originPageId',t.data->'originPageId','sourceIds',t.data->'sourceIds','dependencyVersions',t.data->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (["runtime_answers","runtime_lints","batches","requests","publications","storage_imports","storage_import_effects","workflow_comments","workflow_notifications","workflow_preferences","workflow_templates","workflow_document_state","workflow_source_state","refinement_evidence","refinement_claims","refinement_outcomes","refinement_requests","refinement_reviews","version_metadata","version_metadata_events","version_restore_previews","version_restore_plans","versions_decisions","governance_events","governance_handoffs","collaboration_digest_plans","policy_events","policy_private_import_sources","model_source_policies"].includes(table))
    return `(to_jsonb(t)-'data'-'result'-'manifest'-'payload'-'snapshot'-'before_snapshot'-'after_snapshot'-'anchors'-'preferences'-'reasons'-'attribution'-'work') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (["agent_api_keys","agent_device_clients","agent_device_grants","agent_key_audit","agent_key_requests","model_usage_events","storage_blobs","workflow_access_requests","identity_emergencies"].includes(table))
    return `(to_jsonb(t)-'name'-'reason'-'route'-'token_hash'-'device_hash'-'user_code'-'suffix'-'model'-'deployment_id'-'filename') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "workflow_draft_disclosures") return `(to_jsonb(t)-'snapshot'-'dependency_envelope'-'decisions'-'submission'-'audience'-'request_mutation_id') || jsonb_build_object('snapshot',jsonb_build_object('templateIds',t.snapshot->'templateIds'),'sourceIds',t.dependency_envelope->'sourceIds','pageIds',t.dependency_envelope->'pageIds','private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  if (table === "workflow_drafts") return `jsonb_build_object('workspace_id',t.workspace_id,'owner_id',t.owner_id,'id',t.id,'revision',t.revision,'updated_at',t.updated_at,'data',jsonb_build_object('pageId',t.data->'pageId','parentId',t.data->'parentId','templateId',t.data->'templateId','sourceIds',t.data->'sourceIds','dependencyVersions',t.data->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "workflow_draft_revision_history") return `(to_jsonb(t)-'data') || jsonb_build_object('data',jsonb_build_object('pageId',t.data->'pageId','parentId',t.data->'parentId','templateId',t.data->'templateId','sourceIds',t.data->'sourceIds','dependencyVersions',t.data->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.data::text,'UTF8')),'hex'))`;
  if (table === "workflow_draft_save_mutations") return `(to_jsonb(t)-'result') || jsonb_build_object('result',jsonb_build_object('pageId',t.result->'pageId','sourceIds',t.result->'sourceIds','dependencyVersions',t.result->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.result::text,'UTF8')),'hex'))`;
  if (table === "workflow_draft_recovery_grants") return `(to_jsonb(t)-'binding') || jsonb_build_object('binding',jsonb_build_object('id',t.binding->'id','pageId',t.binding->'pageId','sourceIds',t.binding->'sourceIds','dependencyVersions',t.binding->'dependencyVersions'),'private_payload_sha256',encode(sha256(convert_to(t.binding::text,'UTF8')),'hex'))`;
  if (["board_posts","board_comments","question_turns","question_feedback","question_feedback_work","agent_personal_pages","agent_personal_revisions","agent_outcomes","agent_requests"].includes(table))
    return `(to_jsonb(t)-'key'-'question'-'sealed'-'reason'-'evidence'-'input_envelope'-'evidence_keys'-'data'-'result'-'title'-'body'-'content') || jsonb_build_object('private_payload_sha256',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'))`;
  return undefined;
}
export function unknownPrivateReference(row: {table:string;data:Record<string,unknown>}) {
  if (row.table === "workflow_shared_rooms") return true;
  if (row.table === "personal_saved_views" || row.table === "refinement_authority_policies")return true;
  if (row.table === "durable_jobs") return row.data.kind !== "retention";
  if (row.table === "durable_job_outbox") return row.data.job_kind !== "retention";
  return ["runtime_answers","runtime_lints","batches","requests","publications","storage_imports","storage_import_effects","workflow_comments","workflow_notifications","workflow_preferences","workflow_templates","workflow_events","workflow_document_state","workflow_source_state","refinement_evidence","refinement_claims","refinement_outcomes","refinement_requests","refinement_reviews","version_metadata","version_metadata_events","version_restore_previews","version_restore_plans","versions_decisions","governance_events","governance_handoffs","collaboration_digest_plans","policy_events","policy_private_import_sources","model_source_policies","agent_api_keys","agent_device_clients","agent_device_grants","agent_key_audit","agent_key_requests","model_usage_events","workflow_access_requests","identity_emergencies"].includes(row.table);
}
export async function inventory(
  db: PoolClient,
  workspaceId: string,
): Promise<ProductRow[]> {
  await assertSavedViewsSchema(db,"RETENTION_GRAPH_UNSUPPORTED");
  await assertPublishedLinksSchema(db,"RETENTION_GRAPH_UNSUPPORTED");
  await assertDocumentOrderSchema(db,"RETENTION_GRAPH_UNSUPPORTED");
  await assertAudienceSchema(db);
  const columns = (
    await db.query(
      "SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,column_name",
    )
  ).rows;
  assertSharedDraftSchema(columns,"RETENTION_GRAPH_UNSUPPORTED");
  assertWebhookReceiptColumns(columns);
  // These independently introduced control tables contain authority or host
  // configuration/index-maintenance metadata, never product content or resource lineage. Freeze
  // the exact SQL-visible schema: a future content column must fail closed.
  for (const [name, expected] of Object.entries(sourceSyncSchemas)) {
    const actual = columns.filter(c => c.table_name === name)
      .map(c => `${c.column_name}:${c.data_type}:${c.is_nullable}`).sort();
    if (actual.length && JSON.stringify(actual) !== JSON.stringify([...expected].sort()))
      throw Error("RETENTION_GRAPH_UNSUPPORTED");
  }
  await assertDirectoryEventControlSchema(db,"RETENTION_GRAPH_UNSUPPORTED");
  const compatibleControls: Record<string, readonly string[]> = {
    ...directoryEventControlSchemas,
    operations_erased_artifacts: ["workspace_id:text:NO","artifact_kind:text:NO","artifact_id:text:NO","hashes:jsonb:NO","preview_hash:text:NO","approved_by:text:NO","created_at:timestamp with time zone:NO","identity_hash:text:YES","purge_lineage:jsonb:YES","purge_size:integer:YES","purge_completed:boolean:NO"],
    content_retention_plans: ["workspace_id:text:NO","id:text:NO","requested_by:text:NO","selection:jsonb:NO","preview_hash:text:NO","policy_revision:integer:NO","state:text:NO","reviewed_by:text:YES","review_hash:text:YES","receipt:jsonb:YES","created_at:timestamp with time zone:NO","expires_at:timestamp with time zone:NO"],
    workflow_personal_library_state:["workspace_id:text:NO","principal_id:text:NO","revision:bigint:NO"],
    workflow_personal_library_mutations:["workspace_id:text:NO","principal_id:text:NO","mutation_id:text:NO","payload_hash:text:NO","visibility_hash:text:NO","revision:bigint:NO","created_at:timestamp with time zone:NO"],
    collaboration_inbox_state:["workspace_id:text:NO","principal_id:text:NO","next_sequence:bigint:NO","revision:bigint:NO"],
    collaboration_inbox_mutations:["workspace_id:text:NO","principal_id:text:NO","mutation_id:text:NO","payload_hash:text:NO","visibility_hash:text:YES","updated:integer:NO","created_at:timestamp with time zone:NO"],
    legacy_compat_memberships: ["workspace_id:text:NO","principal_id:text:NO","role:text:NO","subject:text:NO","revoked:boolean:NO","captured_at:timestamp with time zone:NO"],
    legacy_compat_installation: ["singleton:boolean:NO","installation_id:uuid:NO","import_key_fingerprint:text:YES"],
    legacy_compat_manifest_imports: ["manifest_hash:text:NO","backup_hash:text:NO","key_fingerprint:text:NO","captured_at:timestamp with time zone:NO","issued_at:timestamp with time zone:NO","imported_at:timestamp with time zone:NO"],
    search_index_state: ["id:text:NO","last_attempt_at:timestamp with time zone:YES","last_success_at:timestamp with time zone:NO","last_success_kind:text:NO","last_success_job_id:text:YES","last_failure_at:timestamp with time zone:YES","last_failure_code:text:YES","last_failure_job_id:text:YES"],
    search_index_workspace_state: ["workspace_id:text:NO","observed_mutation_at:timestamp with time zone:NO","revision:bigint:NO"],
    storage_collector_connections: ["workspace_id:text:NO","id:text:NO","principal_id:text:NO","configuration_hash:text:NO","active:boolean:NO","revision:integer:NO","created_at:timestamp with time zone:NO"],
  };
  for (const [name, expected] of Object.entries(compatibleControls)) {
    const actual = columns.filter(c => c.table_name === name).map(c => `${c.column_name}:${c.data_type}:${c.is_nullable}`).sort();
    if (actual.length && JSON.stringify(actual) !== JSON.stringify([...expected].sort())) throw Error("RETENTION_GRAPH_UNSUPPORTED");
  }
  // Index observations are derived metadata, not content-retention roots.
  // Freeze foreign keys too: unchanged columns must not silently gain lineage
  // to a job/content row or acquire cascading deletion semantics.
  const indexControlForeignKeys = (await db.query(`
    SELECT src.relname AS name, target_ns.nspname AS target_schema,
      target.relname AS target_table,
      ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum,ord)
        JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum ORDER BY k.ord) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum,ord)
        JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.attnum ORDER BY k.ord) AS target_columns,
      c.confupdtype::text AS on_update, c.confdeltype::text AS on_delete,
      c.confmatchtype::text AS match, c.condeferrable AS deferrable,
      c.condeferred AS initially_deferred, c.convalidated AS validated
    FROM pg_constraint c JOIN pg_class src ON src.oid=c.conrelid
      JOIN pg_namespace ns ON ns.oid=src.relnamespace
      JOIN pg_class target ON target.oid=c.confrelid
      JOIN pg_namespace target_ns ON target_ns.oid=target.relnamespace
    WHERE c.contype='f' AND ns.nspname='public' AND src.relname=ANY($1::text[])
  `, [["search_index_state", "search_index_workspace_state"]])).rows;
  const expectedIndexForeignKeys: Record<string, unknown[]> = {
    search_index_state: [],
    search_index_workspace_state: [{ target_schema: "public", target_table: "workspaces",
      columns: ["workspace_id"], target_columns: ["id"], on_update: "a", on_delete: "a",
      match: "s", deferrable: false, initially_deferred: false, validated: true }],
  };
  for (const [name, expected] of Object.entries(expectedIndexForeignKeys)) {
    if (!columns.some(c => c.table_name === name)) continue;
    const actual = indexControlForeignKeys.filter(fk => fk.name === name).map(({name: _name, ...fk}) => JSON.stringify(fk)).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected.map(fk => JSON.stringify(fk)).sort())) throw Error("RETENTION_GRAPH_UNSUPPORTED");
  }
  const tables = [...new Set<string>(columns.map((c) => c.table_name))].filter(
    (t) => productTables.has(t) || releasedImportTables.has(t),
  );
  // Every workspace table must be explicitly classified, including plain
  // text tables: unknown schemas may contain untracked references.
  const controls = new Set(["access_audit","access_batch_authors","access_credentials","access_grants","access_review_rules","access_reviewers","access_shares","access_source_policy","access_spaces","access_triage","audit","content_retention_holds","content_retention_policies","content_retention_receipts","durable_budget_days","durable_budget_limits","feature_policies","legacy_v1_access_grants","legacy_v1_access_invitations","legacy_v1_access_reviewers","legacy_v1_access_spaces","legacy_v1_access_triage","memberships","operations_audit_archives","operations_audit_chain","operations_erased_artifacts","operations_erasure_receipts","operations_legal_holds","operations_policy","operations_recovery_acl","operations_recovery_class_observations","operations_tombstones","resource_readers","resources","runtime_sessions","storage_tickets","usage_events"]);
  controls.add("identity_event_connections");
  controls.add("legacy_compat_memberships");
  controls.add("storage_collector_connections");
  controls.add("workflow_personal_library_state");
  controls.add("workflow_personal_library_mutations");
  controls.add("collaboration_inbox_state");
  controls.add("collaboration_inbox_mutations");
  controls.add("search_index_workspace_state");
  controls.add("source_sync_retirements");
  const unknown = [...new Set<string>(columns.filter(c => c.column_name === "workspace_id").map(c => c.table_name))].filter(t => !tables.includes(t) && !controls.has(t));
  const globalControls = new Set(["access_group_members","access_groups","access_invitations","access_namespaces","access_principals","access_service_accounts","access_team_members","durable_job_fairness","durable_job_stops","identity_directory_bindings","identity_directory_edges","identity_directory_proofs","identity_events","identity_group_denies","identity_manual_group_members","identity_session_activity","legacy_v1_access_audit","legacy_v1_access_function_definitions","legacy_v1_access_org_members","legacy_v1_access_orgs","legacy_v1_access_principals","legacy_v1_access_team_members","legacy_v1_access_teams","legacy_v1_identity_subjects","model_destinations","oidc_logins","operations_alert_outbox","operations_backups","operations_recovery_releases","runtime_directory_status","schema_migrations","workspaces"]);
  for(const table of Object.keys(directoryEventControlSchemas))globalControls.add(table);
  globalControls.add("legacy_compat_installation");
  globalControls.add("legacy_compat_manifest_imports");
  globalControls.add("search_index_state");
  const baseTables=(await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows;
  if (baseTables.some(r=>!tables.includes(r.table_name) && !controls.has(r.table_name) && !globalControls.has(r.table_name))) throw Error("RETENTION_GRAPH_UNSUPPORTED");
  const foreignRefs=(await db.query(`SELECT DISTINCT src.relname AS name FROM pg_constraint c JOIN pg_class src ON src.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=src.relnamespace JOIN pg_class target ON target.oid=c.confrelid WHERE c.contype='f' AND ns.nspname='public' AND target.relname=ANY($1::text[])`,[["versions","sources","pages","storage_snapshots","storage_blobs","workflow_drafts"]])).rows;
  if (unknown.length || foreignRefs.some(r=>Object.hasOwn(compatibleControls,r.name) || (!tables.includes(r.name) && !controls.has(r.name)))) throw Error("RETENTION_GRAPH_UNSUPPORTED");
  const rows: ProductRow[] = [];
  for (const table of tables) {
    if (table === webhookReceiptTable) continue; // Its reference-only ledger has a separate bound.
    const scoped = columns.some(
      (c) => c.table_name === table && c.column_name === "workspace_id",
    );
    const jobScoped = columns.some(
      (c) => c.table_name === table && c.column_name === "job_id",
    );
    const deliveryScoped =
      table.startsWith("collaboration_") &&
      columns.some(
        (c) => c.table_name === table && c.column_name === "delivery_id",
      );
    const scheduleScoped = table === "durable_schedule_versions" || table === "durable_schedule_runs";
    const keyScoped = table === "agent_key_requests" && columns.some(
      (c) => c.table_name === table && c.column_name === "key_id",
    );
    if (!scoped && !jobScoped && !deliveryScoped && !keyScoped && !scheduleScoped)
      throw Error("RETENTION_GRAPH_UNSUPPORTED");
    const scope = scoped
      ? "workspace_id=$1"
      : jobScoped
        ? "job_id IN(SELECT id FROM durable_jobs WHERE workspace_id=$1)"
        : scheduleScoped
          ? "schedule_id IN(SELECT id FROM durable_schedules WHERE workspace_id=$1)"
        : deliveryScoped
          ? "delivery_id IN(SELECT id FROM collaboration_digest_outbox WHERE workspace_id=$1)"
          : "key_id IN(SELECT id FROM agent_api_keys WHERE workspace_id=$1)";
    const r = await db.query(
      `SELECT t.ctid::text AS locator,${privateProjection(table) ?? releasedImportProjection(table) ?? "to_jsonb(t)"} AS data FROM "${table}" t WHERE ${scope} ORDER BY t.ctid LIMIT 10001`,
      [workspaceId],
    );
    rows.push(...r.rows.map((row) => ({ table, ...row })));
    if (rows.length > 10000) throw Error("RETENTION_GRAPH_BOUND");
  }
  if (tables.includes(webhookReceiptTable)) {
    const receipts = await db.query(
      "SELECT ctid::text AS locator, jsonb_build_object('id',id,'source_id',source_id,'job_id',job_id) AS data FROM inbound_webhook_receipts WHERE workspace_id=$1 LIMIT $2",
      [workspaceId, maxWebhookReceipts + 1],
    );
    if (receipts.rows.length > maxWebhookReceipts) throw Error("RETENTION_GRAPH_BOUND");
    for (const receipt of receipts.rows) rows.push({ table: webhookReceiptTable, ...receipt });
  }
  return rows;
}
