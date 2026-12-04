import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export const sha256Pattern = /^[a-f0-9]{64}$/;

export async function directoryIdentity(root: string) {
  if (!root || root !== resolve(root) || (await realpath(root)) !== root)
    throw Error("UNSAFE_STORAGE_ROOT");
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error("UNSAFE_STORAGE_ROOT");
  return { root, device: String(info.dev), inode: String(info.ino) };
}
export async function durableDirectory(root: string) {
  const dir = await open(
    root,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
/** Read only a regular CAS file, reject links and a different inode/name. */
export async function verifiedCasFile(
  root: string,
  hash: string,
  size: number,
) {
  if (
    !sha256Pattern.test(hash) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 5242880
  )
    throw Error("INVALID_BLOB_REFERENCE");
  const path = join(root, hash);
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(size))
      throw Error("BLOB_INTEGRITY_MISMATCH");
    const digest = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false }))
      digest.update(bytes);
    const named = await lstat(path, { bigint: true });
    if (
      digest.digest("hex") !== hash ||
      stat.dev !== named.dev ||
      stat.ino !== named.ino ||
      named.size !== stat.size ||
      named.mtimeNs !== stat.mtimeNs
    )
      throw Error("BLOB_INTEGRITY_MISMATCH");
    return { device: String(stat.dev), inode: String(stat.ino) };
  } finally {
    await handle.close();
  }
}
