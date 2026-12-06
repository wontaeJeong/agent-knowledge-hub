// This entry point must run in its own process: cwd is the directory anchor.
// Node exposes no openat/fchdir. Never import this into the connector process.
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  statSync,
  readSync,
} from "node:fs";
import path from "node:path";

function enter(component) {
  // Every lookup is one basename relative to the already anchored cwd.
  const fd = openSync(
    component,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const held = fstatSync(fd, { bigint: true });
    process.chdir(component);
    const entered = statSync(".", { bigint: true });
    // chdir has no NOFOLLOW flag. Reject a replacement before opening anything
    // inside it; keeping fd open prevents inode reuse during this comparison.
    if (held.dev !== entered.dev || held.ino !== entered.ino)
      throw Error("SOURCE_PATH_DENIED");
  } finally {
    closeSync(fd);
  }
}

try {
  if (
    !["darwin", "linux"].includes(process.platform) ||
    !constants.O_DIRECTORY ||
    !constants.O_NOFOLLOW ||
    !constants.O_NONBLOCK
  ) {
    process.exitCode = 4;
  } else {
    const [root, relative] = process.argv.slice(2);
    if (
      !root ||
      !path.isAbsolute(root) ||
      path.normalize(root) !== root ||
      !relative ||
      path.isAbsolute(relative) ||
      relative.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error("SOURCE_PATH_DENIED");
    process.chdir("/");
    for (const component of root.split("/").filter(Boolean)) enter(component);
    const parts = relative.split("/");
    const basename = parts.pop();
    for (const component of parts) enter(component);
    // NONBLOCK avoids hanging on a FIFO substituted before the type check.
    const fd = openSync(
      basename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 400000)
        throw Error("SOURCE_FILE_INVALID");
      // Bound actual reads as well as initial stat: a file may grow, and a
      // regular-file read may be partial. No bytes are emitted until complete.
      const buffer = Buffer.alloc(400001);
      let length = 0;
      while (length < buffer.length) {
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (!n) break;
        length += n;
      }
      let content;
      try {
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(buffer.subarray(0, length));
      } catch {
        throw Error("SOURCE_FILE_INVALID");
      }
      if (
        length > 400000 ||
        !content.trim() ||
        content.length > 100000 ||
        content.includes("\0")
      )
        throw Error("SOURCE_FILE_INVALID");
      process.stdout.write(content);
    } finally {
      closeSync(fd);
    }
  }
} catch (error) {
  // Never leak selected content, local paths, or OS error text over this pipe.
  process.exitCode = error.message === "SOURCE_FILE_INVALID" ? 2 : 3;
}
