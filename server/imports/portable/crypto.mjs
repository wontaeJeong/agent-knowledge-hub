import { exactArrayBuffer } from "./bytes.mjs";

// parser.ts uses only SHA-256 with one update and a lowercase hex digest.
export function createHash(algorithm) {
  if (algorithm !== "sha256") throw Error("PARSER_FAILED");
  return {
    update(input) {
      const bytes =
        typeof input === "string" ? Buffer.from(input, "utf8") : input;
      return {
        digest(encoding) {
          if (encoding !== "hex") throw Error("PARSER_FAILED");
          return hashBytes(exactArrayBuffer(bytes));
        },
      };
    },
  };
}
