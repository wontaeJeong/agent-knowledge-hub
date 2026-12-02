import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
} from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";

export const MAX_PARSER_BYTES = 256 * 1024 * 1024;

export async function createParserContext() {
  // This build of QuickJS imports its WebAssembly.Memory. Its allocator, JS
  // heap, buffers, stack and decompression state all share this hard ceiling.
  const memory = new WebAssembly.Memory({
    initial: 256,
    maximum: MAX_PARSER_BYTES / 65536,
  });
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmMemory: memory }),
  );
  if (module.getWasmMemory() !== memory) throw Error("PARSER_FAILED");
  const context = module.newContext();
  context.runtime.setMemoryLimit(MAX_PARSER_BYTES);
  const deadline = performance.now() + 30_000;
  context.runtime.setInterruptHandler(() => performance.now() >= deadline);
  return context;
}
