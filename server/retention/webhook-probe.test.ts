import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { fixture, adoptFixture, source } from '../test-support';
import { authorizeInTransaction } from '../access/index';
import { ContentRetentionService } from './service';

async function setup() {
  const f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query("INSERT INTO memberships VALUES($1,'fixture-owner','editor') ON CONFLICT DO NOTHING", [f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING", [f.workspaceId]);
  const actor = { workspaceId: f.workspaceId, principalId: 'fixture-owner' };
  const name = 'webhook-source';
  await f.pool.query("INSERT INTO resources VALUES($1,'source',$2)", [f.workspaceId,name]);
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'source',$2,'fixture-owner')", [f.workspaceId,name]);
  await f.pool.query('INSERT INTO sources(workspace_id,id,data) VALUES($1,$2,$3)', [f.workspaceId,name,{...source,id:name,content:'synthetic unrelated information'}]);
  const sha = createHash('sha256').update(f.workspaceId+'synthetic old bytes').digest('hex');
  const sha2 = createHash('sha256').update(f.workspaceId+'synthetic new bytes').digest('hex');
  await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'old-file','page','topic',$2,5,'text/plain','synthetic.txt','clean','editor'),($1,'head-file','page','topic',$3,5,'text/plain','synthetic.txt','clean','editor')",[f.workspaceId,sha,sha2]);
  await f.pool.query("INSERT INTO storage_attachment_slots VALUES($1,'file-slot','page','topic','head-file',2,false)",[f.workspaceId]);
  await f.pool.query("INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')",[f.workspaceId]);
  const receipt = randomUUID();
  const separateHash = createHash('sha256').update(f.workspaceId+'unrelated synthetic value').digest('hex');
  await f.pool.query(`INSERT INTO inbound_webhook_receipts(workspace_id,id,connection_id,configuration_hash,principal_id,credential_id,stream_hash,event_hash,body_hash,sequence,source_id,source_digest,policy_version,policy_hash) VALUES($1,$2,'test-connection',$3,'test-principal','test-credential',$3,$3,$3,1,$4,$3,1,$3)`,[f.workspaceId,receipt,separateHash,name]);
  const service = new ContentRetentionService(f.pool, authorizeInTransaction);
  return { ...f,actor,service,sha,separateHash,receipt,selection:{kind:'attachment-version',slotId:'file-slot',revision:1} };
}

test('synthetic webhook private hash must not change an unrelated attachment preview', async()=>{
  const f=await setup();
  try {
    const projection = async()=>(await f.pool.query("SELECT jsonb_build_object('id',id,'source_id',source_id,'job_id',job_id) AS data FROM inbound_webhook_receipts WHERE workspace_id=$1 AND id=$2",[f.workspaceId,f.receipt])).rows[0].data;
    const beforeProjection=await projection();
    const before=await f.service.previewPruning(f.actor,{selection:[f.selection]});
    await f.pool.query('UPDATE inbound_webhook_receipts SET body_hash=$3 WHERE workspace_id=$1 AND id=$2',[f.workspaceId,f.receipt,f.sha]);
    const afterProjection=await projection();
    const after=await f.service.previewPruning(f.actor,{selection:[f.selection]});
    console.log(JSON.stringify({case:'synthetic-projection',sameProjection:JSON.stringify(beforeProjection)===JSON.stringify(afterProjection),before:{eligible:before.records[0].eligible,reasons:before.records[0].reasons},after:{eligible:after.records[0].eligible,reasons:after.records[0].reasons}}));
    expect(afterProjection).toEqual(beforeProjection);
    expect(JSON.stringify(after)).not.toContain('test-credential');
    expect(JSON.stringify(after)).not.toContain('test-connection');
    expect(after.records[0].eligible).toBe(before.records[0].eligible);
    expect(after.records[0].reasons).toEqual(before.records[0].reasons);
    // Updating a receipt still invalidates the previous approval snapshot.
    expect(after.hash).not.toBe(before.hash);
    await expect(f.service.planPruning(f.actor,{selection:[f.selection],previewHash:before.hash,policyRevision:before.policyRevision})).rejects.toThrow('RETENTION_PREVIEW_STALE');
  } finally { await f.pool.end(); }
});

test('unbound or directly referenced synthetic webhook job is blocked', async()=>{
  const f=await setup();
  try {
    await f.pool.query("INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('synthetic-job-for-webhook',$1,'fixture-owner','lint','succeeded')",[f.workspaceId]);
    const selection={kind:'runtime-job',id:'synthetic-job-for-webhook'};
    const before=await f.service.previewPruning(f.actor,{selection:[selection]});
    await f.pool.query('UPDATE inbound_webhook_receipts SET job_id=$3 WHERE workspace_id=$1 AND id=$2',[f.workspaceId,f.receipt,selection.id]);
    const after=await f.service.previewPruning(f.actor,{selection:[selection]});
    console.log(JSON.stringify({case:'synthetic-job-link',before:{eligible:before.records[0].eligible,reasons:before.records[0].reasons},after:{eligible:after.records[0].eligible,reasons:after.records[0].reasons}}));
    expect(before.records[0].eligible).toBe(false); // an unbound receipt is uncertain
    expect(before.records[0].reasons).toContain('UNKNOWN_REFERENCE');
    expect(after.records[0].eligible).toBe(false);
    expect(after.records[0].reasons).toContain('UNKNOWN_REFERENCE');
  } finally { await f.pool.end(); }
});

test('synthetic webhook source binding remains part of erasure graph', async()=>{
  const f=await setup(), db=await f.pool.connect();
  try {
    const {inventory}=await import('./inventory');
    const {selectErasureRows}=await import('../operations/erasure');
    const rows=await inventory(db,f.workspaceId);
    const selected=selectErasureRows(rows,{kind:'source',id:'webhook-source'});
    const match=selected.filter(r=>r.table==='inbound_webhook_receipts');
    console.log(JSON.stringify({case:'synthetic-source-link',selectedReceiptCount:match.length}));
    expect(match.map(r=>r.data.id)).toEqual([f.receipt]);
  } finally { db.release(); await f.pool.end(); }
});


test.each([['missing-source','missing-source',null],['invalid-source','bad source!',null],['missing-job','webhook-source','missing-job']])('unproven webhook %s is a bounded blocker', async (_label,sourceId,jobId)=>{
  const f=await setup();
  try {
    await f.pool.query('UPDATE inbound_webhook_receipts SET source_id=$3,job_id=$4 WHERE workspace_id=$1 AND id=$2',[f.workspaceId,f.receipt,sourceId,jobId]);
    const result=await f.service.previewPruning(f.actor,{selection:[f.selection]});
    expect(result.records[0].eligible).toBe(false);
    expect(result.records[0].reasons).toContain('UNKNOWN_REFERENCE');
  } finally { await f.pool.end(); }
});


test('webhook job in a different workspace cannot prove a relationship', async()=>{
  const f=await setup(), other=randomUUID();
  try {
    await f.pool.query('INSERT INTO workspaces(id) VALUES($1)',[other]);
    await f.pool.query(`INSERT INTO durable_jobs(id,workspace_id,principal_id,credential_id,kind,lane,idempotency_key,body_hash,input,envelope,policy_hash,max_attempts,timeout_ms,available_at,created_at,updated_at,budget_day,reserved_tokens,reserved_cost_micros) VALUES ('synthetic-foreign-job',$1,'owner','test-credential','ingest','interactive','synthetic-key','hash', $2,'{}','hash',1,1000,now(),now(),now(),current_date,0,0)`,[other,{sourceIds:['webhook-source']}]);
    await f.pool.query('UPDATE inbound_webhook_receipts SET job_id=$3 WHERE workspace_id=$1 AND id=$2',[f.workspaceId,f.receipt,'synthetic-foreign-job']);
    const result=await f.service.previewPruning(f.actor,{selection:[f.selection]});
    expect(result.records[0].eligible).toBe(false);
    expect(result.records[0].reasons).toContain('UNKNOWN_REFERENCE');
    expect(JSON.stringify(result)).not.toContain('synthetic-foreign-job');
  } finally { await f.pool.end(); }
});


test('verified ingest binding accepts all well-formed visible source IDs and rejects unproven relationships', async()=>{
  const { verifiedWebhookBindings } = await import('./granular');
  const workspace='synthetic-space';
  const sourceRow={table:'sources', locator:'(1,1)', data:{id:'webhook-source',workspace_id:workspace,data:{id:'webhook-source'}}};
  const receiptRow={table:'inbound_webhook_receipts',locator:'(1,2)',data:{id:randomUUID(),source_id:'webhook-source',job_id:'synthetic-job'}};
  const jobRow={table:'durable_jobs',locator:'(1,3)',data:{id:'synthetic-job',workspace_id:workspace,kind:'ingest',input:{sourceIds:['other-source','webhook-source'],pageIds:['topic']}}};
  const rows=[sourceRow,receiptRow,jobRow], readable=new Set([sourceRow]);
  expect(verifiedWebhookBindings(rows,workspace,readable).get(receiptRow.locator)).toEqual({sourceId:'webhook-source',jobId:'synthetic-job'});
  const changedInput={...jobRow,data:{...jobRow.data,input:{sourceIds:['other-source'],pageIds:['topic']}}};
  expect(verifiedWebhookBindings([sourceRow,receiptRow,changedInput],workspace,readable).size).toBe(0);
  expect(verifiedWebhookBindings(rows,workspace,new Set()).size).toBe(0);
  const malformedSource={...sourceRow,data:{...sourceRow.data,data:{id:'different-source'}}};
  expect(verifiedWebhookBindings([malformedSource,receiptRow,jobRow],workspace,new Set([malformedSource])).size).toBe(0);
  expect(verifiedWebhookBindings(rows,'other-space',readable).size).toBe(0);
  const badInput={...jobRow,data:{...jobRow.data,input:{sourceIds:['webhook-source',5],pageIds:['topic']}}};
  expect(verifiedWebhookBindings([sourceRow,receiptRow,badInput],workspace,readable).size).toBe(0);
  const badPages={...jobRow,data:{...jobRow.data,input:{sourceIds:['webhook-source'],pageIds:'not-an-array'}}};
  expect(verifiedWebhookBindings([sourceRow,receiptRow,badPages],workspace,readable).size).toBe(0);
});

test('actual multi-source ingest projection forms a verified synthetic binding but its opaque job remains blocking', async()=>{
  const f=await setup(), db=await f.pool.connect();
  try {
    await f.pool.query(`INSERT INTO durable_jobs(id,workspace_id,principal_id,credential_id,kind,lane,idempotency_key,body_hash,input,envelope,policy_hash,max_attempts,timeout_ms,available_at,created_at,updated_at,budget_day,reserved_tokens,reserved_cost_micros) VALUES ('synthetic-ingest',$1,'fixture-owner','private-credential','ingest','maintenance','synthetic-key','hash', $2,'{}','hash',1,1000,now(),now(),now(),current_date,0,0)`,[f.workspaceId,{sourceIds:['source-a','webhook-source'],pageIds:['topic']}]);
    await f.pool.query('UPDATE inbound_webhook_receipts SET job_id=$3 WHERE workspace_id=$1 AND id=$2',[f.workspaceId,f.receipt,'synthetic-ingest']);
    const {inventory}=await import('./inventory');
    const {verifiedWebhookBindings}=await import('./granular');
    const rows=await inventory(db,f.workspaceId);
    const sourceRow=rows.find(r=>r.table==='sources' && r.data.id==='webhook-source')!;
    const receiptRow=rows.find(r=>r.table==='inbound_webhook_receipts' && r.data.id===f.receipt)!;
    const job=rows.find(r=>r.table==='durable_jobs' && r.data.id==='synthetic-ingest')!;
    expect(job.data.input).toEqual({sourceIds:['source-a','webhook-source'],pageIds:['topic']});
    expect(JSON.stringify(job.data)).not.toContain('private-credential');
    expect(verifiedWebhookBindings(rows,f.workspaceId,new Set([sourceRow])).get(receiptRow.locator)).toEqual({sourceId:'webhook-source',jobId:'synthetic-ingest'});
    const result=await f.service.previewPruning(f.actor,{selection:[f.selection]});
    expect(result.records[0].eligible).toBe(false);
    expect(result.records[0].reasons).toContain('UNKNOWN_REFERENCE');
  } finally { db.release(); await f.pool.end(); }
});

test('multiple selections use consistent webhook blockers in normal and recovery snapshots', async()=>{
  const f=await setup(), db=await f.pool.connect();
  try {
    const sha1=createHash('sha256').update(f.workspaceId+'second old').digest('hex');
    const sha2=createHash('sha256').update(f.workspaceId+'second new').digest('hex');
    await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'second-old','page','topic',$2,5,'text/plain','other.txt','clean','editor'),($1,'second-head','page','topic',$3,5,'text/plain','other.txt','clean','editor')",[f.workspaceId,sha1,sha2]);
    await f.pool.query("INSERT INTO storage_attachment_slots VALUES($1,'second-slot','page','topic','second-head',2,false)",[f.workspaceId]);
    await f.pool.query("INSERT INTO storage_attachment_versions VALUES($1,'second-slot',1,'second-old'),($1,'second-slot',2,'second-head')",[f.workspaceId]);
    const selections=[f.selection,{kind:'attachment-version',slotId:'second-slot',revision:1}];
    const direct=await f.service.previewPruning(f.actor,{selection:selections});
    const listed=await f.service.listPruning(f.actor);
    const selected=listed.items.filter(r=>r.selection.kind==='attachment-version' && ['file-slot','second-slot'].includes(r.selection.slotId) && r.selection.revision===1);
    expect(selected).toHaveLength(2);
    for(const record of selected) {
      const expected=direct.records.find(r=>JSON.stringify(r.selection)===JSON.stringify(record.selection));
      if (!expected) throw Error('SELECTION_NOT_FOUND');
      expect(record.reasons).toEqual(expected.reasons);
      expect(record.eligible).toBe(false);
      expect(record.reasons).toContain('UNKNOWN_REFERENCE');
    }
    const {previewPruning}=await import('./granular');
    const recovery=await previewPruning(db,{workspaceId:f.workspaceId,principalId:'signed-recovery-ledger'}, {selection:selections},true);
    expect(recovery.records.map(r=>r.reasons)).toEqual(direct.records.map(r=>r.reasons));
    expect(JSON.stringify(recovery)).not.toContain('test-credential');
  } finally { db.release(); await f.pool.end(); }
});
