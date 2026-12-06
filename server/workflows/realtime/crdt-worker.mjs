import { parentPort, workerData } from "node:worker_threads";
import { createBoundedGuestContext } from "../../imports/portable/runtime.mjs";

try {
  using context = await createBoundedGuestContext(32 * 1024 * 1024, 400);
  const loaded = context.evalCode(workerData.guest);
  using ready = context.unwrapResult(loaded);
  using merge = context.getProp(context.global, "mergeSharedUpdate");
  using previous = context.newArrayBuffer(Buffer.from(workerData.state, "base64"));
  using update = workerData.update
    ? context.newArrayBuffer(Buffer.from(workerData.update, "base64")) : undefined;
  using result = context.unwrapResult(
    context.callFunction(merge, context.undefined, previous, update ?? context.undefined),
  );
  using text = context.getProp(result, "text");
  using bytes = context.getProp(result, "bytes");
  using array = context.getArrayBuffer(bytes);
  parentPort.postMessage({
    ...JSON.parse(context.getString(text)),
    state: Buffer.from(array.value).toString("base64"),
  });
} catch {
  parentPort.postMessage({ error: true });
}
