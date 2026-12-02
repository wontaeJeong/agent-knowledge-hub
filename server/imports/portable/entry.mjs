import { exactArrayBuffer } from "./bytes.mjs";
// Bundled for the QuickJS guest. No Bun or native Node APIs run in this file.
// The browser stream shim checks these globals at module initialization.
// yauzl's in-memory streams never request an AbortController.
globalThis.navigator = { language: "en", userAgent: "" };
globalThis.AbortController = class {
  constructor() {
    throw Error("PARSER_FAILED");
  }
};
globalThis.AbortSignal = class {};
const { Buffer } = require("buffer");
globalThis.Buffer = Buffer;
globalThis.global = globalThis.self = globalThis;
globalThis.process = require("process");
let reportAsyncError;
function enqueue(callback, ...args) {
  const token = { cancelled: false };
  Promise.resolve().then(() => {
    if (!token.cancelled) {
      try {
        callback(...args);
      } catch (error) {
        reportAsyncError(error);
      }
    }
  });
  return token;
}
globalThis.setImmediate = enqueue;
globalThis.setTimeout = (callback, delay, ...args) => {
  if (delay) throw Error("PARSER_FAILED");
  return enqueue(callback, ...args);
};
globalThis.clearTimeout = globalThis.clearImmediate = (token) => {
  if (token) token.cancelled = true;
};

// The shared parser uses fatal decoding and one local-date formatter. Only
// these bounded conversions cross to the host's Encoding and ICU libraries.
globalThis.TextDecoder = class {
  constructor(encoding, options) {
    if (!options?.fatal) throw Error("PARSER_FAILED");
    this.encoding = encoding;
  }
  decode(bytes) {
    return decodeText(this.encoding, exactArrayBuffer(bytes));
  }
};
// Date.parse differs between JavaScript engines for accepted source spellings.
Date.parse = (timestamp) => parseTimestamp(timestamp);
globalThis.Intl = {
  DateTimeFormat: class {
    constructor(locale, options) {
      if (
        locale !== "en-CA" ||
        options.year !== "numeric" ||
        options.month !== "2-digit" ||
        options.day !== "2-digit"
      )
        throw Error("PARSER_FAILED");
      this.zone = options.timeZone;
    }
    format(date) {
      return formatDate(this.zone, date.getTime());
    }
  },
};

const { parseImport } = require("../parser.ts");
globalThis.parseFiles = async (metadata, payloads) => {
  const { files, selection } = JSON.parse(metadata);
  files.forEach((file, i) => {
    file.bytes = Buffer.from(payloads[i]);
  });
  const failure = new Promise((_, reject) => {
    reportAsyncError = reject;
  });
  const result = await Promise.race([parseImport(files, selection), failure]);
  // Transfer one record/warning at a time, in bounded chunks even when a
  // source has a long string. This avoids a second copy of the whole result.
  function send(kind, value) {
    const text = JSON.stringify(value);
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + 65536, text.length);
      // The bridge uses UTF-8. Keep surrogate pairs together when splitting.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      appendResult(text.slice(offset, end));
      offset = end;
    }
    finishResult(kind);
  }
  for (const record of result.records) send("record", record);
  for (const warning of result.warnings) send("warning", warning);
  send("summary", { formats: result.formats, counts: result.counts });
};
