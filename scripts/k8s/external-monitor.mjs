import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export async function observe(origin, metricsToken, maxAgeSeconds) {
  const request = (path, headers = {}) => fetch(new URL(path, origin), {
    headers, signal: AbortSignal.timeout(10000), redirect: "error",
  });
  try {
    const ready = await request("/readyz");
    if (!ready.ok || (await ready.json()).ready !== true) return "READINESS_FAILED";
  } catch { return "READINESS_FAILED"; }
  try {
    const metrics = await request("/metrics", { authorization: "Bearer " + metricsToken });
    if (!metrics.ok) return "TELEMETRY_DELAYED";
    const body = await metrics.text();
    const gauge = name => {
      const line = body.split("\n").find(row => row.startsWith(name + " "));
      return line ? Number(line.slice(name.length + 1)) : NaN;
    };
    const age = gauge("akh_telemetry_age_seconds");
    const oldest = gauge("akh_oldest_pending_alert_seconds");
    if (![age, oldest].every(value => Number.isFinite(value) && value >= 0) || age > maxAgeSeconds)
      return "TELEMETRY_DELAYED";
    return oldest > maxAgeSeconds ? "ALERT_DELIVERY_DELAYED" : "RECOVERED";
  } catch { return "TELEMETRY_DELAYED"; }
}

// One supervised observer and private state file per site. Persist a delivery ID
// before sending; retries after failure or restart use the same idempotency key.
export async function deliverTransition(file, observed, deliver) {
  let state;
  try { state = JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { confirmed: "RECOVERED", pending: null };
  }
  const save = async () => {
    const temporary = file + "." + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } finally { await rm(temporary, {force: true}); }
  };
  const flush = async () => {
    await deliver(state.pending);
    state.confirmed = state.pending.code;
    state.pending = null;
    await save();
  };
  if (state.pending) await flush();
  if (state.confirmed === observed) return;
  state.pending = { id: randomUUID(), code: observed };
  await save();
  await flush();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const origin = new URL(env.APP_ORIGIN);
  const file = env.AKH_EXTERNAL_MONITOR_STATE;
  const interval = Number(env.AKH_EXTERNAL_MONITOR_INTERVAL_MS ?? 30000);
  const maxAge = Number(env.AKH_EXTERNAL_MONITOR_MAX_AGE_SECONDS ?? 180);
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/" ||
      !file || !isAbsolute(file) || !(env.AKH_METRICS_TOKEN?.length >= 32) ||
      !Number.isSafeInteger(interval) || interval < 1000 || interval > 86400000 ||
      !Number.isSafeInteger(maxAge) || maxAge < 1)
    throw Error("EXTERNAL_MONITOR_CONFIGURATION_REQUIRED");
  const { webhookAdapter } = await import("../../server/operations/monitoring.ts");
  const relay = webhookAdapter({
    url: env.AKH_ALERT_RELAY_URL, token: env.AKH_ALERT_RELAY_TOKEN,
    allowedOrigins: JSON.parse(env.AKH_ALERT_ALLOWED_ORIGINS ?? "[]"),
  });
  for (;;) {
    try { await deliverTransition(file, await observe(origin, env.AKH_METRICS_TOKEN, maxAge), relay); }
    catch { console.error("EXTERNAL_MONITOR_STATE_OR_DELIVERY_FAILED"); }
    await delay(interval);
  }
}
