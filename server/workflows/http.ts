import { OutcomeCorrections } from "./outcome-corrections";
import { DocumentPropertiesService } from "../convenience/properties";
import { BulkDocumentService } from "../convenience/bulk";
import type { RuntimeJobsBridge } from "../jobs/runtime";
import { handlePersonalRoute } from "../convenience/http";
import { PersonalLibraryService } from "../convenience/personal";
import { RealtimeDraftService } from "./realtime/service";
import { z } from "zod";
import type { Context } from "../service";
import type { WorkflowService } from "./service";

/** Mounted only after the host's identity, CSRF, body and selected-space checks. */
export async function handleWorkflowRoute(
  input: {
    method: string;
    path: string;
    query?: URLSearchParams;
    body: unknown;
    ctx: Context;
    send: (status: number, data: unknown) => void;
  },
  service: WorkflowService,
  jobs?: RuntimeJobsBridge,
): Promise<boolean> {
  const { method, path, body, ctx, send } = input;
  if (!path.startsWith("/api/v1/workflows/")) return false;
  if (await handlePersonalRoute(input,new PersonalLibraryService(service))) return true;
  const route = path.slice("/api/v1/workflows".length);
  const reply = (value: unknown, status = 200) => {
    send(status, value);
    return true;
  };
  if (method === "POST" && route.startsWith("/outcome-corrections/")) {
    const action = z.enum(["request", "track", "mine", "acknowledge"]).parse(route.slice("/outcome-corrections/".length));
    return reply(await new OutcomeCorrections(service.pool).act(ctx, action, body));
  }
  const empty = () => z.object({}).strict().parse(body);
  const realtime = new RealtimeDraftService(service);
  const rooms=route.match(/^\/pages\/([^/]+)\/shared-rooms$/);
  if(method==="GET" && rooms)return reply(await realtime.list(ctx,rooms[1]));
  if(method==="POST" && route==="/shared-rooms")return reply(await realtime.create(ctx,body),201);
  const shared=route.match(/^\/shared-rooms\/([^/]+)\/(join|sync|leave|submit)$/);
  if(method==="POST" && shared) {
    const operation=shared[2] as "join"|"sync"|"leave"|"submit";
    return reply(await realtime[operation](ctx,shared[1],body));
  }

  if (method === "GET") {
    const properties=route.match(/^\/pages\/([^/]+)\/properties$/);if(properties)return reply(await new DocumentPropertiesService(service).read(ctx,properties[1]));
    const receipt=route.match(/^\/bulk\/([^/]+)$/);if(receipt)return reply(await new BulkDocumentService(service,jobs).read(ctx,receipt[1]));
    if (route === "/draft-disclosures") return reply(await service.manualDisclosures.list(ctx,Object.fromEntries(input.query??[])));
    if (route === "/drafts") return reply(await service.drafts(ctx));
    if (route === "/templates") return reply(await service.templates(ctx));
    if (route === "/notifications")
      return reply(await service.notifications(ctx));
    if (route === "/trash") return reply(await service.trash(ctx));
    if (route === "/preferences") return reply(await service.preferences(ctx));
    const page = route.match(/^\/pages\/([^/]+)(?:\/(comments|navigation))?$/);
    if (page)
      return reply(
        page[2] === "navigation"
          ? await service.navigation(ctx, page[1])
          : page[2]
            ? await service.comments(ctx, page[1])
            : await service.document(ctx, page[1],{recordVisit:z.array(z.enum(["0","1"])).max(1).parse(input.query?.getAll("visit")??[])[0]!=="0"}),
      );
  }
  if (method !== "POST") return false;
  const properties=route.match(/^\/pages\/([^/]+)\/properties$/);if(properties)return reply(await new DocumentPropertiesService(service).propose(ctx,properties[1],body),201);
  if (route === "/bulk/preview") {
    const legacy=await service.bulkPreview(ctx,body);
    if(jobs && ctx.authorization?.sessionId && !ctx.credentialId) {
      const durable=await new BulkDocumentService(service,jobs).preview(ctx,body);
      return reply({...durable,token:legacy.token});
    }
    return reply(legacy);
  }
  if (route === "/bulk/apply") {
    if(body && typeof body === "object" && "token" in body && !("previewToken" in body) && !("mutationId" in body)) return reply(await service.bulkApply(ctx,body));
    return reply(await new BulkDocumentService(service,jobs).execute(ctx,body),202);
  }

  if (route === "/links/search")
    return reply(await service.linkSearch(ctx, body));
  if (route === "/drafts")
    return reply(await service.saveDraft(ctx, body), 201);
  if (route === "/templates")
    return reply(await service.saveTemplate(ctx, body), 201);
  if (route === "/preferences")
    return reply(await service.preferences(ctx, body));
  if (route === "/access-requests") {
    const d = z
      .object({
        resourceId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        reason: z.string().trim().min(1).max(2000),
      })
      .strict()
      .parse(body);
    return reply(await service.requestAccess(ctx, d.resourceId, d.reason), 202);
  }
  const manualDraft = route.match(/^\/drafts\/([^/]+)\/(disclosure|submit-new)$/);
  if (manualDraft) return reply(manualDraft[2] === "disclosure" ? await service.manualDisclosures.request(ctx, manualDraft[1], body) : await service.submitNewDraft(ctx, manualDraft[1], body), 201);
  const decision = route.match(/^\/draft-disclosures\/([^/]+)\/decision$/);
  if (decision) return reply(await service.manualDisclosures.decide(ctx, decision[1], body));
  const draft = route.match(/^\/drafts\/([^/]+)\/(submit|delete)$/);
  if (draft) {
    if (draft[2] === "submit") {
      const d = z
        .object({
          expectedRevision: z.number().int().positive(),
          reason: z.string().trim().min(1).max(2000),
        })
        .strict()
        .parse(body);
      return reply(
        await service.submitDraft(ctx, draft[1], d.expectedRevision, d.reason),
        201,
      );
    }
    const d = z
      .object({ expectedRevision: z.number().int().positive() })
      .strict()
      .parse(body);
    return reply(await service.deleteDraft(ctx, draft[1], d.expectedRevision));
  }
  const page = route.match(
    /^\/pages\/([^/]+)\/(edit|restore|state|comments|subscribe|favorite)$/,
  );
  if (page) {
    if (page[2] === "edit")
      return reply(await service.proposeEdit(ctx, page[1], body), 201);
    if (page[2] === "state") {
      if(body && typeof body === "object" && "tags" in body) return reply({code:"METADATA_REVIEW_REQUIRED",message:"태그는 문서 속성 검토 요청으로 변경하세요.",reviewPath:`/workflows/pages/${page[1]}/properties`},409);
      return reply(await service.setDocumentState(ctx,page[1],body));
    }
    if (page[2] === "comments")
      return reply(await service.addComment(ctx, page[1], body), 201);
    if (page[2] === "restore") {
      const d = z
        .object({
          version: z.number().int().positive(),
          baseVersion: z.number().int().positive(),
          reason: z.string().trim().min(1).max(2000),
        })
        .strict()
        .parse(body);
      return reply(
        await service.proposeRestore(
          ctx,
          page[1],
          d.version,
          d.baseVersion,
          d.reason,
        ),
        201,
      );
    }
    const d = z.object({ enabled: z.boolean() }).strict().parse(body);
    return reply(
      page[2] === "favorite"
        ? await service.favorite(ctx, page[1], d.enabled)
        : await service.subscribe(ctx, page[1], d.enabled),
    );
  }
  const comment = route.match(/^\/comments\/([^/]+)\/(edit|delete|resolve)$/);
  if (comment) {
    if (comment[2] === "resolve") {
      const d = z.object({ resolved: z.boolean() }).strict().parse(body);
      return reply(await service.resolveComment(ctx, comment[1], d.resolved));
    }
    if (comment[2] === "edit") {
      const d = z
        .object({
          expectedRevision: z.number().int().positive(),
          content: z.string().trim().min(1).max(20000),
        })
        .strict()
        .parse(body);
      return reply(
        await service.editComment(
          ctx,
          comment[1],
          d.expectedRevision,
          d.content,
        ),
      );
    }
    const d = z
      .object({ expectedRevision: z.number().int().positive() })
      .strict()
      .parse(body);
    return reply(
      await service.deleteComment(ctx, comment[1], d.expectedRevision),
    );
  }
  const notification = route.match(/^\/notifications\/([^/]+)\/read$/);
  if (notification) {
    empty();
    return reply(await service.readNotification(ctx, notification[1]));
  }
  const source = route.match(/^\/sources\/([^/]+)\/(correct|withdraw)$/);
  if (source) {
    if (source[2] === "correct")
      return reply(await service.correctSource(ctx, source[1], body), 201);
    const d = z
      .object({ reason: z.string().trim().min(1).max(2000) })
      .strict()
      .parse(body);
    return reply(await service.withdrawSource(ctx, source[1], d.reason));
  }
  const batch = route.match(/^\/changesets\/([^/]+)\/withdraw$/);
  if (batch) {
    const d = z
      .object({
        hash: z.string().regex(/^[a-f0-9]{64}$/),
        reason: z.string().trim().min(1).max(2000),
      })
      .strict()
      .parse(body);
    return reply(
      await service.withdrawChangeset(ctx, batch[1], d.hash, d.reason),
    );
  }
  return false;
}
