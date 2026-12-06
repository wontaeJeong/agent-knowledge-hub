import * as Y from "yjs";
import {ApiError} from "./api";
export interface SharedSnapshot {id:string;pageId:string;baseVersion:number;committedRevision:number;state:string;content:string;presence:{clientId:string;principalId:string}[];checkedAt:string}
export interface SharedView {status:"saved"|"pending"|"saving"|"offline"|"reconnecting"|"error"|"revoked"|"closed";content:string;presence:SharedSnapshot["presence"];revision:number;checkedAt:string;error:string}
export const encodeShared=(bytes:Uint8Array)=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
export const decodeShared=(encoded:string)=>Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
interface Transport {post:(path:string,body:unknown)=>Promise<any>}
export class SharedDraftClient {
  private doc=new Y.Doc();
  private serverVector:Uint8Array;
  private closed=false;
  private online=true;
  private connectionEpoch=0;
  private generation=0;
  private acknowledged=0;
  private inFlight:Promise<void>|null=null;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private polling=false;
  private composing=false;
  private deferred:SharedSnapshot[]=[];
  private readonly clientId: string;
  view:SharedView;
  constructor(readonly api:Transport,readonly roomId:string,initial:SharedSnapshot&{clientId:string},readonly changed:(view:SharedView,error?:unknown)=>void) {
    this.clientId = initial.clientId;
    Y.applyUpdate(this.doc,decodeShared(initial.state));
    this.serverVector=Y.encodeStateVector(this.doc);
    this.view={status:"saved",content:this.text,presence:initial.presence,revision:initial.committedRevision,checkedAt:initial.checkedAt,error:""};
  }
  private get text(){return this.doc.getText("body").toString();}
  private emit(error?:unknown){this.changed({...this.view},error);}
  edit(next:string) {
    if(this.closed || !this.online || ["revoked","offline","reconnecting","error"].includes(this.view.status))throw Error("SHARED_EDITOR_UNAVAILABLE");
    if(next.length>100000)throw Error("SHARED_TEXT_LIMIT");
    const previous=this.text;if(previous===next)return;
    let start=0;while(start<previous.length && start<next.length && previous[start]===next[start])start++;
    let end=0;while(end<previous.length-start && end<next.length-start && previous[previous.length-1-end]===next[next.length-1-end])end++;
    this.doc.transact(()=>{const text=this.doc.getText("body");text.delete(start,previous.length-start-end);text.insert(start,next.slice(start,next.length-end));});
    this.generation++;this.view={...this.view,content:this.text,status:"pending",error:""};this.emit();
  }
  composition(active:boolean) {
    this.composing=active;
    if(!active){for(const snapshot of this.deferred)this.apply(snapshot);this.deferred=[];this.emit();}
  }
  private apply(snapshot:SharedSnapshot) {
    const state=decodeShared(snapshot.state);
    this.serverVector=Y.encodeStateVectorFromUpdate(state);
    Y.applyUpdate(this.doc,state);
    this.view={...this.view,content:this.text,presence:snapshot.presence,revision:snapshot.committedRevision,checkedAt:snapshot.checkedAt};
  }
  setOnline(online:boolean) {
    if(this.closed)return;
    this.online=online;this.connectionEpoch++;this.deferred=[];
    this.view={...this.view,content:"",presence:[],status:online?"reconnecting":"offline"};this.emit();
  }
  start(){if(this.polling||this.closed)return;this.polling=true;this.schedule();}
  private schedule(){if(this.polling&&!this.closed)this.timer=setTimeout(()=>{void this.sync().finally(()=>this.schedule());},1000);}
  sync():Promise<void> {
    if(this.inFlight)return this.inFlight;
    if(this.closed||!this.online)return Promise.resolve();
    const epoch=this.connectionEpoch;
    const sent=this.generation;
    const pending=sent>this.acknowledged;
    this.view={...this.view,status:pending&&["pending","saving","saved"].includes(this.view.status)?"saving":this.view.status};this.emit();
    const body={clientId:this.clientId,...(pending?{update:encodeShared(Y.encodeStateAsUpdate(this.doc,this.serverVector))}:{})};
    this.inFlight=(async()=>{
      try {
        const snapshot:SharedSnapshot=await this.api.post(`/workflows/shared-rooms/${encodeURIComponent(this.roomId)}/sync`,body);
        if(this.closed||!this.online||epoch!==this.connectionEpoch)return;
        this.acknowledged=Math.max(this.acknowledged,sent);
        if(this.composing){this.deferred=[snapshot];}
        else this.apply(snapshot);
        this.view={...this.view,status:this.generation>this.acknowledged?"pending":"saved",error:""};this.emit();
      } catch(error) {
        if(this.closed||!this.online||epoch!==this.connectionEpoch)return;
        const revoked=error instanceof ApiError && (
          [401,403,404].includes(error.status) || error.code === "ERASURE_PRODUCT_WRITES_FENCED"
        );
        this.view={...this.view,content:"",presence:[],status:revoked?"revoked":"error",error:error instanceof Error?error.message:"동기화 실패"};
        if(revoked){this.closed=true;this.doc.destroy();this.deferred=[];clearTimeout(this.timer);}
        this.emit(error);
      } finally {this.inFlight=null;}
    })();
    return this.inFlight;
  }
  dispose() {
    if(this.closed)return;
    this.closed=true;this.polling=false;clearTimeout(this.timer);this.doc.destroy();this.deferred=[];
    this.view={...this.view,content:"",presence:[],status:"closed"};this.emit();
    void this.api.post(`/workflows/shared-rooms/${encodeURIComponent(this.roomId)}/leave`,{clientId:this.clientId}).catch(()=>{});
  }
}
