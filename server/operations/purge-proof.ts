import { constants } from "node:fs";
import {
  createHmac,
  createHash,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { join } from "node:path";
import { open, lstat, rename, mkdir, unlink } from "node:fs/promises";
import { z } from "zod";
import {
  durableDirectory,
  directoryIdentity,
  verifiedCasFile,
  sha256Pattern,
} from "./file-identity";

export interface PurgeTicket {
  hash: string;
  size: number;
  approval: string;
}
export interface PurgeStore {
  remove(hash: string): Promise<void>;
  retire?(
    ticket: PurgeTicket,
    held: boolean,
  ): Promise<"removed" | "confirmed" | "held">;
}
const evidence = z
  .object({
    state: z.enum(["prepared", "unlinked"]),
    ticket: z.string().regex(sha256Pattern),
    nonce: z.uuid(),
    device: z.string(),
    inode: z.string(),
  })
  .strict();
type Evidence = z.infer<typeof evidence>;

async function writeEvidence(
  path: string,
  dir: string,
  key: string,
  data: Evidence,
) {
  const body = JSON.stringify(data),
    signature = createHmac("sha256", key)
      .update("akh:attachment-purge:v1\0")
      .update(body)
      .digest("hex");
  const temp = join(dir, ".writing-" + randomUUID());
  const f = await open(
    temp,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await f.writeFile(JSON.stringify({ body, signature }));
    await f.sync();
  } finally {
    await f.close();
  }
  try {
    await rename(temp, path);
    await durableDirectory(dir);
  } finally {
    await unlink(temp).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}
async function readEvidence(path: string, key: string, ticket: string) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096)
      throw Error("PURGE_WITNESS_INVALID");
    const encoded = await file.readFile("utf8");
    let envelope;
    try {
      envelope = JSON.parse(encoded);
    } catch {
      throw Error("PURGE_WITNESS_INVALID");
    }
    if (!envelope || typeof envelope !== "object")
      throw Error("PURGE_WITNESS_INVALID");
    const { body, signature } = envelope;
    if (
      typeof body !== "string" ||
      typeof signature !== "string" ||
      !sha256Pattern.test(signature) ||
      !timingSafeEqual(
        createHmac("sha256", key)
          .update("akh:attachment-purge:v1\0")
          .update(body)
          .digest(),
        Buffer.from(signature, "hex"),
      )
    )
      throw Error("PURGE_WITNESS_INVALID");
    const data = evidence.parse(JSON.parse(body));
    if (data.ticket !== ticket) throw Error("PURGE_WITNESS_INVALID");
    return data;
  } finally {
    await file.close();
  }
}

/** Called under the global exclusive reference/hold gate. A missing name is
 * never evidence of placement, authorization or a successful host unlink. */
export async function retireWithEvidence(
  root: string,
  key: string | undefined,
  action: PurgeTicket,
  held: boolean,
  syncAbsent: (hash: string) => Promise<void>,
) {
  if (!key || key.length < 32) throw Error("PURGE_WITNESS_KEY_REQUIRED");
  const identity = await directoryIdentity(root);
  const ticket = createHash("sha256")
    .update(
      JSON.stringify([identity, action.hash, action.size, action.approval]),
    )
    .digest("hex");
  const dir = join(root, ".akh-purge-proofs"),
    path = join(dir, ticket);
  await mkdir(dir, { mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  await directoryIdentity(dir);
  if ((await lstat(dir)).mode & 0o077) throw Error("UNSAFE_PURGE_WITNESS_ROOT");
  await durableDirectory(root);
  const record = await readEvidence(path, key, ticket);
  const file = await verifiedCasFile(root, action.hash, action.size);
  if (!file) {
    if (record?.state !== "unlinked")
      throw Error("PURGE_ABSENCE_UNPROVEN_RESTORE_REQUIRED");
    // Finish an interrupted directory sync under the hold without modifying
    // any CAS entry. Missing data without our exact witness fails closed above.
    await durableDirectory(dir);
    await syncAbsent(action.hash);
    return "confirmed" as const;
  }
  if (held) {
    if (record?.state === "unlinked")
      await writeEvidence(path, dir, key, {
        ...file,
        ticket,
        nonce: randomUUID(),
        state: "prepared",
      });
    return "held" as const;
  }
  const intent = {
    ...file,
    ticket,
    nonce: randomUUID(),
    state: "prepared" as const,
  };
  await writeEvidence(path, dir, key, intent);
  const current = await directoryIdentity(root);
  const still = await verifiedCasFile(root, action.hash, action.size);
  if (
    current.device !== identity.device ||
    current.inode !== identity.inode ||
    !still ||
    still.device !== file.device ||
    still.inode !== file.inode
  )
    throw Error("PURGE_FILE_IDENTITY_CHANGED");
  await unlink(join(root, action.hash));
  // If we crash before the signed observation is durable, an absent CAS file
  // remains ambiguous. Operators must recover that exact preimage to proceed.
  await writeEvidence(path, dir, key, { ...intent, state: "unlinked" });
  await syncAbsent(action.hash);
  return "removed" as const;
}
