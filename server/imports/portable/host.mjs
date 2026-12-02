import { buildGuest } from "./bundle.mjs";
import { createParserContext, MAX_PARSER_BYTES } from "./runtime.mjs";
import { exactArrayBuffer } from "./bytes.mjs";
import { hash, MAX_FILE, MAX_RECORDS, parserErrorCode } from "../parser.ts";

const parserErrors = new Set([
  "PARSER_LIMIT",
  "INPUT_CHANGED",
  "ARCHIVE_LIMIT",
  "INVALID_ARCHIVE",
  "UNSAFE_ARCHIVE",
  "ENCODING_REQUIRED",
  "RECORD_LIMIT",
  "INVALID_JSON",
  "UNSUPPORTED_FORMAT",
  "INVALID_CSV",
  "CSV_MAPPING_REQUIRED",
  "NO_RECORDS",
]);
function safeError(message) {
  if (parserErrors.has(message)) return Error(message);
  if (
    /out of memory|abort\(OOM|interrupted|allocation failed|cannot enlarge memory/i.test(
      message,
    )
  )
    return Error("PARSER_LIMIT");
  return Error("PARSER_FAILED");
}
function readString(ctx, value, maximum) {
  if (ctx.typeof(value) !== "string") throw Error("PARSER_FAILED");
  using length = ctx.getProp(value, "length");
  if (ctx.getNumber(length) > maximum) throw Error("PARSER_LIMIT");
  return ctx.getString(value);
}
function unwrap(ctx, result) {
  if (result.error) {
    using error = result.error;
    using message = ctx.getProp(error, "message");
    throw safeError(readString(ctx, message, 200));
  }
  return result.value;
}

function installBridges(ctx) {
  const result = { records: [], warnings: [] };
  let chunks = [],
    outputBytes = 0,
    hostError;
  function bind(name, callback) {
    using handle = ctx.newFunction(name, (...args) => {
      try {
        return callback(...args);
      } catch (error) {
        hostError ??= safeError(error.message);
        throw hostError;
      }
    });
    ctx.setProp(ctx.global, name, handle);
  }
  // Each host call receives at most one bounded file or entry's bytes. There
  // is no native archive, CSV or JSON parser available to the guest.
  function readBytes(buffer) {
    using size = ctx.getProp(buffer, "byteLength");
    const length = ctx.getNumber(size);
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FILE)
      throw Error("PARSER_LIMIT");
    return ctx.getArrayBuffer(buffer);
  }
  bind("hashBytes", (buffer) => {
    using bytes = readBytes(buffer);
    return ctx.newString(hash(bytes.value));
  });
  bind("decodeText", (label, buffer) => {
    const encoding = readString(ctx, label, 8);
    if (!["utf-8", "utf-16le", "euc-kr"].includes(encoding))
      throw Error("ENCODING_REQUIRED");
    using bytes = readBytes(buffer);
    let decoded;
    try {
      decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes.value);
    } catch (error) {
      throw Error(parserErrorCode(error, "ENCODING_REQUIRED"));
    }
    // QuickJS's C string transfer stops at NUL. Preserve the shared parser's
    // rejection before the string crosses that boundary.
    if (decoded.includes("\0")) throw Error("ENCODING_REQUIRED");
    return ctx.newString(decoded);
  });
  // parser.ts validates 100 input code units and may append the six-character
  // Asia/Seoul offset before calling Date.parse.
  bind("parseTimestamp", (value) =>
    ctx.newNumber(Date.parse(readString(ctx, value, 106))),
  );
  const formatters = new Map();
  bind("formatDate", (zone, timestamp) => {
    const name = readString(ctx, zone, 12);
    if (name !== "UTC" && name !== "Asia/Seoul") throw Error("PARSER_FAILED");
    if (!formatters.has(name))
      formatters.set(
        name,
        new Intl.DateTimeFormat("en-CA", {
          timeZone: name,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }),
      );
    return ctx.newString(formatters.get(name).format(ctx.getNumber(timestamp)));
  });
  bind("appendResult", (part) => {
    const text = readString(ctx, part, 65536);
    outputBytes += Buffer.byteLength(text);
    if (outputBytes > MAX_PARSER_BYTES) throw Error("PARSER_LIMIT");
    chunks.push(text);
  });
  bind("finishResult", (type) => {
    const name = readString(ctx, type, 8);
    const value = JSON.parse(chunks.join(""));
    chunks = [];
    if (name === "record" && result.records.length < MAX_RECORDS)
      result.records.push(value);
    else if (name === "warning" && result.warnings.length < 500)
      result.warnings.push(value);
    else if (name === "summary" && !result.counts)
      Object.assign(result, { formats: value.formats, counts: value.counts });
    else throw Error("PARSER_FAILED");
  });
  return {
    result,
    get error() {
      return hostError;
    },
  };
}

export async function parsePortable(files, selection) {
  if (
    files.length > 32 ||
    files.reduce((bytes, file) => bytes + file.bytes.byteLength, 0) >
      100 * 1024 * 1024
  )
    throw Error("PARSER_LIMIT");
  if (files.some((file) => file.bytes.byteLength > MAX_FILE))
    throw Error("INPUT_CHANGED");
  const metadata = JSON.stringify({
    files: files.map(({ id, name, sha256 }) => ({ id, name, sha256 })),
    selection,
  });
  // 20,000 excluded IDs of up to 100 ASCII characters plus the manifest.
  if (Buffer.byteLength(metadata) > 3 * 1024 * 1024)
    throw Error("PARSER_LIMIT");
  const code = await buildGuest();
  try {
    using ctx = await createParserContext();
    const bridges = installBridges(ctx);
    using initialized = unwrap(
      ctx,
      ctx.evalCode(code, "isolated-import-parser.js"),
    );
    using args = ctx.newArray();
    for (const [index, { bytes }] of files.entries()) {
      // IPC can deliver a view into a larger pooled backing store.
      using input = ctx.newArrayBuffer(exactArrayBuffer(bytes));
      ctx.setProp(args, index, input);
    }
    using data = ctx.newString(metadata);
    using parse = ctx.getProp(ctx.global, "parseFiles");
    using promise = unwrap(
      ctx,
      ctx.callFunction(parse, ctx.undefined, data, args),
    );
    while (true) {
      if (bridges.error) throw bridges.error;
      const state = ctx.getPromiseState(promise);
      if (state.type !== "pending") {
        using resolved = unwrap(ctx, state);
        if (!bridges.result.counts) throw Error("PARSER_FAILED");
        return bridges.result;
      }
      const jobs = unwrap(ctx, ctx.runtime.executePendingJobs(64));
      if (!jobs) throw Error("PARSER_FAILED");
    }
  } catch (error) {
    throw safeError(error.message);
  }
}
