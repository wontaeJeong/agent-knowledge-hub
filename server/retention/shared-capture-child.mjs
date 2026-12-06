import { Pool } from 'pg';
import { authorizeInTransaction } from '../access/index.ts';
import { ContentRetentionService } from './service.ts';

const url=new URL(process.env.TEST_DATABASE_URL ?? '');
if(!/^akh_server_test_[a-f0-9]{32}$/.test(url.pathname.slice(1)))throw Error('OWNED_TEST_DATABASE_REQUIRED');
const workspaceId=process.env.AKH_SYNTHETIC_WORKSPACE,sessionId=process.env.AKH_SYNTHETIC_SESSION;
if(!workspaceId||!sessionId)throw Error('SYNTHETIC_CONTEXT_REQUIRED');
const pool=new Pool({connectionString:url.href,max:1,connectionTimeoutMillis:3000});
let refreshes=0;
const ctx={workspaceId,principalId:'fixture-owner',authorization:{sessionId,revalidate:async()=>{
 if(process.env.AKH_PAUSE_FINAL==='1'&&++refreshes===2){process.stdout.write('FINAL_READY\n');await new Promise(resolve=>process.stdin.once('data',resolve));}
},assertSession:async db=>{
 if(!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND workspace_id=$2 AND principal_id='fixture-owner' AND expires_at>now()",[sessionId,workspaceId])).rowCount)throw Error('UNAUTHENTICATED');
}}};
try {
 const service=new ContentRetentionService(pool,authorizeInTransaction);
 process.stdout.write('STARTED\n');
 const result=await service.previewPruning(ctx,{selection:[{kind:'attachment-version',slotId:'file-slot',revision:1}]});
 process.stdout.write(`DONE ${result.records[0].eligible}\n`);
} finally {await pool.end();}
