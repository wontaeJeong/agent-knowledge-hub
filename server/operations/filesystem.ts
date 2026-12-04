import { durableDirectory } from "./file-identity";
import { retireWithEvidence, type PurgeTicket } from "./purge-proof";
import { lstat, realpath, unlink, open } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve, join } from "node:path";
/** Only pass to purgeApprovedBlobs. Never expose this adapter directly as a request handler. */
export class PhysicalDeletionStore {
  readonly root: string;
  constructor(directory: string, private readonly witnessKey?: string) {
    if (!directory) throw Error("CONTENT_DIRECTORY_REQUIRED");
    this.root = resolve(directory);
  }
  retire(ticket:PurgeTicket, held:boolean) {
    return retireWithEvidence(this.root,this.witnessKey,ticket,held,hash=>this.confirmAbsent(hash));
  }
  protected async confirmAbsent(hash:string) {
    const path=join(this.root,hash);
    for (const phase of ["before","after"]) {
      if (phase==="after") await durableDirectory(this.root);
      try { await lstat(path); throw Error("PURGE_FILE_PRESENT"); }
      catch(e) { if ((e as NodeJS.ErrnoException).code!=="ENOENT") throw e; }
    }
  }
  async remove(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("INVALID_HASH");
    if (
      (await lstat(this.root)).isSymbolicLink() ||
      (await realpath(this.root)) !== this.root
    )
      throw Error("UNSAFE_STORAGE_ROOT");
    const path = join(this.root, hash);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error("UNSAFE_BLOB");
      await unlink(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const dir = await open(
      this.root,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
}
