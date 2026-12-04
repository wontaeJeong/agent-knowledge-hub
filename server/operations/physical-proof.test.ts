import { test, expect } from "bun:test";
import {
  mkdtemp,
  realpath,
  writeFile,
  readFile,
  rm,
  readdir,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PhysicalDeletionStore } from "./filesystem";

test("an observed unlink survives a final directory-sync fault; a late hold only confirms durable absence", async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "akh-purge-restart-"),
  );
  const bytes = Buffer.from("synthetic retained content"),
    key = "independent-test-key".repeat(3);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const ticket = {
    hash,
    size: bytes.length,
    approval: "verified-operation".repeat(3),
  };
  class SyncFault extends PhysicalDeletionStore {
    protected override async confirmAbsent() {
      throw Error("INJECTED_DIRECTORY_SYNC_FAILURE");
    }
  }
  try {
    const name = join(root, hash),
      witnessKey = key;
    await writeFile(name, bytes);
    await expect(
      new SyncFault(root, key).retire(ticket, false),
    ).rejects.toThrow("INJECTED_DIRECTORY_SYNC_FAILURE");
    await expect(readFile(name)).rejects.toMatchObject({ code: "ENOENT" });
    const restarted = new PhysicalDeletionStore(root, witnessKey);
    await expect(
      restarted.retire({ ...ticket, approval: "unrelated approval" }, true),
    ).rejects.toThrow("PURGE_ABSENCE_UNPROVEN");
    await expect(
      new PhysicalDeletionStore(root, "wrong".repeat(12)).retire(ticket, true),
    ).rejects.toThrow("PURGE_WITNESS_INVALID");
    await expect(restarted.retire(ticket, true)).resolves.toBe("confirmed");
    // A reappearing file under hold must remain. Re-observation invalidates the
    // prior absence witness for this file generation.
    await writeFile(name, bytes);
    await expect(restarted.retire(ticket, true)).resolves.toBe("held");
    expect(await readFile(name)).toEqual(bytes);
    await rm(name);
    await expect(restarted.retire(ticket, true)).rejects.toThrow(
      "PURGE_ABSENCE_UNPROVEN",
    );
    // Restore only the authenticated preimage. A held retry still cannot unlink.
    await writeFile(name, bytes);
    await expect(restarted.retire(ticket, true)).resolves.toBe("held");
    await expect(restarted.retire(ticket, false)).resolves.toBe("removed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("a missing, corrupted or linked CAS file cannot produce a removal witness", async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "akh-purge-unknown-"),
  );
  const bytes = Buffer.from("correct sample"),
    hash = createHash("sha256").update(bytes).digest("hex");
  const t = { hash, size: bytes.length, approval: "approved" },
    store = new PhysicalDeletionStore(root, "key".repeat(16));
  const name = join(root, hash);
  try {
    for (const hold of [true, false])
      await expect(store.retire(t, hold)).rejects.toThrow(
        "PURGE_ABSENCE_UNPROVEN",
      );
    await writeFile(name, Buffer.alloc(bytes.length));
    await expect(store.retire(t, false)).rejects.toThrow(
      "BLOB_INTEGRITY_MISMATCH",
    );
    expect(await readdir(join(root, ".akh-purge-proofs"))).toHaveLength(0);
    await rm(name);
    const sibling = join(root, "sibling");
    await writeFile(sibling, bytes);
    await symlink(sibling, name);
    await expect(store.retire(t, false)).rejects.toThrow();
    expect(await readFile(sibling)).toEqual(bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
