import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const connection = z
  .object({
    id,
    workspaceId: id,
    principalId: id,
    credentialId: id,
    secret: z.string().min(32).max(4096),
    streams: z.array(id).min(1).max(20),
    mode: z.enum(["offline", "model"]),
  })
  .strict();
export type Connection = z.infer<typeof connection>;

export function parseConnections(raw: unknown): Connection[] {
  const connections = z.array(connection).max(20).parse(raw);
  if (
    new Set(connections.map((c) => c.id)).size !== connections.length ||
    new Set(connections.map((c) => c.secret)).size !== connections.length
  )
    throw Error("WEBHOOK_CONFIGURATION");
  return connections;
}
export function webhookConfigurationFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
) {
  try {
    return parseConnections(JSON.parse(env.AKH_INBOUND_WEBHOOKS_JSON ?? "[]"));
  } catch {
    throw Error("WEBHOOK_CONFIGURATION");
  }
}
