import type {PoolClient} from "pg";
import type {DefaultTreeAdapterTypes} from "parse5";
import {parseFragment} from "parse5";
import {Marked} from "marked";
import {z} from "zod";
import type {Context} from "../../service";
import {authorizeActionDb} from "../../access/index";
import {loadState} from "../../repository";
import {visiblePageIds} from "../../provenance";

const identifier=z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
type Parent={kind:"source"|"page";id:string};
/** Validate every navigable current-space attachment exactly as a reader would.
 * Missing, retired and unreadable links all use NOT_FOUND; an actor cannot
 * distinguish a hidden retirement from an absent/inaccessible attachment. */
export async function sharedAttachmentParents(db:PoolClient,ctx:Context,content:string,trustedOrigin?:string):Promise<Parent[]> {
  const base=trustedOrigin??"https://workspace.invalid";
  const tree=parseFragment(new Marked({renderer:{html:()=>""}}).parse(content,{async:false}));
  const urls:string[]=[];
  const visit=(node:DefaultTreeAdapterTypes.Node)=>{
    if("tagName" in node && (node.tagName==="a"||node.tagName==="img")) {
      const attr=node.attrs.find(a=>a.name===(node.tagName==="a"?"href":"src"));
      if(attr?.value)urls.push(attr.value);
    }
    if("childNodes" in node)for(const child of node.childNodes)visit(child);
  };
  visit(tree);
  // Normalize and deduplicate before any per-resource I/O. The cap also bounds
  // the number of distinct parents whose current authority must be rechecked.
  const references=new Map<string,{kind:"blob"|"slot";id:string;revision:number|null}>();
  for(const href of urls) {
    let url:URL;try{url=new URL(href,base+"/");}catch{continue;}
    if(trustedOrigin&&url.origin!==base)continue;
    const blob=/^\/api\/v1\/storage\/blobs\/([a-zA-Z0-9_-]{1,100})(?:\/preview)?$/.exec(url.pathname);
    const slot=/^\/api\/v1\/storage\/attachments\/([a-zA-Z0-9_-]{1,100})(?:\/versions\/([1-9][0-9]{0,8}))?(?:\/preview)?$/.exec(url.pathname);
    if(!blob&&!slot)continue;
    const ref=blob?{kind:"blob" as const,id:identifier.parse(blob[1]),revision:null}:
      {kind:"slot" as const,id:identifier.parse(slot![1]),revision:slot![2]?Number(slot![2]):null};
    references.set(JSON.stringify([ref.kind,ref.id,ref.revision]),ref);
    if(references.size>100)throw Error("SHARED_ATTACHMENT_LIMIT");
  }
  if(!references.size)return [];
  const found=await db.query(`WITH refs AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(kind text,id text,revision integer)
    ) SELECT refs.kind,refs.id,refs.revision,parent.parent_kind,parent.parent_id
    FROM refs LEFT JOIN LATERAL (
      SELECT b.parent_kind,b.parent_id FROM storage_blobs b WHERE refs.kind='blob' AND b.workspace_id=$1 AND b.id=refs.id AND b.scan_state='clean'
        AND NOT EXISTS(SELECT 1 FROM storage_attachment_versions v JOIN storage_attachment_slots s ON s.workspace_id=v.workspace_id AND s.id=v.slot_id WHERE v.workspace_id=b.workspace_id AND v.blob_id=b.id AND s.withdrawn)
      UNION ALL
      SELECT b.parent_kind,b.parent_id FROM storage_attachment_slots s
        JOIN storage_attachment_versions v ON v.workspace_id=s.workspace_id AND v.slot_id=s.id AND v.revision=COALESCE(refs.revision,s.revision)
        JOIN storage_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id AND b.parent_kind=s.parent_kind AND b.parent_id=s.parent_id
        WHERE refs.kind='slot' AND s.workspace_id=$1 AND s.id=refs.id AND NOT s.withdrawn AND b.scan_state='clean'
    ) parent ON true`,[ctx.workspaceId,JSON.stringify([...references.values()])]);
  if(found.rowCount!==references.size)throw Error("NOT_FOUND");
  const refs=new Map<string,Parent>();
  for(const row of found.rows) {
    const kind=z.enum(["source","page"]).safeParse(row.parent_kind),id=identifier.safeParse(row.parent_id);
    if(!kind.success||!id.success)throw Error("NOT_FOUND");
    refs.set(`${kind.data}:${id.data}`,{kind:kind.data,id:id.data});
  }
  if(refs.size>100)throw Error("SHARED_ATTACHMENT_LIMIT");
  let visible:Set<string>|undefined;
  for(const parent of refs.values()) {
    try {await authorizeActionDb(db,ctx,"knowledge.read",parent);}
    catch(error){if(error instanceof Error&&["NOT_FOUND","FORBIDDEN"].includes(error.message))throw Error("NOT_FOUND");throw error;}
    if(parent.kind==="page") {
      visible??=await visiblePageIds(db,ctx,await loadState(db,ctx.workspaceId));
      if(!visible.has(parent.id))throw Error("NOT_FOUND");
    }
  }
  return [...refs.values()];
}
