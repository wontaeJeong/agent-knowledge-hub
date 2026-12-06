import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  writeFile,
  rm,
  mkdir,
  symlink,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readGitSnapshot } from "./git";
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
export async function repository() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "akh-sync-")));
  dirs.push(root);
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs/a.md"), "first content");
  await writeFile(
    join(root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"] }),
  );
  git("add", ".");
  git("commit", "-m", "initial");
  return {
    root,
    git,
    commit: () => {
      git("add", "-A");
      git("commit", "-m", "change");
      return git("rev-parse", "HEAD");
    },
  };
}
test("reads committed immutable bytes and exact provenance, ignoring dirty worktree", async () => {
  const r = await repository();
  const commit = r.git("rev-parse", "HEAD");
  await writeFile(join(r.root, "docs/a.md"), "dirty");
  const result = await readGitSnapshot({
    root: r.root,
    ref: "refs/heads/main",
    paths: ["docs/"],
    aclPath: "acl.json",
  });
  expect(result.commit).toBe(commit);
  expect(result.files).toEqual([
    {
      path: "docs/a.md",
      content: "first content",
      blob: expect.stringMatching(/^[a-f0-9]{40}$/),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      groups: ["staff"],
    },
  ]);
});
test("rejects rewritten refs, symlinks, unknown manifest entries and incomplete reads", async () => {
  const r = await repository();
  const initial = r.git("rev-parse", "HEAD");
  await writeFile(join(r.root, "docs/a.md"), "second");
  const next = r.commit();
  await expect(
    readGitSnapshot(
      {
        root: r.root,
        ref: "refs/heads/main",
        paths: ["docs/"],
        aclPath: "acl.json",
      },
      next,
    ),
  ).resolves.toMatchObject({ commit: next });
  r.git("update-ref", "refs/heads/main", initial);
  await expect(
    readGitSnapshot(
      {
        root: r.root,
        ref: "refs/heads/main",
        paths: ["docs/"],
        aclPath: "acl.json",
      },
      next,
    ),
  ).rejects.toThrow("SOURCE_SYNC_NON_FORWARD");
  await symlink("/etc/passwd", join(r.root, "docs/link"));
  r.commit();
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_UNSAFE_TREE");
  await expect(
    readGitSnapshot({
      root: r.root + "-missing",
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_READ_FAILED");
});
test("bounds files, tree count and manifest authority", async () => {
  const r = await repository();
  await writeFile(join(r.root, "docs/a.md"), "x".repeat(100001));
  r.commit();
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_LIMIT");
});
test("rejects unknown ACL entries, native submodules and binary objects while allowing ordinary dot directories", async () => {
  const r = await repository();
  await mkdir(join(r.root, ".github"));
  await writeFile(join(r.root, ".github/config"), "ordinary");
  r.commit();
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).resolves.toMatchObject({ files: [{ content: "first content" }] });
  await writeFile(
    join(r.root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"], "docs/missing.md": ["staff"] }),
  );
  r.commit();
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_INVALID_ACL");
  await writeFile(
    join(r.root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"] }),
  );
  await writeFile(join(r.root, "docs/a.md"), Buffer.from([255, 0, 1]));
  r.commit();
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_UNSAFE_TREE");
  r.git(
    "update-index",
    "--add",
    "--cacheinfo",
    "160000," + r.git("rev-parse", "HEAD") + ",docs/vendor",
  );
  r.git("commit", "-m", "native submodule");
  await expect(
    readGitSnapshot({
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    }),
  ).rejects.toThrow("SOURCE_SYNC_UNSAFE_TREE");
});
test("retired blob is skipped before size/content collection while complete tree and ACL evidence for siblings remain validated", async () => {
  const r = await repository();
  await writeFile(join(r.root, "docs/b.md"), "retained");
  await writeFile(join(r.root, "docs/a.md"), "x".repeat(100001));
  await writeFile(
    join(r.root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"], "docs/b.md": ["staff"] }),
  );
  r.commit();
  const { sha256 } = await import("./git");
  const result = await readGitSnapshot(
    {
      root: r.root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
    },
    undefined,
    { retiredPathHashes: [sha256("docs/a.md")] },
  );
  expect(result.files.map((f) => f.path)).toEqual(["docs/b.md"]);
  expect(result.retiredPathHashesSkipped).toEqual([sha256("docs/a.md")]);
});
test("absolute lexical aliases normalize once while relative and symlink roots never become repository authority", async () => {
  const r = await repository();
  const { normalizeGitRoot, inspectGitRepository } = await import("./git");
  for (const alias of [
    r.root + "/.",
    r.root + "/",
    r.root + "/../" + r.root.split("/").at(-1),
  ])
    expect(normalizeGitRoot(alias)).toBe(r.root);
  expect(() => normalizeGitRoot("relative/repository")).toThrow(
    "SOURCE_SYNC_CONFIGURATION",
  );
  const alias = r.root + "-symlink";
  dirs.push(alias);
  await symlink(r.root, alias);
  await expect(inspectGitRepository(alias)).rejects.toThrow(
    "SOURCE_SYNC_READ_FAILED",
  );
});
