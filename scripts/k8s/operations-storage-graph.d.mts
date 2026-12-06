import type { PoolClient } from "pg";
export interface ContentReference {
  workspace_id: string;
  owner_kind: "resource" | "import";
  parent_kind: string;
  owner_id: string;
  sha256: string;
  size: number;
}
export function allContentReferences(
  db: PoolClient,
  workspaceId?: string,
): Promise<ContentReference[]>;
export function backupReferenceRows(
  db: PoolClient,
): Promise<{ sha256: string; size: number }[]>;
export function requireRestoredBlobReferences(
  db: PoolClient,
  available: ReadonlyMap<string, number>,
  deletedHashes: string[],
): Promise<void>;
export function hashHasLiveReference(
  db: PoolClient,
  sha256: string,
): Promise<boolean>;

export function lockRetainedBackup(db:PoolClient):Promise<boolean>;
export function checkRetainedBackup(db:PoolClient,root:string):Promise<void>;
export function releaseBackupLocks(db:PoolClient,mutationLock:number|undefined,retainedLock:boolean):Promise<void>;
