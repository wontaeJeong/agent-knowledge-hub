import { IsolatedGuestIdentity } from "../audiences/identity";
import { ControlledAudiences } from "../audiences/service";
import {DocumentStructureService,structureCredentialOperation} from "../convenience/structure";
import { SavedViewService } from "../convenience/views";
import {handleSavedViewsRoute,handleStructureRoute,handleLinksRoute} from "../convenience/http";
import { HomeService } from "../convenience/home";
import { handleHomeRoute } from "../convenience/http";
import { ScheduledPublicationService } from "../jobs/scheduled-publication";
import { handleSourceSyncRoute } from "../source-sync/http";
import type { SourceSyncService } from "../source-sync/service";
import { InboundWebhooks } from "../integrations/webhooks";
import { bounded } from "../storage/content";
import { discoveryReport } from "../discovery";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { RuntimeService } from "./knowledge";
import { OidcAuth } from "./auth";
import {
  sourceInput,
  approvalInput,
  ingestInput,
  queryInput,
  id,
} from "./schema";
import { modelConfig } from "./model";
import { assessPage, systemOneConfig } from "./systemone";
import { usageSummary, exportUsageCsv, exportModelUsageCsv } from "../usage";
import { handleMcp } from "./mcp";
import { readJsonBody } from "./body";
import { assertSchemaCurrent } from "../database";
import {
  AccessService,
  authorizeAction,
  authorizeInTransaction,
} from "../access/index";
import { WorkflowService } from "../workflows/service";
import { handleWorkflowRoute } from "../workflows/http";
import { handleRetentionRoute } from "../retention/http";
import { DraftRecoveryService } from "../retention/recovery";
import { ContentRetentionService } from "../retention/service";
import { AgentService } from "../agents/service";
import { handleAgentRoute } from "../agents/http";
import { handleAgentMcp } from "../agents/mcp";
import { accessRoute, routeAction } from "../access/http";
import type { Context } from "../service";
import { legacySessionRole } from "../access/legacy-compat";
import {
  storageRoutes,
  type StorageService,
  type UrlCollector,
} from "../storage";
import { handleRefinementRoute } from "../refinement/http";
import type { RefinementService } from "../refinement/service";
import { extensionErrorStatuses } from "./errors";
import type { HttpAdmission } from "./admission";
import type { OperationsRouteInput } from "../operations/routes";
import { databaseReady } from "../operations/observability";
import type { ShutdownController } from "../operations/monitoring";
import { runtimeCapabilities, type RuntimeJobsBridge } from "../jobs/runtime";
import { handleJobRoute } from "../jobs/http";
import { readStoredAnswer } from "../workflows/answers";
import { handlePolicyRequest } from "../policy/http";
import { recordJobTrace, readJobTrace } from "./traces";
import { GovernanceService } from "../workflows/governance/service";
import { handleGovernanceRoute } from "../workflows/governance/http";
import { handleImportRequest } from "../imports/http";
import { AccessService as LegacyAccessService } from "../access";
import { handleAccessRequest } from "../access-http";
import { handleBoardRequest } from "../boards";
import {
  authenticateAgentKey,
  recordAgentRequest,
  permittedAgentRoute,
  handleCredentialRequest,
  startDevice,
  pollDevice,
  verifyDevice,
  decideDevice,
} from "../agent-credentials";
import { semanticSearchRequest } from "../questions/semantic";
import { QuestionsService } from "../questions/service";
import { handleQuestionRoute } from "../questions/http";
import {
  handleIdentityRequest,
  type IdentityHttpServices,
} from "../identity/http";
import {
  handleCollaborationRoute,
  type CollaborationService,
} from "../collaboration";
import { VersionService } from "../workflows/versions/service";
import { handleVersionRoute } from "../workflows/versions/http";

export function createRuntimeHandler(options: {
  pool: Pool;
  identityServices?: IdentityHttpServices;
  service: RuntimeService;
  origin: string;
  workspaceId: string;
  auth?: OidcAuth;
  dist?: string;
  storage?: StorageService;
  collector?: UrlCollector;
  artifacts?: import("../storage/trusted-collector").TrustedArtifactCollector;
  refinement?: RefinementService;
  sourceSync?: SourceSyncService;
  admission?: HttpAdmission;
  operations?: (input: OperationsRouteInput) => Promise<boolean>;
  jobs?: RuntimeJobsBridge;
  webhooks?: InboundWebhooks;
  collaboration?: CollaborationService;
  questions?: QuestionsService;
  platformOperatorIds?: readonly string[];
  probe?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  shutdown?: ShutdownController;
}) {
  const storageHandler = options.storage
    ? storageRoutes(options.storage, options.collector, options.artifacts)
    : undefined;
  const scheduledPublication = options.auth
    ? new ScheduledPublicationService(
        options.pool,
        (row) => options.auth!.backgroundContext(row),
        options.auth.sessionPolicy,
      )
    : undefined;
  const audiences = new ControlledAudiences(options.pool);
  const guestIdentity = options.auth
    ? new IsolatedGuestIdentity(
        options.pool,
        options.auth,
        audiences,
        options.origin,
      )
    : undefined;
  const legacyAccess = new LegacyAccessService(options.pool);
  const versions = new VersionService(options.pool, authorizeInTransaction, options.origin);
  const savedViews = new SavedViewService(options.pool);
  const questions =
    options.questions ??
    new QuestionsService(options.pool, {
      runtime: options.service,
      authorize: authorizeInTransaction,
      runQuery: async () => {
        throw Error("QUESTION_QUEUE_NOT_CONFIGURED");
      },
    });
  if (options.jobs && options.questions)
    questions.setSubmit((ctx, payload, key) =>
      options.jobs!.submitInteractive(ctx, "query", payload, key),
    );
  const retention = {
    recovery: new DraftRecoveryService(options.pool, Date.now, options.origin),
    retention: new ContentRetentionService(
      options.pool,
      authorizeInTransaction,
    ),
  };
  if (options.auth)
    options.service.imports.authorizer = (row) =>
      options.auth!.backgroundContext(
        row as {
          workspace_id: string;
          principal_id: string;
          session_id: string | null;
          grant_role: string;
          grant_expires_at: Date | string;
        },
      );
  return async (req: IncomingMessage, res: ServerResponse) => {
    const requestId = randomUUID();
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Request-Id", requestId);
    const requestAbort=new AbortController();
    const abortRequest=()=>requestAbort.abort();
    const abortOnClose=()=>{if(!res.writableEnded)requestAbort.abort();};
    req.once("aborted",abortRequest);res.once("close",abortOnClose);
    if(req.aborted)requestAbort.abort();
    let ticket: ReturnType<HttpAdmission["enter"]> | undefined;
    let releaseShutdown: (() => void) | undefined;
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Request-Id": requestId,
      });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url || "/", options.origin),
        path = url.pathname;
      if (path === "/healthz" && req.method === "GET")
        return send(200, { ok: true });
      if (path === "/readyz" && req.method === "GET") {
        const ready = !options.shutdown?.draining && await databaseReady(options.pool).catch(() => false);
        return send(ready ? 200 : 503, { ready });
      }
      if (options.probe && (await options.probe(req, res))) return;
      if (path === "/metrics" && req.method === "GET")
        return send(403, { code: "FORBIDDEN", requestId });
      releaseShutdown = options.shutdown?.enter();
      ticket = options.admission?.enter();
      if (
        path === "/auth/audience/callback" &&
        req.method === "GET" &&
        guestIdentity
      ) {
        await assertSchemaCurrent(options.pool);
        return await guestIdentity.callback(req, res);
      }
      if (path.startsWith("/api/v1/audience-logout/")) {
        await assertSchemaCurrent(options.pool);
        const match = path.match(
          /^\/api\/v1\/audience-logout\/([a-zA-Z0-9_-]{1,100})\/([a-zA-Z0-9_-]{1,100})$/,
        );
        if (
          !match ||
          !guestIdentity ||
          req.method !== "POST" ||
          req.headers.origin !== options.origin ||
          url.search
        )
          throw Error("NOT_FOUND");
        return send(
          200,
          await guestIdentity.logout(req, res, match[1], match[2]),
        );
      }
      if (path.startsWith("/api/v1/audience-login/")) {
        await assertSchemaCurrent(options.pool);
        const match = path.match(
          /^\/api\/v1\/audience-login\/([a-zA-Z0-9_-]{1,100})\/([a-zA-Z0-9_-]{1,100})$/,
        );
        if (
          !match ||
          !guestIdentity ||
          req.method !== "POST" ||
          url.search ||
          req.headers.origin !== options.origin ||
          !req.headers["content-type"]?.startsWith("application/json")
        )
          throw Error("NOT_FOUND");
        const input = z
          .object({ token: z.string().max(100) })
          .strict()
          .parse(await readJsonBody(req, 1024));
        return send(
          200,
          await guestIdentity.login(match[1], match[2], input.token, res),
        );
      }
      if (path === "/auth/login" && req.method === "GET" && options.auth)
        return await options.auth.login(res);
      if (path === "/auth/callback" && req.method === "GET" && options.auth)
        return await options.auth.callback(req, res);
      if (
        !path.startsWith("/api/") &&
        !path.startsWith("/auth/") &&
        path !== "/mcp"
      ) {
        if (req.method !== "GET" && req.method !== "HEAD")
          return send(405, { code: "METHOD_NOT_ALLOWED" });
        const root = resolve(options.dist || "dist");
        let file = resolve(root, "." + decodeURIComponent(path));
        if (file !== root && !file.startsWith(root + sep))
          return send(404, { code: "NOT_FOUND" });
        if (path === "/" || !extname(file)) file = resolve(root, "index.html");
        const size = (await stat(file)).size;
        if (size > 20000000) return send(404, { code: "NOT_FOUND" });
        const mime: Record<string, string> = {
          ".html": "text/html; charset=utf-8",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
          ".png": "image/png",
          ".woff2": "font/woff2",
          ".ico": "image/x-icon",
        };
        res.writeHead(200, {
          "Content-Type": mime[extname(file)] || "application/octet-stream",
          "Content-Security-Policy":
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
        });
        res.end(req.method === "HEAD" ? undefined : await readFile(file));
        return;
      }
      if (
        !path.startsWith("/api/v1/") &&
        path !== "/auth/logout" &&
        path !== "/mcp"
      )
        return send(404, { code: "NOT_FOUND" });
      await assertSchemaCurrent(options.pool);
      if (
        (path === "/api/v1/device/authorize" ||
          path === "/api/v1/device/token") &&
        req.method === "POST"
      ) {
        if (!req.headers["content-type"]?.startsWith("application/json"))
          return send(415, { code: "JSON_REQUIRED" });
        const payload = await readJsonBody(req, 8192);
        const result = path.endsWith("authorize")
          ? await startDevice(options.pool, payload, options.origin)
          : await pollDevice(options.pool, payload);
        return send(result.status, result.body);
      }
      if (path.startsWith("/api/v1/audience-view/")) {
        res.setHeader("Referrer-Policy", "no-referrer");
        if (url.search || req.headers.authorization) throw Error("NOT_FOUND");
        const match = path.match(
          /^\/api\/v1\/audience-view\/([a-zA-Z0-9_-]{1,100})\/([a-zA-Z0-9_-]{1,100})(\/redeem)?$/,
        );
        if (!match) throw Error("NOT_FOUND");
        if (req.method !== "GET" || match[3]) throw Error("NOT_FOUND");
        const audienceMode = await audiences.authenticationMode(match[1], match[2]);
        // Publication mode is server-owned. An unrelated/expired cookie must not
        // select authentication, and an ordinary session never replaces guest scope.
        let visitor: Context | undefined;
        if (audienceMode === "guest") {
          visitor = await guestIdentity?.authenticate(req, match[1], match[2]);
        } else if (audienceMode === "company") {
          const session = await options.auth?.authenticate(req);
          if (session) visitor = {
            workspaceId: session.workspaceId,
            principalId: session.principalId,
            authorization: options.auth!.requestGuard(req, session),
          };
        }
        return send(200, await audiences.read(match[1], match[2], visitor));
      }
      const directoryEvent = path.match(/^\/api\/v1\/directory-events\/([a-zA-Z0-9_-]{1,100})$/);
      if(directoryEvent){
        if(!options.identityServices?.directoryEvents) return send(404,{code:'NOT_FOUND'});
        if(req.method!=='POST')return send(405,{code:'METHOD_NOT_ALLOWED'});
        if(req.headers.origin||req.headers.cookie||req.headers.authorization)return send(403,{code:'FORBIDDEN'});
        if(req.headers['content-type']!=='application/json')return send(415,{code:'JSON_REQUIRED'});
        const result=await options.identityServices.directoryEvents.receive(directoryEvent[1],await readJsonBody(req,32768));
        return send(result.status==='rejected'?(result.code==='DIRECTORY_EVENT_UNAVAILABLE'?503:409):202,result);
      }
      const inbound = path.match(
        /^\/api\/v1\/inbound-webhooks\/([a-zA-Z0-9_-]{1,100})$/,
      );
      if (inbound) {
        if (req.method !== "POST")
          return send(405, { code: "METHOD_NOT_ALLOWED", requestId });
        if (!options.webhooks) throw Error("WEBHOOK_NOT_CONFIGURED");
        if (req.headers.authorization || req.headers.cookie)
          throw Error("WEBHOOK_SIGNATURE");
        if (
          !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")
        )
          return send(415, { code: "JSON_REQUIRED", requestId });
        if (
          req.headers["content-encoding"] &&
          req.headers["content-encoding"] !== "identity"
        )
          return send(415, { code: "UNSUPPORTED_MEDIA_TYPE", requestId });
        if (Number(req.headers["content-length"]) > 8192)
          throw Error("INPUT_TOO_LARGE");
        const timestamp = req.headers["x-akh-timestamp"],
          signature = req.headers["x-akh-signature"];
        if (typeof timestamp !== "string" || typeof signature !== "string")
          throw Error("WEBHOOK_SIGNATURE");
        const bytes = await bounded(req, 8192, 10000);
        return send(
          202,
          await options.webhooks.receive(
            inbound[1],
            bytes,
            timestamp,
            signature,
          ),
        );
      }
      const access = new AccessService(options.pool);
      const authHeader = req.headers.authorization;
      const agentToken = authHeader?.match(
        /^Bearer (akh_sk_[A-Za-z0-9_-]{43})$/,
      )?.[1];
      const bearer = req.headers.authorization?.match(
        /^Bearer (akh_[a-zA-Z0-9_-]{43})$/,
      )?.[1];
      if (authHeader && !bearer && !agentToken) throw Error("UNAUTHENTICATED");
      const agent = agentToken
        ? await authenticateAgentKey(options.pool, agentToken)
        : null;
      if (agentToken && !agent) throw Error("UNAUTHENTICATED");
      const credential = bearer
        ? await access.authenticateCredential(
            bearer,
            typeof req.headers["x-space-id"] === "string"
              ? req.headers["x-space-id"]
              : undefined,
          )
        : undefined;
      const c7Operation=credential?await structureCredentialOperation(options.pool,credential):null;
      if(c7Operation && !(req.method==="POST" && ["/mcp",`/api/v1/convenience/pages/${c7Operation}`].includes(path)))throw Error("FORBIDDEN");
      if (credential) {
        if (options.jobs) await options.jobs.revalidateCredential(
          credential,
          req.method === "POST" && ["/api/v1/agent/outcomes", "/api/v1/agent/mcp", "/api/v1/agent/outcome-corrections", "/api/v1/agent/outcome-corrections/acknowledge"].includes(path),
        );
        else if (
          (
            await options.pool.query(
              "SELECT 1 FROM access_principals WHERE id=$1 AND kind='service'",
              [credential.principalId],
            )
          ).rowCount
        )
          throw Error("DIRECTORY_STATUS_UNKNOWN");
      }
      const session = credential
        ? { ...credential, role: "reader" as const, csrfToken: "" }
        : agent
          ? null
          : await (options.auth?.authenticate(req) ?? Promise.resolve(null));
      if (!session && !agent)
        return send(401, { code: "UNAUTHENTICATED", requestId });
      // Optional UI precondition pinned to the /me that rendered the tab. It
      // narrows the authenticated cookie, including for empty GET responses.
      if (req.headers["x-expected-principal"] !== undefined) {
        if (!session || agent || credential ||
            req.headers["x-expected-principal"] !== encodeURIComponent(session.principalId) ||
            req.headers["x-space-id"] !== session.workspaceId ||
            !session.csrfToken || req.headers["x-csrf-token"] !== session.csrfToken)
          return send(409,{code:"SESSION_CHANGED",requestId});
        res.setHeader("X-Personal-Scope-Verified","1");
      }
      const actor = agent ?? session!;
      const ctx: Context = {
        requestId,
        requestSignal: requestAbort.signal,
        workspaceId: actor.workspaceId,
        principalId: actor.principalId,
        credentialId: credential?.credentialId,
        agent: agent?.agent,
        authorization: agent
          ? agent.authorization
          : credential
            ? undefined
            : options.auth!.requestGuard(req, session!),
      };
      if (
        actor.workspaceId !== options.workspaceId &&
        !(
          await options.pool.query(
            "SELECT 1 FROM access_spaces WHERE workspace_id=$1",
            [actor.workspaceId],
          )
        ).rowCount
      ) {
        if (
          !ctx.authorization ||
          !(await legacySessionRole(
            options.pool,
            ctx,
            ctx.authorization.sessionId,
          ))
        )
          return send(403, { code: "FORBIDDEN" });
      }
      ticket?.identify(
        ctx.workspaceId,
        ctx.principalId,
        !["GET", "HEAD"].includes(req.method ?? "GET"),
      );
      let body: unknown;
      if (
        req.method === "POST" ||
        req.method === "PATCH" ||
        req.method === "DELETE" ||
        req.method === "PUT"
      ) {
        if (
          !credential &&
          !agent &&
          (req.headers.origin !== options.origin ||
            req.headers["x-csrf-token"] !== session!.csrfToken)
        )
          return send(403, { code: "CSRF_FAILED" });
        if (req.method === "PUT" && path === "/api/v1/storage/blobs") {
          if (agent) return send(403, { code: "FORBIDDEN", requestId });
          if (!storageHandler) throw Error("STORAGE_NOT_CONFIGURED");
          if (
            await storageHandler({
              method: req.method,
              path,
              body: undefined,
              ctx,
              send,
              req,
              res,
            })
          )
            return;
          throw Error("NOT_FOUND");
        }
        if (!req.headers["content-type"]?.startsWith("application/json"))
          return send(415, { code: "JSON_REQUIRED" });
        body = await readJsonBody(
          req,
          path.startsWith("/api/v1/storage/") ? 5 * 1024 * 1024 : 512000,
        );
      }
      if (
        path === "/api/v1/audiences" ||
        path.startsWith("/api/v1/audiences/")
      ) {
        if (credential || agent || url.search) throw Error("FORBIDDEN");
        if (path === "/api/v1/audiences") {
          if (req.method === "GET") return send(200, await audiences.list(ctx));
          if (req.method === "POST")
            return send(201, await audiences.create(ctx, body));
        }
        const match = path.match(
          /^\/api\/v1\/audiences\/([a-zA-Z0-9_-]{1,100})(?:\/(disclose|authorize-disclosure|review|publish|revoke|invitation))?$/,
        );
        if (match) {
          if (req.method === "GET" && !match[2])
            return send(200, await audiences.inspect(ctx, match[1]));
          if (req.method === "POST") {
            if (match[2] === "revoke")
              return send(200, await audiences.revoke(ctx, match[1]));
            if (match[2] === "invitation")
              return send(200, await audiences.invitation(ctx, match[1]));
            const b = z
              .object({ hash: z.string().regex(/^[a-f0-9]{64}$/) })
              .strict()
              .parse(body);
            if (match[2] === "authorize-disclosure")
              return send(
                200,
                await audiences.authorizeDisclosure(ctx, match[1], b.hash),
              );
            if (match[2] === "disclose")
              return send(200, await audiences.disclose(ctx, match[1], b.hash));
            if (match[2] === "review")
              return send(200, await audiences.review(ctx, match[1], b.hash));
            if (match[2] === "publish")
              return send(200, await audiences.publish(ctx, match[1], b.hash));
          }
        }
        throw Error("NOT_FOUND");
      }
      const scheduleRoute = path.match(
        /^\/api\/v1\/changesets\/([a-zA-Z0-9_-]{1,100})\/publication-schedules(?:\/(preview))?$/,
      );
      const scheduleItem = path.match(
        /^\/api\/v1\/publication-schedules\/([a-zA-Z0-9_-]{1,100})(?:\/(cancel))?$/,
      );
      if (scheduleRoute || scheduleItem) {
        if (credential || agent) throw Error("FORBIDDEN");
        if (!scheduledPublication) throw Error("NOT_FOUND");
        if (scheduleRoute) {
          if (req.method === "GET" && !scheduleRoute[2])
            return send(
              200,
              await scheduledPublication.list(ctx, scheduleRoute[1]),
            );
          if (req.method === "POST") {
            if (scheduleRoute[2])
              return send(
                200,
                await scheduledPublication.preview(ctx, scheduleRoute[1], body),
              );
            const key = z
              .string()
              .trim()
              .min(1)
              .max(200)
              .parse(req.headers["idempotency-key"]);
            return send(
              201,
              await scheduledPublication.create(
                ctx,
                scheduleRoute[1],
                body,
                key,
              ),
            );
          }
        }
        if (scheduleItem) {
          if (req.method === "GET" && !scheduleItem[2])
            return send(
              200,
              await scheduledPublication.read(ctx, scheduleItem[1]),
            );
          if (req.method === "POST" && scheduleItem[2]) {
            z.object({}).strict().parse(body);
            return send(
              200,
              await scheduledPublication.cancel(ctx, scheduleItem[1]),
            );
          }
        }
        throw Error("NOT_FOUND");
      }
      if (path === "/api/v1/webhook-receipts" && req.method === "GET") {
        if (!options.webhooks) throw Error("WEBHOOK_NOT_CONFIGURED");
        return send(
          200,
          await options.webhooks.list(
            ctx,
            Number(url.searchParams.get("offset") ?? 0),
          ),
        );
      }
      const webhookRetry = path.match(
        /^\/api\/v1\/webhook-receipts\/([a-f0-9-]{36})\/retry$/,
      );
      if (webhookRetry && req.method === "POST") {
        if (!options.webhooks) throw Error("WEBHOOK_NOT_CONFIGURED");
        z.object({}).strict().parse(body);
        return send(200, await options.webhooks.retry(ctx, webhookRetry[1]));
      }
      if (path.startsWith("/api/v1/identity/")) {
        if (credential || agent) throw Error("FORBIDDEN");
        if (!options.identityServices) throw Error("NOT_FOUND");
        const result = await handleIdentityRequest(
          options.identityServices,
          ctx,
          req.method || "GET",
          path + url.search,
          body,
        );
        if (!result) throw Error("NOT_FOUND");
        if (
          (path === "/api/v1/identity/logout-all" && req.method === "POST") ||
          (req.method === "DELETE" &&
            "current" in result.body &&
            result.body.current === true)
        )
          options.auth!.setCookie(res, "akh_session", "", 0);
        return send(result.status, result.body);
      }
      if (agent) {
        if (
          !permittedAgentRoute(
            req.method || "GET",
            path,
            agent.agent.scope,
            body,
          )
        )
          return send(403, { code: "FORBIDDEN", requestId });
        await recordAgentRequest(options.pool, agent, path);
      }
      if (
        /^\/api\/v1\/credentials\/(?:keys|clients|admin\/keys)(?:\/|$)/.test(
          path,
        )
      ) {
        if (agent) return send(403, { code: "FORBIDDEN", requestId });
        const result = await handleCredentialRequest(
          options.pool,
          ctx,
          req.method || "GET",
          path,
          body,
          options.origin,
        );
        if (result) return send(result.status, result.body);
      }
      if (path.startsWith("/api/v1/device/verify/") && req.method === "GET") {
        const code = path.slice("/api/v1/device/verify/".length);
        const result = await verifyDevice(options.pool, ctx, code);
        return send(result.status, result.body);
      }
      if (path === "/api/v1/device/decision" && req.method === "POST") {
        const result = await decideDevice(options.pool, ctx, body);
        return send(result.status, result.body);
      }
      if (path === "/api/v1/usage/model-export" && req.method === "GET") {
        const days = Number(url.searchParams.get("days") || "30");
        const output = await exportModelUsageCsv(options.pool, ctx, days);
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition":
            'attachment; filename="agent-knowledge-hub-model-usage.csv"',
          "X-Request-Id": requestId,
        });
        return res.end(output);
      }
      if (path === "/api/v1/usage/export" && req.method === "GET") {
        const days = Number(url.searchParams.get("days") || "30");
        const output = await exportUsageCsv(options.pool, ctx, days);
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition":
            'attachment; filename="agent-knowledge-hub-usage.csv"',
          "X-Request-Id": requestId,
        });
        return res.end(output);
      }
      const service = options.service;
      if (path.startsWith("/api/v1/versions/")) {
        if (credential || agent) throw Error("FORBIDDEN");
        if (
          await handleVersionRoute(
            {
              method: req.method ?? "GET",
              path,
              body,
              ctx,
              send,
              query: url.searchParams,
            },
            versions,
          )
        )
          return;
        return send(404, { code: "NOT_FOUND", requestId });
      }
      if (path === "/api/v1/search/index" && req.method === "GET") {
        if (!options.jobs) throw Error("SEARCH_INDEX_NOT_CONFIGURED");
        return send(200, await options.jobs.searchIndex.status(ctx));
      }
      if (path === "/api/v1/search/index/rebuild" && req.method === "POST") {
        if (!options.jobs) throw Error("SEARCH_INDEX_NOT_CONFIGURED");
        const data = z
          .object({ idempotency_key: z.string().min(1).max(200) })
          .strict()
          .parse(body);
        const receipt = await options.jobs.submitInteractive(
          ctx,
          "index",
          { action: "rebuild-search-index" },
          data.idempotency_key,
        );
        await recordJobTrace(options.pool, ctx, requestId, "index", receipt.id);
        return send(202, { ...receipt, requestId });
      }
      if (path === "/api/v1/search/semantic" && req.method === "POST") {
        if (agent) throw Error("FORBIDDEN");
        if (!options.jobs) throw Error("SEMANTIC_SEARCH_NOT_CONFIGURED");
        const data = semanticSearchRequest.parse(body);
        const receipt = await options.jobs.submitInteractive(
          ctx,
          "query",
          { semanticSearch: data.filters, mode: "model" },
          data.idempotency_key,
        );
        await recordJobTrace(options.pool, ctx, requestId, "query", receipt.id);
        return send(202, { ...receipt, requestId });
      }
      if (path.startsWith("/api/v1/questions/")) {
        // Neither credential type has a verified ceiling for private threads yet.
        if (credential || agent) throw Error("FORBIDDEN");
        if (
          await handleQuestionRoute(
            {
              method: req.method ?? "GET",
              path: path + url.search,
              body,
              ctx,
              send,
            },
            questions,
          )
        )
          return;
        return send(404, { code: "NOT_FOUND", requestId });
      }
      if (path.startsWith("/api/v1/collaboration/")) {
        if (!options.collaboration) throw Error("COLLABORATION_NOT_CONFIGURED");
        if (agent || credential) throw Error("FORBIDDEN");
        if (
          await handleCollaborationRoute(
            {
              method: req.method ?? "GET",
              path: path + url.search,
              body,
              ctx,
              send,
            },
            options.collaboration,
          )
        )
          return;
        return send(404, { code: "NOT_FOUND", requestId });
      }
      if (
        await handleRetentionRoute(
          { method: req.method ?? "GET", path, body, ctx, send },
          retention,
        )
      )
        return;
      if(await handleSavedViewsRoute({method:req.method??"GET",path,query:url.searchParams,body,ctx,send},savedViews))return;
      if(await handleLinksRoute({method:req.method??"GET",path,query:url.searchParams,body,ctx,send},new WorkflowService(options.pool,service,authorizeInTransaction,options.origin)))return;
      if(await handleStructureRoute({method:req.method??"GET",path,query:url.searchParams,body,ctx,send},new DocumentStructureService(new WorkflowService(options.pool,service,authorizeInTransaction,options.origin),options.auth)))return;
      if (await handleHomeRoute({method:req.method??"GET",path,query:url.searchParams,ctx,send},new HomeService(options.pool,new WorkflowService(options.pool,service,authorizeInTransaction,options.origin),new GovernanceService(options.pool,authorizeInTransaction),options.jobs?.jobs))) return;
      if (
        await handleGovernanceRoute(
          { method: req.method ?? "GET", path, body, ctx, send },
          new GovernanceService(options.pool, authorizeInTransaction),
        )
      )
        return;
      const submitInteractive = async (
        actor: Context,
        kind: "query" | "ingest" | "lint",
        payload: unknown,
        key: string,
      ) => {
        if (!options.jobs) throw Error("EXECUTION_NOT_CONFIGURED");
        const receipt = await options.jobs.submitInteractive(
          actor,
          kind,
          payload,
          key,
        );
        await recordJobTrace(
          options.pool,
          actor,
          requestId,
          kind === "lint" &&
            payload &&
            typeof payload === "object" &&
            "semantic" in payload &&
            payload.semantic === true
            ? "semantic-lint"
            : kind,
          receipt.id,
        );
        return { ...receipt, requestId };
      };
      const policyResponse = await handlePolicyRequest(
        options.pool,
        ctx,
        req.method ?? "GET",
        path,
        body,
      );
      if (policyResponse)
        return send(policyResponse.status, policyResponse.body);
      if (
        options.jobs &&
        req.method === "POST" &&
        path === "/api/v1/refinement/semantic-lint"
      ) {
        const key = z
          .string()
          .min(1)
          .max(200)
          .parse(req.headers["idempotency-key"]);
        return send(
          202,
          await submitInteractive(
            ctx,
            "lint",
            { semantic: true, context: body },
            "http-" +
              createHash("sha256")
                .update("semantic-lint\0" + key)
                .digest("hex"),
          ),
        );
      }
      if (
        options.operations &&
        (await options.operations({
          method: req.method ?? "GET",
          path,
          body,
          ctx,
          send,
        }))
      )
        return;
      if (
        storageHandler &&
        (await storageHandler({
          method: req.method ?? "GET",
          path,
          body,
          ctx,
          send,
          req,
          res,
        }))
      )
        return;
      if (
        await handleSourceSyncRoute(
          { method: req.method ?? "GET", path, body, ctx, send },
          options.sourceSync,
        )
      )
        return;
      if (
        options.refinement &&
        (await handleRefinementRoute(
          { method: req.method ?? "GET", path, body, ctx, send },
          options.refinement,
        ))
      )
        return;
      const accessResult = path.startsWith("/api/v1/access")
        ? undefined
        : await accessRoute(
            access,
            ctx,
            req.method,
            path,
            body,
            url.searchParams,
          );
      if (accessResult) return send(accessResult.status, accessResult.body);
      if (path === "/api/v1/access/switch" && req.method === "POST") {
        const b = z.object({ spaceId: id }).strict().parse(body);
        return send(
          200,
          await options.auth!.switchSpace(req, session!, b.spaceId),
        );
      }
      if (path.startsWith("/api/v1/access")) {
        const result = await handleAccessRequest(
          legacyAccess,
          ctx,
          req.method || "GET",
          path,
          body,
          url.searchParams,
        );
        if (result) return send(result.status, result.body);
      }
      if (path.startsWith("/api/v1/board/")) {
        const result = await handleBoardRequest(
          options.pool,
          ctx,
          req.method || "GET",
          path,
          body,
          url.searchParams,
        );
        if (result) return send(result.status, result.body);
      }
      if (path.startsWith("/api/v1/import")) {
        const result = await handleImportRequest(
          service.imports,
          ctx,
          req.method || "GET",
          path,
          body,
          req.headers,
          url.searchParams,
        );
        if (result) return send(result.status, result.body);
      }
      if (path === "/auth/logout" && req.method === "POST") {
        if (credential || agent) throw Error("FORBIDDEN");
        await options.auth?.logout(req, res);
        return send(200, { ok: true });
      }
      if (path === "/api/v1/me" && req.method === "GET") {
        if (agent)
          return send(200, {
            principalId: ctx.principalId,
            workspaceId: ctx.workspaceId,
            role: agent.agent.scope === "read" ? "reader" : "editor",
            agent: true,
          });
        if (!session) throw Error("UNAUTHENTICATED");
        try {
          const a = await access.effective(ctx);
          if (!a.role) throw Error("NOT_FOUND");
          const role = a.capabilities.includes("changeset.approve")
            ? "reviewer"
            : a.capabilities.includes("changeset.propose")
              ? "editor"
              : "reader";
          return send(200, {
            workspaceId: ctx.workspaceId,
            principalId: ctx.principalId,
            role,
            csrfToken: session.csrfToken,
            identityFeatures: {
              emergency: !!options.identityServices?.emergency,
              directory: !!options.identityServices?.directory,
            },
            capabilities: options.jobs
              ? runtimeCapabilities(
                  a.capabilities,
                  ctx.principalId,
                  options.platformOperatorIds,
                )
              : a.capabilities,
            legacyAccess: !!a.legacyRole,
            effectiveRole: a.legacyRole ? null : a.role,
            spaceRole: a.legacyRole
              ? null
              : {
                  read: "Read",
                  triage: "Triage",
                  write: "Write",
                  maintain: "Maintain",
                  admin: "Admin",
                }[a.role],
            canReviewKnowledge:
              !ctx.credentialId && a.capabilities.includes("changeset.approve"),
            personalSpace: a.space.namespaceKind === "personal",
            space: a.legacyRole ? null : a.space,
          });
        } catch (e) {
          if (
            !(e instanceof Error) ||
            e.message !== "NOT_FOUND" ||
            ctx.credentialId
          )
            throw e;
          const p = await options.pool.query(
            "SELECT team_create FROM access_principals WHERE id=$1 AND active AND kind='human'",
            [ctx.principalId],
          );
          if (!p.rowCount) throw Error("UNAUTHENTICATED");
          return send(200, {
            workspaceId: ctx.workspaceId,
            principalId: ctx.principalId,
            role: "reader",
            csrfToken: session.csrfToken,
            identityFeatures: {
              emergency: !!options.identityServices?.emergency,
              directory: !!options.identityServices?.directory,
            },
            capabilities: [
              "space.create",
              ...(p.rows[0].team_create ? ["team.create"] : []),
            ],
            space: null,
          });
        }
      }
      if (options.jobs) {
        const trace = path.match(/^\/api\/v1\/traces\/([a-zA-Z0-9_-]{1,100})$/);
        if (req.method === "GET" && trace)
          return send(
            200,
            await readJobTrace(options.pool, options.jobs, ctx, trace[1]),
          );
        if (req.method === "GET" && path === "/api/v1/execution-identities") {
          const accessState = await authorizeAction(
            options.pool,
            ctx,
            "knowledge.protect",
          );
          const ready = options.jobs.readiness();
          if (!ready.serviceDirectoryConfigured)
            return send(200, { items: [], directoryConfigured: false });
          const rows = await options.pool.query(
            `SELECT c.id AS "credentialId",c.principal_id AS "principalId",c.workspace_id AS "workspaceId",s.name FROM access_credentials c JOIN access_service_accounts s ON s.principal_id=c.principal_id JOIN access_principals p ON p.id=s.principal_id AND p.active AND p.kind='service' JOIN access_principals sponsor ON sponsor.id=s.sponsor_id AND sponsor.active AND sponsor.kind='human' JOIN access_team_members m ON m.team_id=s.namespace_id AND m.principal_id=sponsor.id AND m.active WHERE c.workspace_id=$1 AND s.namespace_id=$2 AND NOT c.revoked AND c.expires_at>clock_timestamp() AND s.expires_at>clock_timestamp() ORDER BY s.name,c.id LIMIT 100`,
            [ctx.workspaceId, accessState.space.namespaceId],
          );
          const items = [];
          for (const item of rows.rows) {
            try {
              const effective = await new AccessService(options.pool).effective(
                {
                  workspaceId: ctx.workspaceId,
                  principalId: item.principalId,
                  credentialId: item.credentialId,
                },
              );
              if (
                effective.capabilities.includes("knowledge.read") &&
                (effective.capabilities.includes("changeset.propose") ||
                  effective.capabilities.includes("lint.run"))
              )
                items.push(item);
            } catch (e) {
              if (!(
                e instanceof Error &&
                ["NOT_FOUND", "FORBIDDEN", "UNAUTHENTICATED"].includes(
                  e.message,
                )
              ))
                throw e;
            }
          }
          return send(200, { items, directoryConfigured: true });
        }
        if (req.method === "POST" && path === "/api/v1/jobs-v2") {
          const receipt = await options.jobs.submitDelegated(ctx, body);
          await recordJobTrace(
            options.pool,
            ctx,
            requestId,
            receipt.kind,
            receipt.id,
          );
          return send(202, { ...receipt, requestId });
        }
        if (
          await handleJobRoute(
            {
              method: req.method ?? "GET",
              path: path + url.search,
              body,
              ctx,
              send,
            },
            options.jobs.jobs,
          )
        )
          return;
      }
      const agents = new AgentService(
        options.pool,
        service,
        authorizeInTransaction,
        options.refinement
          ? (ctx, id) =>
              options.refinement!.importAgentSignals(ctx, { outcomeId: id })
          : undefined,
        questions.searcher,
        options.jobs
          ? (ctx, filters, key) =>
              options.jobs!.submitInteractive(
                ctx,
                "query",
                { semanticSearch: filters, mode: "model" },
                key,
              )
          : undefined,
      );
      if (path === "/api/v1/agent/mcp" && req.method === "POST")
        return await handleAgentMcp(req, res, body, agents, ctx, options.jobs);
      if (
        await handleAgentRoute(
          { method: req.method ?? "GET", path, body, ctx, send },
          agents,
          options.jobs,
        )
      )
        return;
      if (path === "/mcp" && !(await access.effective(ctx)).role)
        throw Error("NOT_FOUND");
      if (path !== "/mcp") {
        const legacySourceRead =
          path === "/api/v1/sources" &&
          req.method === "GET" &&
          (await access.effective(ctx)).legacyRole;
        await authorizeAction(
          options.pool,
          ctx,
          legacySourceRead ? "knowledge.read" : routeAction(path, req.method),
        );
      }
      if (
        await handleWorkflowRoute(
          { method: req.method ?? "GET", path, query:url.searchParams, body, ctx, send },
          new WorkflowService(
            options.pool,
            service,
            authorizeInTransaction,
            options.origin,
          ),
          options.jobs,
        )
      )
        return;
      if (path === "/mcp" && req.method === "POST")
        return await handleMcp(
          req,
          res,
          body,
          service,
          ctx,
          options.jobs,
          questions.searcher,
          options.auth,
          options.origin,
        );
      if (req.method === "GET") {
        const storedAnswer = path.match(/^\/api\/v1\/answers\/([^/]+)$/);
        if (storedAnswer)
          return send(
            200,
            await readStoredAnswer(
              options.pool,
              service,
              ctx,
              id.parse(storedAnswer[1]),
            ),
          );
        if (path === "/api/v1/me")
          return send(
            200,
            session ?? {
              principalId: ctx.principalId,
              workspaceId: ctx.workspaceId,
              role: agent?.agent.scope === "read" ? "reader" : "editor",
              agent: true,
            },
          );
        if (path === "/api/v1/discovery") {
          const days = url.searchParams.get("days") || "7";
          if (!["7", "14", "30", "90"].includes(days))
            throw Error("VALIDATION_FAILED");
          return send(
            200,
            await discoveryReport(
              options.pool,
              service,
              ctx,
              Number(days) as 7 | 14 | 30 | 90,
            ),
          );
        }
        if (
          path === "/api/v1/pages" &&
          req.headers.accept === "application/vnd.akh.page-summaries+json"
        ) {
          const after = url.searchParams.get("after");
          const limit = z.coerce
            .number()
            .int()
            .min(1)
            .max(250)
            .parse(url.searchParams.get("limit") ?? 100);
          const query = z
            .string()
            .max(500)
            .parse(url.searchParams.get("q") ?? "");
          return send(
            200,
            await service.pageSummaries(
              ctx,
              after ? id.parse(after) : "",
              limit,
              query,
            ),
          );
        }
        if (path === "/api/v1/pages")
          return send(200, { items: await service.pages(ctx) });
        if (path === "/api/v1/sources")
          return send(200, { items: await service.sources(ctx) });
        const exactChangeset = path.match(/^\/api\/v1\/changesets\/([^/]+)$/);
        if (exactChangeset)
          return send(200, await service.changeset(ctx, exactChangeset[1]));
        if (path === "/api/v1/changesets")
          return send(200, { items: await service.changesets(ctx) });
        if (path === "/api/v1/jobs")
          return send(200, { items: await service.jobs(ctx) });
        if (path === "/api/v1/model")
          return send(200, { ...modelConfig(), systemone: systemOneConfig() });
        if (path === "/api/v1/usage") {
          const days = url.searchParams.get("days") || "7";
          if (!["7", "14", "30", "90"].includes(days))
            throw Error("VALIDATION_FAILED");
          return send(200, await usageSummary(options.pool, ctx, Number(days)));
        }
        if (path === "/api/v1/members")
          return send(200, {
            items: await access.members(ctx),
          });
        const page = path.match(
          /^\/api\/v1\/pages\/([^/]+)(?:\/versions\/(\d+))?$/,
        );
        if (page) {
          const p = await service.core.readPage(
            ctx,
            id.parse(page[1]),
            page[2]
              ? z.coerce.number().int().positive().parse(page[2])
              : undefined,
          );
          return send(200, p);
        }
      }
      if (req.method === "POST") {
        if (path === "/api/v1/evaluations/systemone") {
          if (
            !session ||
            session.role !== "reviewer" ||
            session.canReviewKnowledge === false
          )
            return send(403, { code: "FORBIDDEN", requestId });
          const b = z.object({ pageId: id }).strict().parse(body);
          return send(
            200,
            await assessPage(options.pool, service, ctx, b.pageId),
          );
        }
        if (path === "/api/v1/sources") {
          const wrapped = z
            .object({
              source: z.record(z.string(), z.unknown()),
              readers: z.array(z.string()),
            })
            .strict()
            .parse(body);
          const supplied = { ...wrapped.source };
          delete supplied.createdAt;
          delete supplied.processed;
          const parsed = sourceInput.parse({
            ...supplied,
            readers: wrapped.readers,
          });
          const { readers, ...fields } = parsed;
          const source = {
            ...fields,
            id: fields.id || randomUUID(),
            createdAt: new Date().toISOString(),
            processed: false,
          };
          await service.core.registerSource(ctx, source, readers);
          return send(201, source);
        }
        if (path === "/api/v1/ingest") {
          const b = ingestInput.parse(body);
          if (options.jobs) {
            const key = z
              .string()
              .min(1)
              .max(200)
              .parse(req.headers["idempotency-key"]);
            return send(
              202,
              await submitInteractive(
                ctx,
                "ingest",
                b,
                "http-" +
                  createHash("sha256")
                    .update("ingest\0" + key)
                    .digest("hex"),
              ),
            );
          }
          return send(201, await service.ingest(ctx, b.sourceIds, b.mode));
        }
        if (path === "/api/v1/query") {
          const b = queryInput.parse(body);
          if (options.jobs) {
            const key = z
              .string()
              .min(1)
              .max(200)
              .parse(req.headers["idempotency-key"]);
            return send(
              202,
              await submitInteractive(
                ctx,
                "query",
                b,
                "http-" +
                  createHash("sha256")
                    .update("query\0" + key)
                    .digest("hex"),
              ),
            );
          }
          return send(200, await service.query(ctx, b.question, b.mode, undefined, undefined, b.scope));
        }
        if (path === "/api/v1/lint") {
          z.object({}).strict().parse(body);
          if (options.jobs) {
            const key = z
              .string()
              .min(1)
              .max(200)
              .parse(req.headers["idempotency-key"]);
            return send(
              202,
              await submitInteractive(
                ctx,
                "lint",
                {},
                "http-" +
                  createHash("sha256")
                    .update("lint\0" + key)
                    .digest("hex"),
              ),
            );
          }
          return send(200, await service.lint(ctx));
        }
        const file = path.match(/^\/api\/v1\/answers\/([^/]+)\/file$/);
        if (file) {
          z.object({}).strict().parse(body);
          return send(201, await service.file(ctx, id.parse(file[1])));
        }
        const action = path.match(
          /^\/api\/v1\/changesets\/([^/]+)\/(approve|publish|reject|triage)$/,
        );
        if (action) {
          const batchId = id.parse(action[1]);
          if (action[2] === "triage") {
            const b = z
              .object({
                label: z.enum([
                  "untriaged",
                  "needs-review",
                  "duplicate",
                  "blocked",
                ]),
              })
              .strict()
              .parse(body);
            return send(200, await service.triage(ctx, batchId, b.label));
          }
          if (action[2] === "reject") {
            const { hash, reason } = approvalInput
              .extend({
                reason: z
                  .string()
                  .trim()
                  .min(1)
                  .max(2000)
                  .default("사유 미기록"),
              })
              .parse(body);
            return send(200, await service.reject(ctx, batchId, hash, reason));
          }
          const { hash } = approvalInput.parse(body);
          if (action[2] === "publish") {
            const key = z
              .string()
              .min(1)
              .max(200)
              .parse(req.headers["idempotency-key"]);
            return send(
              200,
              await service.core.publish(ctx, batchId, hash, key),
            );
          }
          const approved = await service.core.approve(ctx, batchId, hash);
          return send(200, {
            id: batchId,
            hash,
            ...(approved?.warnings?.length
              ? { warnings: approved.warnings }
              : {}),
          });
        }
      }
      return send(404, { code: "NOT_FOUND", requestId });
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof Error && "code" in e && e.code === "ENOENT")
        return send(404, { code: "NOT_FOUND", requestId });
      const code =
        e instanceof z.ZodError
          ? "VALIDATION_FAILED"
          : e instanceof Error
            ? e.message
            : "";
      const statuses: Record<string, number> = {
        SCHEDULE_TIME_INVALID: 400,
        SCHEDULE_AUTHORIZATION_EXPIRES: 409,
        SCHEDULE_PREVIEW_STALE: 409,
        SCHEDULE_ALREADY_EXISTS: 409,
        SCHEDULE_FINISHED: 409,
        NOT_FOUND: 404,
        ENOENT: 404,
        FORBIDDEN: 403,
        UNAUTHENTICATED: 401,
        FRESH_DIRECTORY_HUMAN_REQUIRED: 401,
        STALE_DIRECTORY_PROOF: 409,
        VALIDATION_FAILED: 400,
        EXPORT_TOO_LARGE: 413,
        INVALID_CLIENT: 400,
        INVALID_GRANT: 400,
        EXPIRED_GRANT: 400,
        ACCESS_DENIED: 403,
        SLOW_DOWN: 429,
        RATE_LIMITED: 429,
        CLIENT_LIMIT: 429,
        INPUT_TOO_LARGE: 413,
        ALREADY_EXISTS: 409,
        STALE_VERSION: 409,
        COLLECTOR_NOT_CONFIGURED: 503,
        COLLECTOR_CONNECTION_REVOKED: 409,
        COLLECTOR_FETCH_FAILED: 502,
        UNSUPPORTED_COLLECTOR_VERSION: 409,
        COLLECTION_EXCLUDED: 403,
        ARTIFACT_SESSION_UNVERIFIED: 409,
        ARTIFACT_INCOMPLETE: 409,
        SELECTED_ARTIFACT_NOT_FOUND: 404,
        NO_SELECTED_TEXT: 400,
        ERASURE_WRITES_FENCED: 409,
        RESTORE_PATH_CONFLICT: 409,
        STALE_CURSOR: 409,
        INVALID_BOUNDARY: 400,
        MUTATION_CONFLICT: 409,
        INBOX_QUERY_LIMIT: 413,
        APPROVAL_STALE: 409,
        DISCLOSURE_REQUIRED: 409,
        SOURCE_REGISTRATION_REQUIRED: 409,
        IDEMPOTENCY_CONFLICT: 409,
        SOURCE_SCOPE_CONFLICT: 409,
        LAST_OWNER: 409,
        MODEL_NOT_CONFIGURED: 503,
        MODEL_FAILED: 502,
        MODEL_OUTPUT_LIMIT: 502,
        MODEL_CONFIGURATION: 503,
        MODEL_INVALID: 502,
        MODEL_CONTEXT_LIMIT: 413,
        JOB_CAPACITY: 429,
        INPUT_CHANGED: 409,
        INVITATION_REQUIRED: 409,
        ORGANIZATION_MEMBERSHIP_REQUIRED: 409,
        ALREADY_MANAGED: 409,
        POLICY_CHANGED: 409,
        MODEL_CONFIGURATION_CHANGED: 409,
        INPUT_FROZEN: 409,
        IMPORT_BUSY: 409,
        UPLOAD_INCOMPLETE: 409,
        CHECKSUM_MISMATCH: 400,
        INVALID_UPLOAD: 400,
        PREFLIGHT_REQUIRED: 409,
        WARNINGS_REQUIRE_ACKNOWLEDGEMENT: 409,
        AUTHORIZATION_REQUIRED: 401,
        IMPORT_QUOTA: 429,
        RETRY_LIMIT: 409,
        BUDGET_EXCEEDED: 413,
        ALREADY_PROPOSED: 409,
        UNSUPPORTED_FORMAT: 415,
        INVALID_ARCHIVE: 400,
        UNSAFE_ARCHIVE: 400,
        ARCHIVE_LIMIT: 413,
        ENCODING_REQUIRED: 400,
        INVALID_JSON: 400,
        INVALID_CSV: 400,
        CSV_MAPPING_REQUIRED: 400,
        NO_RECORDS: 400,
        RECORD_LIMIT: 413,
        INVALID_MODEL_EVIDENCE: 502,
        CONTEXT_INCOMPLETE: 409,
      };
      const status = Object.hasOwn(statuses, code)
        ? statuses[code]
        : extensionErrorStatuses[code];
      const safe = status !== undefined ? code : "DEPENDENCY_UNAVAILABLE";
      if (status === 429) {
        const retry =
          e instanceof Error &&
          "retryAfterSeconds" in e &&
          typeof e.retryAfterSeconds === "number" &&
          Number.isSafeInteger(e.retryAfterSeconds)
            ? Math.max(1, Math.min(3600, e.retryAfterSeconds))
            : 5;
        res.setHeader("Retry-After", String(retry));
      }
      send(status ?? 503, { code: safe, requestId });
    } finally {
      req.off("aborted",abortRequest);res.off("close",abortOnClose);
      ticket?.release();
      releaseShutdown?.();
    }
  };
}

export { createCollaborationHost } from "./collaboration-host";
