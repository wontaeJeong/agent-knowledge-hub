import type { ParserFile } from "../parser";
import type {
  ImportSelection,
  ParsedImport,
} from "../../../src/domain/imports";

export function parsePortable(
  files: ParserFile[],
  selection: ImportSelection,
): Promise<ParsedImport>;
