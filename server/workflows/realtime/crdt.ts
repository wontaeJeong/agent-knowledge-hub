import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

let running = 0;
let guestBundle: Promise<string> | undefined;
export interface ValidatedState {
  state: string;
  content: string;
  inserted: string[];
  noHiddenText: boolean;
}

function loadGuest() {
  const runtime = (globalThis as unknown as {
    Bun: { build(options: {
      entrypoints: string[];
      target: "browser";
      format: "iife";
      banner: string;
    }): Promise<{ outputs: Blob[] }> };
  }).Bun;
  guestBundle ??= runtime.build({
    entrypoints: [fileURLToPath(new URL("./crdt-guest.mjs", import.meta.url))],
    target: "browser",
    format: "iife",
    // The guest only merges existing CRDT client IDs. This shim services
    // Yjs's unused random-ID generator without giving the guest host access.
    banner: `const crypto = { getRandomValues(values) {
      for (let i = 0; i < values.length; i++) values[i] = Math.random() * 4294967296;
      return values;
    } };`,
  }).then(({ outputs }) => outputs[0].text());
  return guestBundle;
}

export async function mergeSharedState(state: string, update?: string): Promise<ValidatedState> {
  if (running >= 2) throw Error("RATE_LIMITED");
  if (update &&
    (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(update)
      || Buffer.from(update, "base64").length > 131072)
  ) throw Error("INVALID_SHARED_UPDATE");
  running++;
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL("./crdt-worker.mjs", import.meta.url), {
      workerData: { state, update, guest: await loadGuest() },
    });
    const job = worker;
    return await new Promise((resolve, reject) => {
      function finish(value?: ValidatedState) {
        clearTimeout(timer);
        if (value) resolve(value);
        else reject(Error("INVALID_SHARED_UPDATE"));
      }
      const timer = setTimeout(() => finish(), 750);
      job.once("message", value => finish(value.error ? undefined : value));
      job.once("error", () => finish());
      job.once("exit", () => finish());
    });
  } finally {
    await worker?.terminate();
    running--;
  }
}

/** Inspect complete canonical CRDT state without returning text to the caller. */
export async function inspectSharedState(state: string): Promise<{contentHash:string;canonical:boolean;noHiddenText:boolean}> {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(state) ||
      Buffer.from(state,"base64").length > 262144 ||
      Buffer.from(state,"base64").toString("base64") !== state) throw Error("INVALID_SHARED_UPDATE");
  if (running >= 2) throw Error("RATE_LIMITED");
  running++;
  let worker:Worker|undefined;
  try {
    worker = new Worker(new URL("./crdt-worker.mjs",import.meta.url), {workerData:{state,mode:"inspect",guest:await loadGuest()}});
    const job=worker;
    return await new Promise((resolve,reject)=>{
      function finish(value?: {contentHash:string;canonical:boolean;noHiddenText:boolean}) {
        clearTimeout(timer);
        if (value) resolve(value); else reject(Error("INVALID_SHARED_UPDATE"));
      }
      const timer=setTimeout(()=>finish(),750);
      job.once("message",value=>finish(value.error?undefined:value));
      job.once("error",()=>finish());
      job.once("exit",()=>finish());
    });
  } finally {await worker?.terminate();running--; }
}
