import {
  randomUUID,
  randomBytes,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import type { Context } from "../service";
import { transaction } from "../database";
import { authorizeActionDb } from "../access/index";
import {
  captureEnvelope,
  fingerprint,
  type InputEnvelope,
} from "../provenance";
import { loadState, audit } from "../repository";
import { siteFeatureDefaults } from "../policy/features";
import { assertProductWritesNotErased } from "../operations/product-erasure";
import { assertDirectoryEventAdmission } from "../identity/directory-event-controls";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const mode = z.enum(["company", "guest", "anonymous"]);
function siteCompanyReaders(): ReadonlySet<string> {
  try {
    const values = z.array(id).max(10_000).parse(JSON.parse(
      process.env.AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON ?? "[]",
    ));
    if (values.length !== new Set(values).size) throw Error();
    return new Set(values);
  } catch {
    throw Error("AUDIENCE_COMPANY_CONFIGURATION");
  }
}
const input = z
  .object({
    pageId: id,
    version: z.number().int().positive(),
    mode,
    expiresAt: z.iso.datetime(),
    title: z.string().trim().min(1).max(200),
    text: z.string().trim().min(1).max(20000),
    guestSubject: z.string().min(1).max(200).optional(),
  })
  .strict();
type Mode = z.infer<typeof mode>;
/** Only IsolatedGuestIdentity supplies this scope after checking its separate session. */
export type AudienceContext = Context & { audiencePublicationId?: string };
type Draft = z.infer<typeof input> & {
  recipientId?: string;
  guestIssuer?: string;
};
type Binding = {
  envelope: InputEnvelope;
  policy: unknown;
  sourcePolicies: unknown;
  registrants: Record<string, string>;
  ancestors: unknown;
};
type Attestation = {
  sourceId: string;
  sourceHash: string;
  claimant: string;
  mode: Mode;
  expiresAt: string;
  projectionHash: string;
  policyHash: string;
  hash: string;
  approvedBy?: string;
  approvalHash?: string;
};
type Data = {
  attestations: Attestation[];
  draft: Draft;
  binding: Binding;
  hash: string;
  disclosures: string[];
  reviews: string[];
  tokenHash?: string;
  redeemed?: boolean;
};
type Row = {
  workspace_id: string;
  id: string;
  page_id: string;
  created_by: string;
  mode: Mode;
  status: string;
  expires_at: Date;
  data: Data;
};
const digest = (s: string) => createHash("sha256").update(s).digest();

/** Separate audiences do not participate in effectiveAccess, shares, search or export. */
export class ControlledAudiences {
  private readonly companyReaders = siteCompanyReaders();
  constructor(readonly pool: Pool) {}
  private async human(db: PoolClient, ctx: Context) {
    if (ctx.credentialId || ctx.agent) throw Error("FORBIDDEN");
    const p = (
      await db.query(
        "SELECT issuer,company_reader FROM access_principals WHERE id=$1 AND active AND kind='human' FOR SHARE",
        [ctx.principalId],
      )
    ).rows[0];
    if (
      !p?.issuer ||
      (ctx.authorization && ctx.authorization.verifiedIssuer !== p.issuer)
    )
      throw Error("FORBIDDEN");
    return p;
  }
  private async feature(db: PoolClient, workspace: string, kind: Mode) {
    if (!siteFeatureDefaults()[kind]) throw Error("FEATURE_DISABLED");
    const r = await db.query(
      "SELECT enabled FROM feature_policies WHERE workspace_id=$1 AND feature=$2",
      [workspace, kind],
    );
    if (r.rows[0]?.enabled !== true) throw Error("FEATURE_DISABLED");
  }
  private async run<T>(ctx: Context, fn: (db: PoolClient) => Promise<T>) {
    if (!ctx.authorization || ctx.credentialId || ctx.agent)
      throw Error("UNAUTHENTICATED");
    await ctx.authorization.revalidate();
    const result = await transaction(this.pool, ctx.workspaceId, async (db) => {
      await ctx.authorization!.assertSession(db);
      await this.human(db, ctx);
      return fn(db);
    });
    await ctx.authorization.revalidate();
    // Retain the network revalidation and then recheck every protected output
    // in a final DB-only transaction. A source/approval revoked during UserInfo
    // must not survive into a response.
    await transaction(this.pool, ctx.workspaceId, async (db) => {
      await ctx.authorization!.assertSession(db);
      await this.human(db, ctx);
      const outputs = Array.isArray(result) ? result : [result];
      for (const output of outputs) {
        if (
          !output ||
          typeof output !== "object" ||
          !("id" in output) ||
          typeof output.id !== "string"
        )
          continue;
        const row = await this.get(db, ctx.workspaceId, output.id);
        await this.authorizeProjection(db, ctx, row);
        await this.fresh(db, row);
        if (row.status === "published") await this.approved(db, row);
      }
    });
    return result;
  }
  private async capture(
    db: PoolClient,
    ctx: Context,
    d: Draft,
  ): Promise<Binding> {
    await this.feature(db, ctx.workspaceId, d.mode);
    await assertProductWritesNotErased(db, ctx.workspaceId, d.pageId);
    const access = await authorizeActionDb(db, ctx, "share.manage", {
      kind: "page",
      id: d.pageId,
      version: d.version,
    });
    if (access.space.namespaceKind !== "team") throw Error("FORBIDDEN");
    const state = await loadState(db, ctx.workspaceId),
      p = state.pages.find((p) => p.id === d.pageId);
    if (!p || p.versions.at(-1)?.number !== d.version)
      throw Error("STALE_VERSION");
    // Include every parent and its entire model/source ancestry, not just parent ACLs.
    const parents = (
      await db.query(
        "SELECT page_id,parent_id,state,revision FROM workflow_document_state WHERE workspace_id=$1 ORDER BY page_id",
        [ctx.workspaceId],
      )
    ).rows;
    const pageIds = new Set([d.pageId]);
    let envelope: InputEnvelope;
    for (;;) {
      envelope = await captureEnvelope(db, ctx, state, [...pageIds]);
      const before = pageIds.size;
      for (const pageId of envelope.pageIds) {
        pageIds.add(pageId);
        const parent = parents.find((r) => r.page_id === pageId)?.parent_id;
        if (parent) pageIds.add(parent);
      }
      if (pageIds.size > 100) throw Error("AUDIENCE_BOUND");
      if (before === pageIds.size) break;
    }
    if (!envelope.sourceIds.length || envelope.sourceIds.length > 100)
      throw Error("SOURCE_DISCLOSURE_REQUIRED");
    const registrants: Record<string, string> = Object.create(null),
      policies = [];
    for (const sourceId of envelope.sourceIds) {
      const source = state.sources.find((s) => s.id === sourceId)!;
      // Unknown/private source scope, staged private imports and missing original authority fail closed.
      if (
        !["team", "company"].includes(source.scope) ||
        "importId" in source ||
        "importRunId" in source
      )
        throw Error("SOURCE_DISCLOSURE_REQUIRED");
      const policy = (
        await db.query(
          "SELECT source_id,export_allowed,revision FROM access_source_policy WHERE workspace_id=$1 AND source_id=$2",
          [ctx.workspaceId, sourceId],
        )
      ).rows[0];
      if (!policy?.export_allowed) throw Error("SOURCE_DISCLOSURE_REQUIRED");
      const registrations = await db.query(
        "SELECT DISTINCT principal_id FROM audit WHERE workspace_id=$1 AND operation='source.register' AND resource_id=$2",
        [ctx.workspaceId, sourceId],
      );
      if (registrations.rowCount !== 1)
        throw Error("SOURCE_DISCLOSURE_REQUIRED");
      const claimant = registrations.rows[0].principal_id;
      const claimantCtx = {
        workspaceId: ctx.workspaceId,
        principalId: claimant,
      };
      await this.human(db, claimantCtx);
      await authorizeActionDb(db, claimantCtx, "knowledge.read", {
        kind: "source",
        id: sourceId,
      });
      registrants[sourceId] = claimant;
      policies.push(policy);
    }
    const space = (
      await db.query(
        "SELECT namespace_id,policy_version,minimum_approvals FROM access_spaces WHERE workspace_id=$1 AND active",
        [ctx.workspaceId],
      )
    ).rows[0];
    const rules = (
      await db.query(
        "SELECT document_type,minimum_approvals,reviewer_ids FROM access_review_rules WHERE workspace_id=$1 ORDER BY document_type",
        [ctx.workspaceId],
      )
    ).rows;
    const features = (
      await db.query(
        "SELECT feature,enabled,revision FROM feature_policies WHERE workspace_id=$1 AND feature=ANY($2::text[]) ORDER BY feature",
        [ctx.workspaceId, [d.mode, "sharing"]],
      )
    ).rows;
    if (
      !siteFeatureDefaults().sharing ||
      features.some((r) => r.enabled === false)
    )
      throw Error("FEATURE_DISABLED");
    return {
      envelope,
      registrants,
      sourcePolicies: policies,
      policy: { space, rules, features },
      ancestors: parents.filter((r) => pageIds.has(r.page_id)),
    };
  }
  private async get(
    db: PoolClient,
    workspace: string,
    publicationId: string,
  ): Promise<Row> {
    const r = (
      await db.query(
        "SELECT * FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2 AND expires_at>clock_timestamp()",
        [workspace, id.parse(publicationId)],
      )
    ).rows[0];
    if (
      !r ||
      r.status === "revoked" ||
      r.expires_at.getTime() !== new Date(r.data.draft?.expiresAt).getTime()
    )
      throw Error("NOT_FOUND");
    return r;
  }
  private dto(r: Row) {
    return {
      id: r.id,
      hash: r.data.hash,
      mode: r.mode,
      status: r.status,
      expiresAt: r.expires_at.toISOString(),
      pageId: r.page_id,
      version: r.data.draft.version,
      title: r.data.draft.title,
      text: r.data.draft.text,
      recipientId: r.data.draft.recipientId ?? null,
      guestIssuer: r.data.draft.guestIssuer ?? null,
      guestSubject: r.data.draft.guestSubject ?? null,
      organizationId: (
        r.data.binding.policy as { space: { namespace_id: string } }
      ).space.namespace_id,
      sourceSnapshots: r.data.binding.envelope.sourceIds.map((sourceId) => ({
        sourceId,
        hash: r.data.binding.envelope.sources[sourceId],
      })),
      sourceIds: r.data.binding.envelope.sourceIds,
      disclosures: r.data.disclosures,
      sourceAuthorizations: (r.data.attestations ?? []).filter(
        (a) => a.approvedBy,
      ).length,
      reviews: r.data.reviews,
    };
  }
  private async fresh(db: PoolClient, r: Row) {
    const creator = { workspaceId: r.workspace_id, principalId: r.created_by };
    await this.human(db, creator);
    const binding = await this.capture(db, creator, r.data.draft);
    if (
      fingerprint(binding) !== fingerprint(r.data.binding) ||
      fingerprint({ draft: r.data.draft, binding }) !== r.data.hash
    )
      throw Error("STALE_VERSION");
  }
  private async qualify(db: PoolClient, r: Row, principalId: string) {
    if (
      principalId === r.created_by ||
      Object.values(r.data.binding.registrants).includes(principalId)
    )
      throw Error("INDEPENDENT_REVIEW_REQUIRED");
    const ctx = { workspaceId: r.workspace_id, principalId };
    await this.human(db, ctx);
    await authorizeActionDb(db, ctx, "changeset.approve", {
      kind: "page",
      id: r.page_id,
      version: r.data.draft.version,
    });
    for (const sourceId of r.data.binding.envelope.sourceIds)
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "source",
        id: sourceId,
      });
    for (const pageId of r.data.binding.envelope.pageIds)
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "page",
        id: pageId,
      });
    if (
      !(
        await db.query(
          "SELECT 1 FROM access_reviewers WHERE workspace_id=$1 AND principal_id=$2",
          [r.workspace_id, principalId],
        )
      ).rowCount
    )
      throw Error("FORBIDDEN");
    const rules = await this.rules(db, r);
    if (rules.some((rule) => !rule.reviewer_ids.includes(principalId)))
      throw Error("FORBIDDEN");
  }
  private async authorizeProjection(db: PoolClient, ctx: Context, r: Row) {
    const page = { kind: "page" as const, id: r.page_id };
    if (r.created_by !== ctx.principalId &&
      !Object.values(r.data.binding.registrants).includes(ctx.principalId)
    ) {
      try {
        await authorizeActionDb(db, ctx, "share.manage", page);
      } catch (error) {
        if (!(error instanceof Error) || !["FORBIDDEN","NOT_FOUND"].includes(error.message))
          throw error;
        try {
          await this.qualify(db, r, ctx.principalId);
        } catch (denied) {
          if (denied instanceof Error && ["FORBIDDEN","NOT_FOUND","INDEPENDENT_REVIEW_REQUIRED"].includes(denied.message))
            throw Error("NOT_FOUND");
          throw denied;
        }
      }
    }
    await this.authorizeProjectionInputs(db, ctx, r);
  }
  private async authorizeProjectionInputs(db: PoolClient, ctx: Context, r: Row) {
    for (const id of r.data.binding.envelope.pageIds)
      await authorizeActionDb(db,ctx,"knowledge.read",{kind:"page",id});
    for (const id of r.data.binding.envelope.sourceIds)
      await authorizeActionDb(db,ctx,"knowledge.read",{kind:"source",id});
  }
  private async rules(db: PoolClient, r: Row) {
    return (
      await db.query(
        "SELECT minimum_approvals,reviewer_ids FROM access_review_rules WHERE workspace_id=$1 AND document_type IN (SELECT data->>'category' FROM pages WHERE workspace_id=$1 AND id=ANY($2::text[]) UNION SELECT 'official-standard' FROM pages WHERE workspace_id=$1 AND id=ANY($2::text[]) AND data->>'status'='공식 기준')",
        [r.workspace_id, r.data.binding.envelope.pageIds],
      )
    ).rows;
  }
  private claim(r: Row, sourceId: string, claimant: string) {
    const payload = {
      sourceId,
      sourceHash: r.data.binding.envelope.sources[sourceId],
      claimant,
      mode: r.mode,
      expiresAt: r.data.draft.expiresAt,
      projectionHash: r.data.hash,
      policyHash: fingerprint(r.data.binding.sourcePolicies),
    };
    return { ...payload, hash: fingerprint(payload) };
  }
  private async disclosureAuthority(
    db: PoolClient,
    r: Row,
    principalId: string,
  ) {
    if (
      principalId === r.created_by ||
      Object.values(r.data.binding.registrants).includes(principalId)
    )
      throw Error("INDEPENDENT_REVIEW_REQUIRED");
    const ctx = { workspaceId: r.workspace_id, principalId };
    await this.human(db, ctx);
    const access = await authorizeActionDb(db, ctx, "share.manage", {
      kind: "page",
      id: r.page_id,
      version: r.data.draft.version,
    });
    if (!access.space.owner || access.space.namespaceKind !== "team")
      throw Error("SOURCE_DISCLOSURE_REQUIRED");
    for (const pageId of r.data.binding.envelope.pageIds)
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "page",
        id: pageId,
      });
    for (const sourceId of r.data.binding.envelope.sourceIds)
      await authorizeActionDb(db, ctx, "knowledge.read", {
        kind: "source",
        id: sourceId,
      });
  }
  private async authorizedSources(db: PoolClient, r: Row) {
    for (const sourceId of r.data.binding.envelope.sourceIds) {
      const claimant = r.data.binding.registrants[sourceId],
        expected = this.claim(r, sourceId, claimant);
      const claim = (r.data.attestations ?? []).find(
        (a) => a.sourceId === sourceId,
      );
      if (
        !claim ||
        !claim.approvedBy ||
        Object.entries(expected).some(
          ([key, value]) => claim[key as keyof Attestation] !== value,
        )
      )
        throw Error("SOURCE_DISCLOSURE_REQUIRED");
      if (
        claim.approvalHash !==
        fingerprint({
          claimHash: expected.hash,
          approvedBy: claim.approvedBy,
          policy: r.data.binding.policy,
        })
      )
        throw Error("SOURCE_DISCLOSURE_REQUIRED");
      await this.disclosureAuthority(db, r, claim.approvedBy);
    }
  }
  async authorizeDisclosure(ctx: Context, publicationId: string, hash: string) {
    return this.run(ctx, async (db) => {
      const r = await this.get(db, ctx.workspaceId, publicationId);
      if (r.status !== "draft" || r.data.hash !== hash)
        throw Error("STALE_VERSION");
      await this.fresh(db, r);
      await this.disclosureAuthority(db, r, ctx.principalId);
      for (const sourceId of r.data.binding.envelope.sourceIds) {
        const expected = this.claim(
            r,
            sourceId,
            r.data.binding.registrants[sourceId],
          ),
          claim = (r.data.attestations ?? []).find(
            (a) => a.sourceId === sourceId,
          );
        if (
          !claim ||
          Object.entries(expected).some(
            ([key, value]) => claim[key as keyof Attestation] !== value,
          )
        )
          throw Error("SOURCE_DISCLOSURE_REQUIRED");
        claim.approvedBy = ctx.principalId;
        claim.approvalHash = fingerprint({
          claimHash: claim.hash,
          approvedBy: ctx.principalId,
          policy: r.data.binding.policy,
        });
      }
      await db.query(
        "UPDATE workflow_audience_publications SET data=$3 WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, r.id, r.data],
      );
      await audit(db, ctx, "audience.source-authority", r.id);
      return this.dto(r);
    });
  }
  private async approved(db: PoolClient, r: Row) {
    await this.fresh(db, r);
    await this.authorizedSources(db, r);
    if (
      Object.values(r.data.binding.registrants).some(
        (owner) => !r.data.disclosures.includes(owner),
      )
    )
      throw Error("SOURCE_DISCLOSURE_REQUIRED");
    const minimum = (
      await db.query(
        "SELECT minimum_approvals FROM access_spaces WHERE workspace_id=$1",
        [r.workspace_id],
      )
    ).rows[0].minimum_approvals;
    if (
      r.data.reviews.length <
      Math.max(
        1,
        minimum,
        ...(await this.rules(db, r)).map((x) => x.minimum_approvals),
      )
    )
      throw Error("INDEPENDENT_REVIEW_REQUIRED");
    for (const reviewer of r.data.reviews) await this.qualify(db, r, reviewer);
  }
  async create(ctx: Context, raw: unknown) {
    // Feature check precedes detailed input validation to keep every disabled mode closed.
    const requested = mode.parse((raw as { mode?: unknown })?.mode);
    return this.run(ctx, async (db) => {
      await this.feature(db, ctx.workspaceId, requested);
      const d: Draft = input.parse(raw);
      const now = (await db.query("SELECT clock_timestamp() AS now")).rows[0]
        .now as Date;
      if (
        new Date(d.expiresAt) <= now ||
        new Date(d.expiresAt).getTime() - now.getTime() > 7 * 86400000 ||
        (d.mode === "guest") !== !!d.guestSubject
      )
        throw Error("VALIDATION_FAILED");
      if (d.mode === "guest") {
        d.guestIssuer = ctx.authorization!.verifiedIssuer!;
        d.recipientId = digest(d.guestIssuer + "\0" + d.guestSubject).toString(
          "hex",
        );
      }
      const binding = await this.capture(db, ctx, d),
        hash = fingerprint({ draft: d, binding }),
        publicationId = randomUUID();
      const data: Data = {
        attestations: [],
        draft: d,
        binding,
        hash,
        disclosures: [],
        reviews: [],
      };
      await db.query(
        "INSERT INTO workflow_audience_publications(workspace_id,id,page_id,created_by,mode,expires_at,data) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          ctx.workspaceId,
          publicationId,
          d.pageId,
          ctx.principalId,
          d.mode,
          d.expiresAt,
          data,
        ],
      );
      await audit(db, ctx, "audience.preview", publicationId);
      return this.dto(await this.get(db, ctx.workspaceId, publicationId));
    });
  }
  async inspect(ctx: Context, publicationId: string) {
    return this.run(ctx, async (db) => {
      const r = await this.get(db, ctx.workspaceId, publicationId);
      await this.authorizeProjection(db, ctx, r);
      await this.fresh(db, r);
      return this.dto(r);
    });
  }
  async list(ctx: Context) {
    return this.run(ctx, async (db) => {
      await authorizeActionDb(db, ctx, "share.manage");
      const rows = (
        await db.query(
          "SELECT id FROM workflow_audience_publications WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 50",
          [ctx.workspaceId],
        )
      ).rows;
      const result = [];
      for (const row of rows)
        try {
          const r = await this.get(db, ctx.workspaceId, row.id);
          await this.authorizeProjection(db, ctx, r);
          await this.fresh(db, r);
          result.push(this.dto(r));
        } catch {
          /* No stale/unauthorized metadata. */
        }
      return result;
    });
  }
  private async change(
    ctx: Context,
    publicationId: string,
    hash: string,
    operation: "disclose" | "review",
  ) {
    return this.run(ctx, async (db) => {
      const r = await this.get(db, ctx.workspaceId, publicationId);
      if (hash !== r.data.hash) throw Error("STALE_VERSION");
      await this.fresh(db, r);
      if (operation === "disclose") {
        if (
          r.status !== "draft" ||
          !Object.values(r.data.binding.registrants).includes(ctx.principalId)
        )
          throw Error("FORBIDDEN");
        // An explicit human attestation on this exact projection/audience, independent of export configuration.
        for (const sourceId of r.data.binding.envelope.sourceIds)
          await authorizeActionDb(db, ctx, "knowledge.read", {
            kind: "source",
            id: sourceId,
          });
        for (const pageId of r.data.binding.envelope.pageIds)
          await authorizeActionDb(db, ctx, "knowledge.read", {
            kind: "page",
            id: pageId,
          });
        r.data.disclosures = [
          ...new Set([...r.data.disclosures, ctx.principalId]),
        ];
        r.data.attestations ??= [];
        for (const sourceId of r.data.binding.envelope.sourceIds)
          if (r.data.binding.registrants[sourceId] === ctx.principalId) {
            r.data.attestations = r.data.attestations.filter(
              (a) => a.sourceId !== sourceId,
            );
            r.data.attestations.push(this.claim(r, sourceId, ctx.principalId));
          }
        r.data.reviews = [];
      } else {
        if (r.status !== "draft") throw Error("STALE_VERSION");
        await this.authorizedSources(db, r);
        await this.qualify(db, r, ctx.principalId);
        if (
          Object.values(r.data.binding.registrants).some(
            (owner) => !r.data.disclosures.includes(owner),
          )
        )
          throw Error("SOURCE_DISCLOSURE_REQUIRED");
        r.data.reviews = [...new Set([...r.data.reviews, ctx.principalId])];
      }
      await db.query(
        "UPDATE workflow_audience_publications SET data=$3,status=$4 WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, r.id, r.data, r.status],
      );
      await audit(db, ctx, "audience." + operation, r.id);
      return this.dto(r);
    });
  }
  disclose(ctx: Context, id: string, hash: string) {
    return this.change(ctx, id, hash, "disclose");
  }
  review(ctx: Context, id: string, hash: string) {
    return this.change(ctx, id, hash, "review");
  }
  async publish(ctx: Context, id: string, hash: string) {
    const authorization = ctx.authorization;
    if (!authorization || ctx.credentialId || ctx.agent)
      throw Error("UNAUTHENTICATED");
    const verify = async (db: PoolClient) => {
      await authorization.assertSession(db);
      await this.human(db, ctx);
      const row = await this.get(db, ctx.workspaceId, id);
      if (hash !== row.data.hash) throw Error("STALE_VERSION");
      await authorizeActionDb(db, ctx, "changeset.publish", {
        kind: "page", id: row.page_id, version: row.data.draft.version,
      });
      await this.authorizeProjectionInputs(db, ctx, row);
      await this.approved(db, row);
      return row;
    };
    await authorization.revalidate();
    await transaction(this.pool, ctx.workspaceId, verify);
    await authorization.revalidate();
    return transaction(this.pool, ctx.workspaceId, async (db) => {
      const row = await verify(db);
      if (row.status !== "published") {
        await db.query(
          "UPDATE workflow_audience_publications SET status='published' WHERE workspace_id=$1 AND id=$2",
          [ctx.workspaceId, id],
        );
        await audit(db, ctx, "audience.publish", id);
        row.status = "published";
      }
      return this.dto(row);
    });
  }
  async revoke(ctx: Context, publicationId: string) {
    return this.run(ctx, async (db) => {
      const r = (
        await db.query(
          "SELECT * FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
          [ctx.workspaceId, id.parse(publicationId)],
        )
      ).rows[0] as Row | undefined;
      if (!r) throw Error("NOT_FOUND");
      // Revocation remains possible after expiry, feature-disable and source withdrawal.
      const owner = Object.values(r.data.binding?.registrants ?? {}).includes(
        ctx.principalId,
      );
      if (!owner) await authorizeActionDb(db, ctx, "share.manage");
      await db.query(
        "UPDATE workflow_audience_publications SET status='revoked',data=data-'tokenHash' WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, r.id],
      );
      await db.query(
        "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND publication_id=$2",
        [ctx.workspaceId, r.id],
      );
      await audit(db, ctx, "audience.revoke", r.id);
      return { revoked: true };
    });
  }
  async invitation(ctx: Context, publicationId: string) {
    return this.run(ctx, async (db) => {
      const r = await this.get(db, ctx.workspaceId, publicationId);
      await authorizeActionDb(db, ctx, "share.manage", {
        kind: "page",
        id: r.page_id,
      });
      await this.approved(db, r);
      if (r.mode !== "guest" || r.status !== "published")
        throw Error("NOT_FOUND");
      const token = randomBytes(32).toString("base64url");
      r.data.tokenHash = digest(token).toString("hex");
      r.data.redeemed = false;
      await db.query(
        "UPDATE workflow_audience_publications SET data=$3 WHERE workspace_id=$1 AND id=$2",
        [ctx.workspaceId, r.id, r.data],
      );
      await db.query(
        "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND publication_id=$2",
        [ctx.workspaceId, r.id],
      );
      await audit(db, ctx, "audience.invite", r.id);
      // This is the only response carrying a fresh secret; ordinary operator DTOs never carry it.
      return { id: r.id, invitationFragment: token };
    });
  }
  async guestLoginBinding(
    workspace: string,
    publicationId: string,
    token: string,
  ) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error("NOT_FOUND");
    return transaction(this.pool, workspace, async (db) => {
      const r = await this.get(db, workspace, publicationId);
      await this.approved(db, r);
      if (
        r.mode !== "guest" ||
        r.status !== "published" ||
        r.data.redeemed ||
        !r.data.tokenHash ||
        !timingSafeEqual(digest(token), Buffer.from(r.data.tokenHash, "hex"))
      )
        throw Error("NOT_FOUND");
      return {
        pageId: r.page_id,
        publicationId: r.id,
        recipientId: r.data.draft.recipientId!,
        issuer: r.data.draft.guestIssuer!,
        subject: r.data.draft.guestSubject!,
        invitationHash: r.data.tokenHash,
        publicationHash: r.data.hash,
        envelope: r.data.binding.envelope,
        expiresAt: r.expires_at.toISOString(),
      };
    });
  }
  async assertGuestBindingDb(
    db: PoolClient,
    workspace: string,
    publicationId: string,
    invitationHash: string,
    publicationHash: string,
  ) {
    const r = await this.get(db, workspace, publicationId);
    await this.approved(db, r);
    if (
      r.mode !== "guest" ||
      r.status !== "published" ||
      r.data.redeemed ||
      r.data.tokenHash !== invitationHash ||
      r.data.hash !== publicationHash
    )
      throw Error("NOT_FOUND");
  }
  /** Called only by the isolated OIDC callback after verified issuer/subject/nonce/PKCE. */
  async acceptGuestDb(
    db: PoolClient,
    workspace: string,
    publicationId: string,
    principalId: string,
    invitationHash: string,
    publicationHash: string,
  ) {
    const r = await this.get(db, workspace, publicationId);
    await this.approved(db, r);
    if (
      r.mode !== "guest" ||
      r.status !== "published" ||
      r.data.draft.recipientId !== principalId ||
      r.data.hash !== publicationHash ||
      r.data.redeemed ||
      !r.data.tokenHash ||
      !/^[a-f0-9]{64}$/.test(invitationHash) ||
      !timingSafeEqual(
        Buffer.from(r.data.tokenHash, "hex"),
        Buffer.from(invitationHash, "hex"),
      )
    )
      throw Error("NOT_FOUND");
    r.data.redeemed = true;
    delete r.data.tokenHash;
    await db.query(
      "UPDATE workflow_audience_publications SET data=$3 WHERE workspace_id=$1 AND id=$2",
      [workspace, r.id, r.data],
    );
  }
  /** Router-only metadata selection; never returns content or replaces read's final authorization. */
  async authenticationMode(
    workspace: string,
    publicationId: string,
  ): Promise<Mode> {
    return transaction(this.pool, workspace, async (db) => {
      const row = (
        await db.query(
          "SELECT mode FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2 AND status='published' AND expires_at>clock_timestamp()",
          [workspace, id.parse(publicationId)],
        )
      ).rows[0];
      if (!row) throw Error("NOT_FOUND");
      const selected = mode.parse(row.mode);
      await this.feature(db, workspace, selected);
      return selected;
    });
  }
  async read(workspace: string, publicationId: string, ctx?: AudienceContext) {
    if (ctx) await ctx.authorization?.revalidate();
    const readCurrent = async (db: PoolClient) => {
      const r = await this.get(db, workspace, publicationId);
      await this.approved(db, r);
      if (r.status !== "published") throw Error("NOT_FOUND");
      if (r.mode !== "anonymous") {
        if (!ctx?.authorization || ctx.credentialId || ctx.agent)
          throw Error("UNAUTHENTICATED");
        await ctx.authorization.assertSession(db);
        const principal = await this.human(db, ctx);
        if (r.mode === "guest") {
          if (ctx.audiencePublicationId !== r.id)
            throw Error("UNAUTHENTICATED");
          if (!r.data.redeemed || r.data.draft.recipientId !== ctx.principalId)
            throw Error("NOT_FOUND");
        } else {
          await assertDirectoryEventAdmission(db, ctx.principalId);
          const ownerIssuer = (
            await db.query("SELECT issuer FROM access_principals WHERE id=$1", [
              r.created_by,
            ])
          ).rows[0]?.issuer;
          if (
            (!principal.company_reader && !this.companyReaders.has(ctx.principalId)) ||
            ctx.authorization.verifiedIssuer !== ownerIssuer
          )
            throw Error("NOT_FOUND");
        }
      }
      return {
        title: r.data.draft.title,
        text: r.data.draft.text,
        expiresAt: r.expires_at.toISOString(),
        mode: r.mode,
      };
    };
    await transaction(this.pool, id.parse(workspace), readCurrent);
    if (ctx) await ctx.authorization?.revalidate();
    return transaction(this.pool, id.parse(workspace), readCurrent);
  }
}
