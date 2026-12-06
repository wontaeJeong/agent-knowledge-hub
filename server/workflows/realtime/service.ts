import {createHash, randomUUID} from "node:crypto";
import type {PoolClient} from "pg";
import {z} from "zod";
import * as Y from "yjs";
import type {Context} from "../../service";
import type {WorkflowService} from "../service";
import {transaction} from "../../database";
import {authorizeActionDb} from "../../access/index";
import {loadState,readers,audit} from "../../repository";
import {captureEnvelope} from "../../provenance";
import {assertProductWritesNotErased} from "../../operations/product-erasure";
import {current} from "../../../src/domain/wiki";
import {dependencyVersions,mergeDependencyVersions} from "../references";
import {inspectSharedState,mergeSharedState} from "./crdt";
import {sharedRetentionEvidence, hasSharedRetentionEvidence, type SharedRetentionEvidence} from "./retention-evidence";
import {sharedAttachmentParents} from "./attachment-references";
const id=z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const create=z.object({pageId:id,baseVersion:z.number().int().positive()}).strict();
const sync=z.object({clientId:z.string().uuid(),update:z.string().min(1).max(174764).optional(),dependencyVersions:dependencyVersions.optional(),sourceIds:z.array(id).max(100).optional()}).strict();
interface RoomSubmission {
  revision: number;
  submitter: string;
  reasonHash: string;
  id: string;
  hash: string;
}
interface RoomData {crdtState:string;content:string;baseVersion:number;sourceIds:string[];dependencyVersions:Record<string,number>;contributors:string[];lastSubmission?:RoomSubmission;retentionEvidence?:SharedRetentionEvidence}
interface Room {id:string;page_id:string;creator_id:string;revision:number;data:RoomData}
export class RealtimeDraftService {
  constructor(readonly workflows:WorkflowService){}
  private async human(db:PoolClient,ctx:Context,requireSession=true) {
    if(ctx.credentialId||ctx.agent||(requireSession&&!ctx.authorization?.sessionId))throw Error("FORBIDDEN");
    await ctx.authorization?.assertSession(db);
    const a=await authorizeActionDb(db,ctx,"draft.write");
    if(a.space.namespaceKind!=="team" || !(await db.query("SELECT 1 FROM access_principals WHERE id=$1 AND kind='human' AND active",[ctx.principalId])).rowCount)throw Error("FORBIDDEN");
  }
  private async run<T>(ctx:Context,fn:(db:PoolClient)=>Promise<T>,verify?:(db:PoolClient,result:T)=>Promise<T>) {
    await ctx.authorization?.revalidate();
    let result=await transaction(this.workflows.pool,ctx.workspaceId,async db=>{await this.human(db,ctx);return fn(db);});
    await ctx.authorization?.revalidate();
    // Acknowledgement is emitted only after commit and a fresh input ACL check.
    if(verify)result=await transaction(this.workflows.pool,ctx.workspaceId,async db=>{await this.human(db,ctx);return verify(db,result);});
    return result;
  }
  private async lineage(db:PoolClient,ctx:Context,pageId:string,data:RoomData,content=data.content,extraText:string[]=[],writable=false) {
    const p=await this.workflows.page(db,ctx,pageId);
    await this.workflows.authorize(db,ctx,"draft.write",{kind:"page",id:pageId});
    if(writable) {
      await assertProductWritesNotErased(db,ctx.workspaceId,pageId);
      const flags=(await db.query("SELECT state,data FROM workflow_document_state WHERE workspace_id=$1 AND page_id=$2",[ctx.workspaceId,pageId])).rows[0];
      if(flags && flags.state!=="active")throw Error("DOCUMENT_PROTECTED");
      if(current(p).number!==data.baseVersion)throw Error("STALE_VERSION");
    }
    let pins=await this.workflows.referenceDependencies(db,ctx,[content,...extraText].join("\n"),data.dependencyVersions);
    let envelope=await captureEnvelope(db,ctx,await loadState(db,ctx.workspaceId),[pageId,...Object.keys(pins)],data.sourceIds);
    // Record ancestors as typed dependencies as well as rechecking their current ACL.
    const pending=[...envelope.pageIds];
    const seen=new Set<string>();
    while(pending.length) {
      const target=pending.pop()!;if(seen.has(target))continue;seen.add(target);
      if(seen.size>100)throw Error("SHARED_ROOM_LIMIT");
      const parent=(await db.query("SELECT parent_id FROM workflow_document_state WHERE workspace_id=$1 AND page_id=$2",[ctx.workspaceId,target])).rows[0]?.parent_id;
      if(parent){const ancestor=await this.workflows.page(db,ctx,parent);pins=mergeDependencyVersions(pins,{[parent]:Object.hasOwn(pins,parent)?pins[parent]:current(ancestor).number});pending.push(parent);}
    }
    envelope=await captureEnvelope(db,ctx,await loadState(db,ctx.workspaceId),[pageId,...Object.keys(pins)],envelope.sourceIds);
    if(envelope.sourceIds.length>100)throw Error("SHARED_ROOM_LIMIT");
    for(const target of envelope.pageIds) {
      const page=await this.workflows.page(db,ctx,target);
      if(!Object.hasOwn(pins,target))pins=mergeDependencyVersions(pins,{[target]:current(page).number});
      await this.workflows.requireVersion(db,ctx,page,pins[target]);
      if(writable && current(page).number!==pins[target])throw Error("STALE_VERSION");
    }
    if(writable) {
      const target=await readers(db,ctx.workspaceId,"page",pageId);
      if(Object.values(envelope.acl).some(acl=>target.some(who=>!acl.includes(who))))throw Error("SOURCE_SCOPE_CONFLICT");
    }
    return {sourceIds:envelope.sourceIds,dependencyVersions:pins};
  }
  private async room(db:PoolClient,ctx:Context,roomId:string) {
    id.parse(roomId);
    const r=(await db.query("SELECT * FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,roomId])).rows[0] as Room|undefined;
    if(!r)throw Error("NOT_FOUND");
    await assertProductWritesNotErased(db,ctx.workspaceId,r.page_id);
    try {
      await this.lineage(db,ctx,r.page_id,r.data);
    } catch (error) {
      if (error instanceof Error && error.message === "STALE_VERSION") throw Error("NOT_FOUND");
      throw error;
    }
    return r;
  }
  async create(ctx:Context,input:unknown) {
    const d=create.parse(input);
    return this.run(ctx,async db=>{
      if(Number((await db.query("SELECT count(*) AS n FROM workflow_shared_rooms WHERE workspace_id=$1",[ctx.workspaceId])).rows[0].n)>=128)throw Error("SHARED_ROOM_LIMIT");
      const p=await this.workflows.page(db,ctx,d.pageId);
      if(current(p).content.length>100000)throw Error("INVALID_SHARED_UPDATE");
      const doc=new Y.Doc();doc.getText("body").insert(0,current(p).content);
      const encoded=Y.encodeStateAsUpdate(doc);doc.destroy();
      if(encoded.byteLength>262144)throw Error("INVALID_SHARED_UPDATE");
      const data:RoomData={crdtState:Buffer.from(encoded).toString("base64"),content:current(p).content,baseVersion:d.baseVersion,sourceIds:[],dependencyVersions:{},contributors:[]};
      for(const ref of await sharedAttachmentParents(db,ctx,data.content,this.workflows.origin)) {
        if(ref.kind==="source")data.sourceIds.push(ref.id);
        else {const target=await this.workflows.page(db,ctx,ref.id);data.dependencyVersions=mergeDependencyVersions(data.dependencyVersions,{[ref.id]:current(target).number});}
      }
      Object.assign(data,await this.lineage(db,ctx,d.pageId,data,data.content,[],true));
      const roomId=randomUUID();
      data.retentionEvidence=sharedRetentionEvidence(ctx.workspaceId,roomId,d.pageId,1,data);
      await db.query("SET LOCAL akh.shared_room_fence = '1'");
      await db.query("INSERT INTO workflow_shared_rooms(workspace_id,id,page_id,creator_id,data) VALUES($1,$2,$3,$4,$5)",[ctx.workspaceId,roomId,d.pageId,ctx.principalId,data]);
      await audit(db,ctx,"shared-draft.create",roomId);
      return {id:roomId,pageId:d.pageId,committedRevision:1};
    },async(db,result)=>{await this.room(db,ctx,result.id);return result;});
  }
  async list(ctx:Context,pageId:string) {
    id.parse(pageId);
    return this.run(ctx,async db=>{
      await this.workflows.page(db,ctx,pageId);
      const rows=(await db.query("SELECT id FROM workflow_shared_rooms WHERE workspace_id=$1 AND page_id=$2 ORDER BY updated_at DESC LIMIT 129",[ctx.workspaceId,pageId])).rows;
      if(rows.length>128)throw Error("SHARED_ROOM_LIMIT");
      const items=[];
      for(const row of rows){try{const r=await this.room(db,ctx,row.id);items.push({id:r.id,committedRevision:r.revision,baseVersion:r.data.baseVersion});}catch(e){if(!["NOT_FOUND","FORBIDDEN","STALE_VERSION"].includes((e as Error).message))throw e;}}
      return {items};
    },async(db,result)=>{for(const item of result.items)await this.room(db,ctx,item.id);return result;});
  }
  private async presence(db:PoolClient,ctx:Context,r:Room) {
    const rows=(await db.query("SELECT p.id,p.principal_id,p.session_id FROM workflow_shared_presence p JOIN runtime_sessions s ON s.id=p.session_id AND s.principal_id=p.principal_id WHERE p.workspace_id=$1 AND p.room_id=$2 AND p.expires_at>clock_timestamp() AND s.expires_at>clock_timestamp() ORDER BY p.id",[ctx.workspaceId,r.id])).rows;
    const result=[];
    for(const p of rows) {
      const peer={workspaceId:ctx.workspaceId,principalId:p.principal_id};
      try{await this.human(db,peer,false);await this.lineage(db,peer,r.page_id,r.data);result.push({clientId:p.id,principalId:p.principal_id});}
      catch(e){if(!["NOT_FOUND","FORBIDDEN","STALE_VERSION","UNAUTHENTICATED"].includes((e as Error).message))throw e;}
    }
    return result;
  }
  private async snapshot(db:PoolClient,ctx:Context,r:Room) {
    return {id:r.id,pageId:r.page_id,baseVersion:r.data.baseVersion,committedRevision:r.revision,state:r.data.crdtState,content:r.data.content,presence:await this.presence(db,ctx,r),checkedAt:new Date().toISOString()};
  }
  private async requireLeaseCapacity(db: PoolClient, ctx: Context, roomId: string) {
    const active = await db.query(
      "SELECT count(*)::int AS n FROM workflow_shared_presence WHERE workspace_id=$1 AND room_id=$2 AND expires_at>clock_timestamp()",
      [ctx.workspaceId, roomId],
    );
    if (active.rows[0].n >= 16) throw Error("SHARED_ROOM_LIMIT");
  }
  async join(ctx:Context,roomId:string,input:unknown) {
    z.object({}).strict().parse(input);
    return this.run(ctx,async db=>{
      const r=await this.room(db,ctx,roomId);
      await this.requireLeaseCapacity(db, ctx, roomId);
      // Preserve a disconnected session's bounded recovery handle. Retired/expired
      // sessions cannot reconnect and carry no text; remove their transport leases.
      await db.query("DELETE FROM workflow_shared_presence p WHERE workspace_id=$1 AND room_id=$2 AND NOT EXISTS(SELECT 1 FROM runtime_sessions s WHERE s.id=p.session_id AND s.principal_id=p.principal_id AND s.expires_at>clock_timestamp())",[ctx.workspaceId,roomId]);
      if(Number((await db.query("SELECT count(*) AS n FROM workflow_shared_presence WHERE workspace_id=$1 AND room_id=$2",[ctx.workspaceId,roomId])).rows[0].n)>=64)throw Error("SHARED_ROOM_LIMIT");
      const clientId=randomUUID();
      await db.query("INSERT INTO workflow_shared_presence(workspace_id,room_id,id,principal_id,session_id,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '5 seconds')",[ctx.workspaceId,roomId,clientId,ctx.principalId,ctx.authorization!.sessionId]);
      return {...await this.snapshot(db,ctx,r),clientId};
    },async(db,result)=>({...await this.snapshot(db,ctx,await this.room(db,ctx,result.id)),clientId:result.clientId}));
  }
  async sync(ctx:Context,roomId:string,input:unknown) {
    const d=sync.parse(input);
    return this.run(ctx,async db=>{
      const r=await this.room(db,ctx,roomId);
      const lease=(await db.query("SELECT *, expires_at > clock_timestamp() AS live FROM workflow_shared_presence WHERE workspace_id=$1 AND room_id=$2 AND id=$3 AND principal_id=$4 AND session_id=$5",[ctx.workspaceId,roomId,d.clientId,ctx.principalId,ctx.authorization!.sessionId])).rows[0];
      if(!lease)throw Error("NOT_FOUND");
      if (!lease.live) await this.requireLeaseCapacity(db, ctx, roomId);
      const second=Math.floor(Date.now()/1000);
      if(Number(lease.rate_second)===second && lease.rate_count>=10)throw Error("RATE_LIMITED");
      await db.query("UPDATE workflow_shared_presence SET expires_at=clock_timestamp()+interval '5 seconds',rate_second=$4,rate_count=CASE WHEN rate_second=$4 THEN rate_count+1 ELSE 1 END WHERE workspace_id=$1 AND room_id=$2 AND id=$3",[ctx.workspaceId,roomId,d.clientId,second]);
      if(d.update || d.dependencyVersions || d.sourceIds) {
        let wasProven=hasSharedRetentionEvidence(ctx.workspaceId,roomId,r.page_id,r.revision,r.data);
        if(wasProven) {
          try {
            const prior=await inspectSharedState(r.data.crdtState);
            wasProven=prior.canonical && prior.noHiddenText && prior.contentHash===createHash("sha256").update(r.data.content,"utf8").digest("hex");
          } catch(error) {
            if(error instanceof Error && error.message==="INVALID_SHARED_UPDATE")wasProven=false;
            else throw error;
          }
        }
        const merged=await mergeSharedState(r.data.crdtState,d.update);
        if (!merged.noHiddenText) throw Error("INVALID_SHARED_UPDATE");
        const data={...r.data,crdtState:merged.state,content:merged.content,sourceIds:[...new Set([...r.data.sourceIds,...d.sourceIds??[]])],dependencyVersions:mergeDependencyVersions(r.data.dependencyVersions,d.dependencyVersions??{})};
        for(const ref of await sharedAttachmentParents(db,ctx,data.content,this.workflows.origin)) {
          if(ref.kind==="source")data.sourceIds=[...new Set([...data.sourceIds,ref.id])];
          else {const target=await this.workflows.page(db,ctx,ref.id);data.dependencyVersions=mergeDependencyVersions(data.dependencyVersions,{[ref.id]:current(target).number});}
        }
        Object.assign(data,await this.lineage(db,ctx,r.page_id,data,data.content,merged.inserted,true));
        // Attribute only actual canonical text changes to authenticated actors, never presence/DTOs.
        if(data.content!==r.data.content)data.contributors=[...new Set([...data.contributors,ctx.principalId])].sort();
        if(JSON.stringify(data)!==JSON.stringify(r.data)) {
          r.revision++;
          if(wasProven)data.retentionEvidence=sharedRetentionEvidence(ctx.workspaceId,roomId,r.page_id,r.revision,data);
          else delete data.retentionEvidence; // Never silently upgrade unproven legacy state.
          r.data=data;
          await db.query("SET LOCAL akh.shared_room_fence = '1'");
          await db.query("UPDATE workflow_shared_rooms SET data=$3,revision=$4,updated_at=clock_timestamp() WHERE workspace_id=$1 AND id=$2",[ctx.workspaceId,roomId,data,r.revision]);
        }
      }
      return this.snapshot(db,ctx,r);
    },async(db,result)=>this.snapshot(db,ctx,await this.room(db,ctx,result.id)));
  }
  async leave(ctx:Context,roomId:string,input:unknown) {
    const d=z.object({clientId:z.string().uuid()}).strict().parse(input);
    return this.run(ctx,async db=>{
      await db.query("DELETE FROM workflow_shared_presence WHERE workspace_id=$1 AND room_id=$2 AND id=$3 AND principal_id=$4 AND session_id=$5",[ctx.workspaceId,roomId,d.clientId,ctx.principalId,ctx.authorization!.sessionId]);
      return {left:true};
    });
  }
  async submit(ctx:Context,roomId:string,input:unknown) {
    const d=z.object({expectedRevision:z.number().int().positive(),reason:z.string().trim().min(1).max(2000)}).strict().parse(input);
    const r=await this.run(ctx,async db=>{const r=await this.room(db,ctx,roomId);if(r.revision!==d.expectedRevision)throw Error("STALE_VERSION");await this.lineage(db,ctx,r.page_id,r.data,r.data.content,[],true);return r;},async(db,result)=>{await this.room(db,ctx,result.id);return result;});
    const reasonHash = createHash("sha256").update(d.reason).digest("hex");
    return this.workflows.proposeEdit(
      ctx, r.page_id, {baseVersion:r.data.baseVersion,content:r.data.content,reason:d.reason},
      r.data.sourceIds, r.data.dependencyVersions, undefined,
      {
        contributorIds: r.data.contributors,
        findReceipt: async (db) => {
          await this.human(db, ctx);
          const current = await this.room(db, ctx, roomId);
          if (current.revision !== r.revision) throw Error("STALE_VERSION");
          await this.lineage(db, ctx, current.page_id, current.data, current.data.content, [], true);
          const previous = current.data.lastSubmission;
          if (previous?.revision !== current.revision) return;
          if (previous.submitter !== ctx.principalId || previous.reasonHash !== reasonHash)
            throw Error("STALE_VERSION");
          return { id: previous.id, hash: previous.hash };
        },
        rememberReceipt: async (db, receipt) => {
          const submission: RoomSubmission = {
            ...receipt, revision: r.revision, submitter:ctx.principalId, reasonHash,
          };
          await db.query(
            "UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{lastSubmission}',$3::jsonb) WHERE workspace_id=$1 AND id=$2",
            [ctx.workspaceId, roomId, JSON.stringify(submission)],
          );
        },
      },
    );
  }
}
