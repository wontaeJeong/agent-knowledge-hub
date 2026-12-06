import { createHmac } from "node:crypto";

// Identifies the actual key without storing the key itself. Operational keys
// must be randomly generated; this is not proof of independent custody.
export function recoverySigningKeyId(key: string): string {
  return createHmac("sha256", key)
    .update("agent-knowledge-hub/recovery-ledger-signing-key/v1")
    .digest("hex");
}

export function recoveryLedgerBinding(at: string, keyId: string): string {
  if (!Number.isFinite(Date.parse(at)) || !/^[a-f0-9]{64}$/.test(keyId))
    throw Error("RECOVERY_LEDGER_SIGNING_KEY_REQUIRED");
  return `recovery-ledger:${at}|${keyId}`;
}

export function parseRecoveryLedgerBinding(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("recovery-ledger:"))
    return;
  const [at, keyId, extra] = value.slice("recovery-ledger:".length).split("|");
  if (extra !== undefined || !Number.isFinite(Date.parse(at))) return;
  return { at, keyId: /^[a-f0-9]{64}$/.test(keyId ?? "") ? keyId : undefined };
}
