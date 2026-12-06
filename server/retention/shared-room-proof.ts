import {createHash} from "node:crypto";
import {z} from "zod";
import type {PoolClient} from "pg";
import type {Context} from "../service";
import {authorizeActionDb} from "../access/index";
import {assertProductWritesNotErased} from "../operations/product-erasure";
import type {ProductRow} from "../operations/erasure";
import {inspectSharedState} from "../workflows/realtime/crdt";
import {dependencyVersions} from "../workflows/references";
import {sharedRetentionBinding} from "../workflows/realtime/retention-evidence";
import {canonicalGraph, resourceId as id, type Resource} from "./canonical-lineage";

const hash=z.string().regex(/^[a-f0-9]{64}$/);
const metadata=z.object({
  baseVersion:z.number().int().positive(),
  sourceIds:z.array(id).max(100),
  dependencyVersions,
  contributors:z.array(z.string().min(1).max(200)).max(1000),
  lastSubmission:z.object({revision:z.number().int().positive(),submitter:z.string().min(1).max(200),reasonHash:hash,id,hash}).strict().nullable(),
  retentionEvidence:z.object({version:z.literal(1),contentHash:hash,stateHash:hash,bindingHash:hash}).strict(),
}).strict();

/** Only a currently authorized human may turn a private room into a content-
 * dependent decision. Recovery is an internal quarantine path. Returned room
 * origins are never projected in preview/receipts. */
export type SharedRoomProofs=ReadonlySet<string>;
export type SharedRoomInspection={key:string;state:string;contentHash:string};

// A single global background inspector leaves the second worker available to
// interactive edits even when multiple previews run. Bound the waiters and the
// waiting time; inability to obtain proof remains an opaque blocker.
type Waiter={finish:(admitted:boolean)=>void;timer:ReturnType<typeof setTimeout>;signal?:AbortSignal;abort?:()=>void};
let inspectionActive=false;
const inspectionWaiters:Waiter[]=[];
async function acquireInspection(signal?:AbortSignal):Promise<boolean> {
  if(signal?.aborted)throw Error("REQUEST_ABORTED");
  if(!inspectionActive){inspectionActive=true;return true;}
  if(inspectionWaiters.length>=2)return false;
  return new Promise(resolve=>{
    const waiter:Waiter={finish:(admitted)=>{clearTimeout(waiter.timer);if(waiter.abort)signal?.removeEventListener("abort",waiter.abort);resolve(admitted);},timer:setTimeout(()=>{
      const index=inspectionWaiters.indexOf(waiter);
      if(index>=0){inspectionWaiters.splice(index,1);waiter.finish(false);}
    },14000),signal};
    waiter.abort=()=>{const index=inspectionWaiters.indexOf(waiter);if(index>=0){inspectionWaiters.splice(index,1);waiter.finish(false);}};
    inspectionWaiters.push(waiter);signal?.addEventListener("abort",waiter.abort,{once:true});
    if(signal?.aborted)waiter.abort();
  });
}
function releaseInspection() {
  const next=inspectionWaiters.shift();
  if(next)next.finish(true);
  else inspectionActive=false;
}

/** Run the expensive isolated worker only after the graph transaction ends. */
export async function inspectPreparedSharedRooms(items:SharedRoomInspection[],signal?:AbortSignal):Promise<SharedRoomProofs> {
  const proven=new Set<string>();
  if(signal?.aborted)throw Error("REQUEST_ABORTED");
  if(!items.length)return proven;
  const admitted=await acquireInspection(signal);
  if(!admitted){if(signal?.aborted)throw Error("REQUEST_ABORTED");return proven;}
  try {
    // Concurrent processes share host CPU; allow more inspection time while
    // retaining one worker for interactive edits and the opaque fallback.
    const cutoff=performance.now()+45000;
    // Leave one of the two global workers available for interactive room sync.
    for(const item of items) {
      if(signal?.aborted)throw Error("REQUEST_ABORTED");
      if(performance.now()>cutoff)break;
      try {
        const proof=await inspectSharedState(item.state);
        if(signal?.aborted)throw Error("REQUEST_ABORTED");
        if(proof.canonical&&proof.noHiddenText&&proof.contentHash===item.contentHash)proven.add(item.key);
      } catch(error) {
        if(!(error instanceof Error)||!["INVALID_SHARED_UPDATE","RATE_LIMITED"].includes(error.message))throw error;
      }
    }
    return proven;
  } finally {releaseInspection();}
}

export async function verifiedSharedRooms(db:PoolClient,ctx:Context,rows:ProductRow[],readable:Set<ProductRow>,canonical:ReturnType<typeof canonicalGraph>,recovery:boolean,proofs?:SharedRoomProofs,collect?:SharedRoomInspection[]) {
  const rooms=rows.filter(r=>r.table==="workflow_shared_rooms");
  const result=new Map<ProductRow,Set<string>>();
  if (!rooms.length || rooms.length>128) return result;
  if (!recovery) {
    if (ctx.credentialId || ctx.agent || !ctx.authorization?.sessionId) return result;
    try {
      await ctx.authorization.assertSession(db);
      const access=await authorizeActionDb(db,ctx,"draft.write");
      if (access.space.namespaceKind!=="team" || !(await db.query("SELECT 1 FROM access_principals WHERE id=$1 AND kind='human' AND active",[ctx.principalId])).rowCount) return result;
    } catch(error) {
      if (error instanceof Error && ["NOT_FOUND","FORBIDDEN","UNAUTHENTICATED"].includes(error.message)) return result;
      throw error;
    }
  }
  const resources=new Map<string,ProductRow>();
  const versions=new Map<string,ProductRow>();
  for (const row of rows) {
    if(row.table==="pages"||row.table==="sources")resources.set(`${row.table}:${row.data.id}`,row);
    if(row.table==="versions")versions.set(JSON.stringify([row.data.page_id,Number(row.data.number)]),row);
  }
  // A fixed two-worker batch matches the CRDT worker's global concurrency cap.
  // The wall-clock cutoff keeps incomplete/slow states fail-closed.
  const cutoff=performance.now()+14000;
  type Inspection={room:ProductRow;lineage:Set<string>;expectedHash:string;proof?:Awaited<ReturnType<typeof inspectSharedState>>;error?:unknown};
  const pending:Promise<Inspection>[]=[];
  const flush=async()=>{
    const finished=await Promise.all(pending.splice(0));
    for(const item of finished) {
      if(item.error) {
        if(item.error instanceof Error&&["INVALID_SHARED_UPDATE","RATE_LIMITED"].includes(item.error.message))continue;
        throw item.error;
      }
      if(item.proof?.canonical&&item.proof.noHiddenText&&item.proof.contentHash===item.expectedHash)result.set(item.room,item.lineage);
    }
  };
  const permittedPages=new Map<string,boolean>();
  for (const room of rooms) {
    if(performance.now()>cutoff)break;
    const pageId=id.safeParse(room.data.page_id),roomId=id.safeParse(room.data.id);
    if(!pageId.success||!roomId.success||!Number.isSafeInteger(room.data.revision)||Number(room.data.revision)<1)continue;
    const page=resources.get(`pages:${pageId.data}`);
    if(!page||!readable.has(page))continue;
    if(!permittedPages.has(pageId.data)) {
      try {
        await assertProductWritesNotErased(db,ctx.workspaceId,pageId.data);
        if(!recovery)await authorizeActionDb(db,ctx,"draft.write",{kind:"page",id:pageId.data});
        permittedPages.set(pageId.data,true);
      } catch(error) {
        if(error instanceof Error&&["ERASURE_PRODUCT_WRITES_FENCED","NOT_FOUND","FORBIDDEN"].includes(error.message))permittedPages.set(pageId.data,false);
        else throw error;
      }
    }
    if(!permittedPages.get(pageId.data))continue;
    // Fetch only a digest and typed metadata before every current/pinned
    // source/page ACL is checked. Full state is fetched only afterward.
    const record=(await db.query(`SELECT encode(sha256(convert_to(r.data->>'content','UTF8')),'hex') AS content_hash,
      encode(sha256(convert_to(r.data->>'crdtState','UTF8')),'hex') AS state_hash,
      jsonb_build_object('baseVersion',r.data->'baseVersion','sourceIds',r.data->'sourceIds',
        'dependencyVersions',r.data->'dependencyVersions','contributors',r.data->'contributors',
        'lastSubmission',r.data->'lastSubmission','retentionEvidence',r.data->'retentionEvidence') AS metadata
      FROM workflow_shared_rooms r WHERE r.workspace_id=$1 AND r.ctid=$2::tid
       AND jsonb_typeof(r.data)='object'
       AND jsonb_typeof(r.data->'content')='string' AND jsonb_typeof(r.data->'crdtState')='string'
       AND octet_length(r.data->>'content')<=400000 AND octet_length(r.data->>'crdtState')<=349528
       AND (r.data - ARRAY['crdtState','content','baseVersion','sourceIds','dependencyVersions','contributors','lastSubmission','retentionEvidence'])='{}'::jsonb
       AND EXISTS(SELECT 1 FROM audit a WHERE a.workspace_id=r.workspace_id AND a.principal_id=r.creator_id AND a.operation='shared-draft.create' AND a.resource_id=r.id)`,[ctx.workspaceId,room.locator])).rows[0];
    if(!record||typeof record.content_hash!=="string"||typeof record.state_hash!=="string")continue;
    const parsed=metadata.safeParse(record.metadata);if(!parsed.success)continue;
    const m=parsed.data;
    // A submission is not independent until its actual batch binding is proven.
    if(m.lastSubmission || !Object.hasOwn(m.dependencyVersions,pageId.data)||m.dependencyVersions[pageId.data]!==m.baseVersion)continue;
    const roots:Resource[]=[{kind:"page",id:pageId.data},...Object.keys(m.dependencyVersions).map(id=>({kind:"page" as const,id})),...m.sourceIds.map(id=>({kind:"source" as const,id}))];
    const lineage=canonical.closure(roots);if(!lineage)continue;
    let complete=true;
    for(const resource of lineage) {
      const row=resources.get(`${resource.kind==="page"?"pages":"sources"}:${resource.id}`);
      if(!row||!readable.has(row)||(resource.kind==="source"&&!m.sourceIds.includes(resource.id))||(resource.kind==="page"&&!Object.hasOwn(m.dependencyVersions,resource.id))){complete=false;break;}
    }
    if(!complete)continue;
    for(const [page,version] of Object.entries(m.dependencyVersions)){
      const row=versions.get(JSON.stringify([page,version]));
      if(!row||!readable.has(row)){complete=false;break;}
    }
    if(!complete)continue;
    const e=m.retentionEvidence;
    if(e.contentHash!==record.content_hash||e.stateHash!==record.state_hash||e.bindingHash!==sharedRetentionBinding(ctx.workspaceId,roomId.data,pageId.data,Number(room.data.revision),m,e.contentHash,e.stateHash))continue;
    const key=JSON.stringify([ctx.workspaceId,roomId.data,pageId.data,Number(room.data.revision),e.contentHash,e.stateHash,e.bindingHash]);
    const origin=new Set(lineage.map(r=>`${r.kind}:${r.id}`));
    if(!recovery&&!collect) {
      if(proofs?.has(key))result.set(room,origin);
      continue;
    }
    // Only the short, fully authorized capture or isolated recovery reads raw
    // state. Its digest is checked against the same transaction's record.
    const state=(await db.query("SELECT data->>'crdtState' AS state FROM workflow_shared_rooms WHERE workspace_id=$1 AND ctid=$2::tid",[ctx.workspaceId,room.locator])).rows[0]?.state;
    if(typeof state!=="string"||createHash("sha256").update(state,"utf8").digest("hex")!==record.state_hash)continue;
    if(collect) {collect.push({key,state,contentHash:record.content_hash});continue;}
    // Recovery is a separately quarantined internal transaction; it has no
    // external preflight and retains the previous conservative behavior.
    const bound={room,lineage:origin,expectedHash:record.content_hash};
    pending.push(inspectSharedState(state).then(proof=>({...bound,proof}),error=>({...bound,error})));
    if(pending.length===2)await flush();
  }
  await flush();
  return result;
}

/** Query only content belonging to rooms whose full state and current access
 * were proven. Return a bounded boolean rather than room IDs or private text. */
export async function sharedRoomMentions(db:PoolClient,workspaceId:string,rooms:ProductRow[],tokens:string[]) {
  if(!rooms.length||!tokens.length)return false;
  return !!(await db.query(`SELECT 1 FROM workflow_shared_rooms r WHERE r.workspace_id=$1 AND r.ctid::text=ANY($2::text[])
    AND EXISTS(SELECT 1 FROM unnest($3::text[]) token WHERE position(token in r.data->>'content')>0) LIMIT 1`,
    [workspaceId,rooms.map(r=>r.locator),tokens])).rowCount;
}
