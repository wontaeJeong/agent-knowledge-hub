import {createHash} from "node:crypto";
import {fingerprint} from "../../provenance";

/** A server-produced state binding, not an independent signature or a claim
 * about semantic copies whose provenance was never supplied. */
export interface SharedRetentionEvidence {
  version:1;
  contentHash:string;
  stateHash:string;
  bindingHash:string;
}
export interface SharedEvidenceInput {
  crdtState:string;
  content:string;
  baseVersion:number;
  sourceIds:string[];
  dependencyVersions:Record<string,number>;
  contributors:string[];
}
const sha=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");
export function sharedRetentionBinding(workspaceId:string,roomId:string,pageId:string,revision:number,data:Pick<SharedEvidenceInput,"baseVersion"|"sourceIds"|"dependencyVersions"|"contributors">,contentHash:string,stateHash:string) {
  return fingerprint({workspaceId,roomId,pageId,revision,baseVersion:data.baseVersion,sourceIds:data.sourceIds,dependencyVersions:data.dependencyVersions,contributors:data.contributors,contentHash,stateHash});
}
export function sharedRetentionEvidence(workspaceId:string,roomId:string,pageId:string,revision:number,data:SharedEvidenceInput):SharedRetentionEvidence {
  const contentHash=sha(data.content),stateHash=sha(data.crdtState);
  return {version:1,contentHash,stateHash,bindingHash:sharedRetentionBinding(workspaceId,roomId,pageId,revision,data,contentHash,stateHash)};
}

export function hasSharedRetentionEvidence(workspaceId:string,roomId:string,pageId:string,revision:number,data:SharedEvidenceInput & {retentionEvidence?:SharedRetentionEvidence}) {
  const actual=data.retentionEvidence;
  if(!actual || typeof actual!=="object" || Array.isArray(actual) ||
    Object.keys(actual).sort().join(",")!=="bindingHash,contentHash,stateHash,version")return false;
  const expected=sharedRetentionEvidence(workspaceId,roomId,pageId,revision,data);
  return actual.version===1 && actual.contentHash===expected.contentHash && actual.stateHash===expected.stateHash && actual.bindingHash===expected.bindingHash;
}
