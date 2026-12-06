import { z } from "zod";
import type { Context } from "../service";
import type { SourceSyncService } from "./service";
/** Host provides authenticated current context, Origin/CSRF/body bounds and sanitized errors. */
export async function handleSourceSyncRoute(
  input: {
    method: string;
    path: string;
    body: unknown;
    ctx: Context;
    send: (status: number, data: unknown) => void;
  },
  service?: SourceSyncService,
): Promise<boolean> {
  if (!input.path.startsWith("/api/v1/source-sync/")) return false;
  const match =
    /^\/api\/v1\/source-sync\/([a-zA-Z0-9_-]{1,100})(\/sync)?$/.exec(
      input.path,
    );
  if (!match) return false;
  if (!service) throw Error("SOURCE_SYNC_NOT_CONFIGURED");
  if (input.method === "GET" && !match[2]) {
    input.send(200, await service.inspect(input.ctx, match[1]));
    return true;
  }
  if (input.method === "POST" && match[2]) {
    z.object({}).strict().parse(input.body);
    input.send(200, await service.sync(input.ctx, match[1]));
    return true;
  }
  return false;
}
