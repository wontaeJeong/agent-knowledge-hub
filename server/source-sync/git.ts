import { spawn } from "node:child_process";
import { lstat, realpath, open, type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve, join, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
export type GitConfig = {
  root: string;
  ref: string;
  paths: string[];
  aclPath: string;
};
export type GitSnapshot = {
  commit: string;
  repositoryIdentity: GitRepositoryIdentity;
  retiredPathHashesSkipped: string[];
  observedFileCount: number;
  files: {
    path: string;
    content: string;
    blob: string;
    sha256: string;
    groups: string[];
  }[];
};
export const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");
export const safePath = (p: string) =>
  p.length <= 300 &&
  /^[a-zA-Z0-9_./-]+$/.test(p) &&
  !p.startsWith("/") &&
  !p
    .split("/")
    .some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git");
export type GitRepositoryIdentity = {
  rootDevice: string;
  rootInode: string;
  gitDevice: string;
  gitInode: string;
};
export function normalizeGitRoot(root: string): string {
  if (!isAbsolute(root) || root.includes("\0"))
    throw Error("SOURCE_SYNC_CONFIGURATION");
  return resolve(root);
}
const descriptorPath = (fd: number) =>
  process.platform === "linux" ? `/proc/self/fd/${fd}` : `/dev/fd/${fd}`;
async function openRepository(
  root: string,
  expected?: GitRepositoryIdentity,
): Promise<{
  directory: FileHandle;
  git: FileHandle;
  identity: GitRepositoryIdentity;
}> {
  let directory: FileHandle | undefined, git: FileHandle | undefined;
  try {
    if (root !== normalizeGitRoot(root) || (await realpath(root)) !== root)
      throw Error("unsafe");
    directory = await open(
      root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    git = await open(
      process.platform === "linux"
        ? join(descriptorPath(directory.fd), ".git")
        : join(root, ".git"),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const [r, g, visibleRoot, visibleGit] = await Promise.all([
      directory.stat({ bigint: true }),
      git.stat({ bigint: true }),
      lstat(root, { bigint: true }),
      lstat(join(root, ".git"), { bigint: true }),
    ]);
    if (
      !visibleRoot.isDirectory() ||
      !visibleGit.isDirectory() ||
      visibleRoot.dev !== r.dev ||
      visibleRoot.ino !== r.ino ||
      visibleGit.dev !== g.dev ||
      visibleGit.ino !== g.ino ||
      (await realpath(root)) !== root
    )
      throw Error("unsafe");
    const identity = {
      rootDevice: String(r.dev),
      rootInode: String(r.ino),
      gitDevice: String(g.dev),
      gitInode: String(g.ino),
    };
    if (expected && JSON.stringify(identity) !== JSON.stringify(expected))
      throw Error("SOURCE_SYNC_CONFIGURATION_CHANGED");
    for (const p of ["objects/info/alternates", "info/grafts", "shallow"]) {
      try {
        await lstat(join(root, ".git", p));
        throw Error("unsafe");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { directory, git, identity };
  } catch (error) {
    await git?.close();
    await directory?.close();
    if (
      error instanceof Error &&
      error.message === "SOURCE_SYNC_CONFIGURATION_CHANGED"
    )
      throw error;
    throw Error("SOURCE_SYNC_READ_FAILED");
  }
}
export async function inspectGitRepository(
  root: string,
  expected?: GitRepositoryIdentity,
) {
  const handles = await openRepository(root, expected);
  try {
    return handles.identity;
  } finally {
    await handles.git.close();
    await handles.directory.close();
  }
}
/** Read-only plumbing on an operator-owned local repository. Never fetch, checkout, run filters or accept caller arguments. */
export async function readGitSnapshot(
  config: GitConfig,
  previous?: string,
  options: {
    retiredPathHashes?: readonly string[];
    expectedRoot?: GitRepositoryIdentity;
  } = {},
): Promise<GitSnapshot> {
  const handles = await openRepository(config.root, options.expectedRoot);
  try {
    const deadline = Date.now() + 10000;
    const run = (...args: string[]) =>
      new Promise<string>((accept, reject) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return reject(Error("SOURCE_SYNC_LIMIT"));
        // Fixed fchdir shim: macOS /dev/fd directories cannot be traversed by pathname.
        // No shell, interpolated program or caller-supplied executable is evaluated.
        const shim =
          'open(my $repo, "<&=3") or die "fd"; chdir($repo) or die "cwd"; for my $p ("objects/info/alternates","info/grafts","shallow") { (-e $p || -l $p) and die "unsafe"; } exec "/usr/bin/git", @ARGV; die "exec";';
        const child = spawn(
          "/usr/bin/perl",
          [
            "-e",
            shim,
            "--",
            "--no-replace-objects",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "--git-dir=.",
            ...args,
          ],
          {
            cwd: "/",
            stdio: ["ignore", "pipe", "pipe", handles.git.fd],
            env: {
              PATH: "/usr/bin:/bin",
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_TERMINAL_PROMPT: "0",
              GIT_NO_LAZY_FETCH: "1",
              GIT_OPTIONAL_LOCKS: "0",
              LC_ALL: "C",
            },
          },
        );
        let bytes = 0,
          failed = false;
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => {
          failed = true;
          child.kill("SIGKILL");
        }, remaining);
        child.stdout!.on("data", (part: Buffer) => {
          bytes += part.length;
          if (bytes > 2 * 1024 * 1024) {
            failed = true;
            child.kill("SIGKILL");
          } else chunks.push(part);
        });
        child.stderr!.on("data", (part: Buffer) => {
          bytes += part.length;
          if (bytes > 2 * 1024 * 1024) {
            failed = true;
            child.kill("SIGKILL");
          }
        });
        child.on("error", () => {
          clearTimeout(timer);
          reject(Error("SOURCE_SYNC_READ_FAILED"));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (failed || code !== 0) reject(Error("SOURCE_SYNC_READ_FAILED"));
          else accept(Buffer.concat(chunks).toString("utf8"));
        });
      });
    if (
      !/^refs\/heads\/[a-zA-Z0-9_/-]+$/.test(config.ref) ||
      config.paths.length === 0 ||
      config.paths.length > 20 ||
      !config.paths.every((p) => p.endsWith("/") && safePath(p.slice(0, -1))) ||
      !safePath(config.aclPath)
    )
      throw Error("SOURCE_SYNC_CONFIGURATION");
    const commit = (
      await run("rev-parse", "--verify", config.ref + "^{commit}")
    ).trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("SOURCE_SYNC_READ_FAILED");
    if (previous && previous !== commit) {
      if (!/^[a-f0-9]{40}$/.test(previous))
        throw Error("SOURCE_SYNC_NON_FORWARD");
      try {
        await run("merge-base", "--is-ancestor", previous, commit);
      } catch {
        throw Error("SOURCE_SYNC_NON_FORWARD");
      }
    }
    const tree = (await run("ls-tree", "-r", "-t", "-z", "--full-tree", commit))
      .split("\0")
      .filter(Boolean);
    if (tree.length > 1000) throw Error("SOURCE_SYNC_LIMIT");
    const entries = new Map<
      string,
      { mode: string; type: string; blob: string }
    >();
    for (const line of tree) {
      const m = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t(.+)$/.exec(line);
      if (
        !m ||
        !safePath(m[4]) ||
        !["100644", "100755", "040000"].includes(m[1])
      )
        throw Error("SOURCE_SYNC_UNSAFE_TREE");
      entries.set(m[4], { mode: m[1], type: m[2], blob: m[3] });
    }
    let bytes = 0;
    const content = async (path: string) => {
      const e = entries.get(path);
      if (!e || e.type !== "blob") throw Error("SOURCE_SYNC_UNSAFE_TREE");
      const size = Number((await run("cat-file", "-s", e.blob)).trim());
      if (
        !Number.isSafeInteger(size) ||
        size > 100000 ||
        bytes + size > 1000000
      )
        throw Error("SOURCE_SYNC_LIMIT");
      bytes += size;
      const text = await run("cat-file", "blob", e.blob);
      if (
        Buffer.byteLength(text) !== size ||
        text.includes("\0") ||
        text.includes("\ufffd")
      )
        throw Error("SOURCE_SYNC_UNSAFE_TREE");
      return { text, blob: e.blob };
    };
    let manifest: Record<string, string[]>;
    try {
      manifest = z
        .record(
          z.string().max(300),
          z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)).max(50),
        )
        .parse(JSON.parse((await content(config.aclPath)).text));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SOURCE_SYNC_"))
        throw error;
      throw Error("SOURCE_SYNC_INVALID_ACL");
    }
    const selected = [...entries].filter(
      ([p, e]) =>
        p !== config.aclPath &&
        e.type === "blob" &&
        config.paths.some((prefix) => p.startsWith(prefix)),
    );
    if (selected.length > 100) throw Error("SOURCE_SYNC_LIMIT");
    if (
      Object.keys(manifest).length !== selected.length ||
      Object.keys(manifest).some((p) => !selected.some(([q]) => q === p))
    )
      throw Error("SOURCE_SYNC_INVALID_ACL");
    const files: GitSnapshot["files"] = [];
    const retired = new Set(options.retiredPathHashes ?? []),
      retiredPathHashesSkipped: string[] = [];
    for (const [path] of selected) {
      if (!manifest[path]) throw Error("SOURCE_SYNC_INVALID_ACL");
      if (retired.has(sha256(path))) {
        retiredPathHashesSkipped.push(sha256(path));
        continue;
      }
      const { text, blob } = await content(path);
      if (!text.trim()) throw Error("SOURCE_SYNC_UNSAFE_TREE");
      files.push({
        path,
        content: text,
        blob,
        sha256: sha256(text),
        groups: [...new Set(manifest[path])].sort(),
      });
    }
    await inspectGitRepository(config.root, handles.identity);
    return {
      commit,
      files,
      repositoryIdentity: handles.identity,
      retiredPathHashesSkipped: retiredPathHashesSkipped.sort(),
      observedFileCount: selected.length,
    };
  } finally {
    await handles.git.close();
    await handles.directory.close();
  }
}
