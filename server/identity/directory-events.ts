import { assertDirectoryEventAdmission } from "./directory-event-controls";
import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Context } from "../service";
import { syncIdentity } from "../access/index";
import { registerPrincipal } from "../access";
import { assertProductWritesNotErased } from "../operations/product-erasure";
import { assertOperationalStartup } from "../operations/recovery";
import { identityEvent, identityTransaction, sessionBinding } from "./sessions";
import { projectDirectoryMemberships } from "./directory";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const opaque = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v));
const authoritySchema = z
  .object({
    key: id,
    issuer: z.url(),
    providerId: opaque,
    workspaceId: id,
    namespaceId: id,
    publicKey: z.string().min(1).max(8192),
    admissionGroup: opaque,
    groups: z
      .array(z.object({ externalGroupId: opaque, groupId: id }).strict())
      .max(100),
  })
  .strict();
export type DirectoryEventAuthority = z.infer<typeof authoritySchema>;
const eventSchema = z
  .object({
    version: z.literal(1),
    connectionId: id,
    issuer: z.url(),
    providerId: opaque,
    namespaceId: id,
    eventId: id,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    issuedAt: z.iso.datetime(),
    subject: opaque,
    active: z.boolean(),
    groups: z.array(opaque).max(1000),
    displayName: z.string().min(1).max(160).optional(),
  })
  .strict();
type Event = z.infer<typeof eventSchema>;
const envelopeSchema = z
  .object({
    payload: z
      .string()
      .min(1)
      .max(22000)
      .regex(/^[A-Za-z0-9_-]+$/),
    signature: z
      .string()
      .length(86)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const publicErrors = new Set([
  "DIRECTORY_CONNECTION_DISABLED",
  "DIRECTORY_CONFIGURATION_CHANGED",
  "DIRECTORY_EVENT_CONFLICT",
  "DIRECTORY_EVENT_SEQUENCE",
  "DIRECTORY_EVENT_STALE",
  "DIRECTORY_ADMISSION_REQUIRED",
  "DIRECTORY_IDENTITY_CONFLICT",
  "DIRECTORY_MANUAL_DENY",
  "DIRECTORY_OWNER_REQUIRED",
  "DIRECTORY_GROUP_POLICY_CHANGED",
  "DIRECTORY_RECOVERY_BLOCKED",
  "UNAUTHENTICATED",
  "LAST_OWNER",
  "ERASURE_PRODUCT_WRITES_FENCED",
]);
/** Server config only. Events never choose a principal, grant, namespace or key. */
export function directoryEventAuthoritiesFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): DirectoryEventAuthority[] {
  return z
    .array(authoritySchema)
    .max(20)
    .parse(JSON.parse(env.AKH_DIRECTORY_EVENT_AUTHORITIES ?? "[]"));
}
export class DirectoryEvents {
  private authorities = new Map<
    string,
    { config: DirectoryEventAuthority; key: KeyObject; hash: string }
  >();
  constructor(
    readonly pool: Pool,
    authorities: readonly DirectoryEventAuthority[],
  ) {
    if (authorities.length > 20)
      throw Error("DIRECTORY_CONFIGURATION_REQUIRED");
    for (const input of authorities) {
      const config = authoritySchema.parse(input),
        url = new URL(config.issuer),
        key = createPublicKey(config.publicKey);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        key.asymmetricKeyType !== "ed25519" ||
        this.authorities.has(config.key) ||
        new Set(config.groups.map((g) => g.groupId)).size !==
          config.groups.length ||
        new Set(config.groups.map((g) => g.externalGroupId)).size !==
          config.groups.length
      )
        throw Error("DIRECTORY_CONFIGURATION_REQUIRED");
      this.authorities.set(config.key, {
        config,
        key,
        hash: digest(JSON.stringify(config)),
      });
    }
  }
  /** Startup only, before the HTTP listener. Removal/key/namespace changes
   * retire cached grants; a new process cannot silently inherit old authority. */
  async reconcileConfiguration() {
    await identityTransaction(this.pool, async (db) => {
      const connections = (
        await db.query(
          "SELECT id,configuration_hash FROM identity_event_connections WHERE active ORDER BY id FOR UPDATE",
        )
      ).rows;
      for (const c of connections) {
        if (this.authorities.get(c.id)?.hash === c.configuration_hash) continue;
        await db.query(
          "UPDATE identity_event_connections SET active=false,revision=revision+1 WHERE id=$1",
          [c.id],
        );
        await db.query(
          "UPDATE identity_event_memberships SET active=false WHERE connection_id=$1",
          [c.id],
        );
        const subjects = (
          await db.query(
            "SELECT principal_id FROM identity_event_subjects WHERE connection_id=$1",
            [c.id],
          )
        ).rows;
        for (const p of subjects) await this.revoke(db, p.principal_id);
      }
      await projectDirectoryMemberships(db);
    });
  }
  private authority(key: string) {
    const a = this.authorities.get(key);
    if (!a) throw Error("NOT_FOUND");
    return a;
  }
  private async owner(
    db: PoolClient,
    principalId: string,
    a: DirectoryEventAuthority,
  ) {
    await assertDirectoryEventAdmission(db, principalId);
    const r = await db.query(
      `SELECT 1 FROM access_team_members m JOIN access_principals p ON p.id=m.principal_id AND p.active AND p.kind='human'
   JOIN access_namespaces n ON n.id=m.team_id AND n.kind='team'
   JOIN access_spaces s ON s.namespace_id=n.id AND s.workspace_id=$3 AND s.active
   WHERE m.team_id=$1 AND m.principal_id=$2 AND m.active AND m.role='owner' FOR SHARE OF m,p,n,s`,
      [a.namespaceId, principalId, a.workspaceId],
    );
    if (!r.rowCount) throw Error("DIRECTORY_OWNER_REQUIRED");
    await assertProductWritesNotErased(db, a.workspaceId, "");
  }
  private async groupPolicy(db: PoolClient, a: DirectoryEventAuthority) {
    const ids = a.groups.map((g) => g.groupId);
    const r = await db.query(
      "SELECT id FROM access_groups WHERE id=ANY($1::text[]) AND team_id=$2 FOR SHARE",
      [ids, a.namespaceId],
    );
    const admin = await db.query(
      "SELECT 1 FROM access_grants WHERE group_id=ANY($1::text[]) AND role='admin' AND NOT revoked AND (expires_at IS NULL OR expires_at>clock_timestamp())",
      [ids],
    );
    if (r.rowCount !== ids.length || admin.rowCount)
      throw Error("DIRECTORY_GROUP_POLICY_CHANGED");
  }
  async configure(ctx: Context, key: string, input: unknown) {
    const b = z
        .object({
          expectedRevision: z.number().int().min(0),
          active: z.boolean(),
        })
        .strict()
        .parse(input),
      a = this.authority(key);
    sessionBinding(ctx);
    if (ctx.credentialId) throw Error("FORBIDDEN");
    return identityTransaction(this.pool, async (db) => {
      await ctx.authorization!.assertSession(db);
      await this.owner(db, ctx.principalId, a.config);
      if (b.active) {
        if ((await db.query(
          "SELECT 1 FROM operations_recovery_releases WHERE id='restore-binding'",
        )).rowCount) throw Error("DIRECTORY_RECOVERY_BLOCKED");
        await this.groupPolicy(db, a.config);
      }
      const old = (
        await db.query(
          "SELECT * FROM identity_event_connections WHERE id=$1 FOR UPDATE",
          [key],
        )
      ).rows[0];
      if ((old?.revision ?? 0) !== b.expectedRevision)
        throw Error("STALE_VERSION");
      if (old?.recovery_blocked) throw Error("DIRECTORY_RECOVERY_BLOCKED");
      // Changing configured authority must never reinterpret an old sequence/subject stream.
      if (old && old.configuration_hash !== a.hash)
        throw Error("DIRECTORY_CONFIGURATION_CHANGED");
      await db.query(
        `INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(id) DO UPDATE SET active=EXCLUDED.active,approved_by=EXCLUDED.approved_by,revision=identity_event_connections.revision+1`,
        [
          key,
          a.config.workspaceId,
          a.config.namespaceId,
          a.hash,
          ctx.principalId,
          b.active,
        ],
      );
      if (!b.active) {
        await db.query(
          "UPDATE identity_event_memberships SET active=false WHERE connection_id=$1",
          [key],
        );
        const subjects = (
          await db.query(
            "SELECT principal_id FROM identity_event_subjects WHERE connection_id=$1",
            [key],
          )
        ).rows;
        for (const p of subjects) await this.revoke(db, p.principal_id);
      }
      await projectDirectoryMemberships(db);
      await identityEvent(
        db,
        ctx.principalId,
        "directory-event.configure",
        key,
        { active: b.active, revision: b.expectedRevision + 1 },
      );
      return { key, active: b.active, revision: b.expectedRevision + 1 };
    });
  }
  async inspect(ctx: Context, key: string, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000)
      throw Error("INVALID_PAGE");
    const a = this.authority(key);
    sessionBinding(ctx);
    if (ctx.credentialId) throw Error("FORBIDDEN");
    return identityTransaction(this.pool, async (db) => {
      await ctx.authorization!.assertSession(db);
      await this.owner(db, ctx.principalId, a.config);
      const c = (
        await db.query(
          "SELECT revision,last_sequence,active,recovery_blocked FROM identity_event_connections WHERE id=$1",
          [key],
        )
      ).rows[0];
      const receipts = (
        await db.query(
          "SELECT event_id,sequence,status,error_code,at FROM identity_event_receipts WHERE connection_id=$1 ORDER BY at DESC,event_id LIMIT 25 OFFSET $2",
          [key, offset],
        )
      ).rows;
      return {
        key,
        connection: c ?? {
          revision: 0,
          last_sequence: "0",
          active: false,
          recovery_blocked: false,
        },
        receipts,
        offset,
        limit: 25,
      };
    });
  }
  private async revoke(db: PoolClient, principal: string) {
    // Retire sponsor-derived service grants too. Independent service identities remain separate.
    const ids = (
      await db.query(
        "SELECT id FROM access_principals WHERE id=$1 OR id IN(SELECT principal_id FROM access_service_accounts WHERE sponsor_id=$1) ORDER BY id",
        [principal],
      )
    ).rows.map((r) => r.id);
    await db.query(
      "SELECT id FROM runtime_sessions WHERE principal_id=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [ids],
    );
    await db.query(
      "UPDATE access_credentials SET revoked=true WHERE principal_id=ANY($1::text[])",
      [ids],
    );
    await db.query(
      "UPDATE runtime_execution_grants SET revoked=true WHERE principal_id=ANY($1::text[]) OR parent_credential_id IN(SELECT id FROM access_credentials WHERE principal_id=ANY($1::text[]))",
      [ids],
    );
    await db.query(
      "UPDATE access_credentials SET revoked=true WHERE id IN(SELECT credential_id FROM runtime_execution_grants WHERE revoked)",
    );
    await db.query(
      "DELETE FROM runtime_sessions WHERE principal_id=ANY($1::text[])",
      [ids],
    );
    // Isolated guests are credentials without product membership. Lifecycle
    // revocation must destroy both pending exchanges and redeemed sessions.
    await db.query(
      "DELETE FROM workflow_audience_sessions WHERE principal_id=ANY($1::text[])",
      [ids],
    );
    await db.query(
      "UPDATE agent_api_keys SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE principal_id=ANY($1::text[])",
      [ids],
    );
    await db.query(
      "UPDATE agent_device_clients SET active=false WHERE principal_id=ANY($1::text[])",
      [ids],
    );
    await db.query(
      "UPDATE agent_device_grants SET status='denied' WHERE client_id IN(SELECT id FROM agent_device_clients WHERE principal_id=ANY($1::text[])) AND status IN('pending','approved')",
      [ids],
    );
    await db.query(
      "DELETE FROM runtime_directory_status WHERE principal_id=ANY($1::text[])",
      [ids],
    );
  }
  private async apply(db: PoolClient, a: DirectoryEventAuthority, e: Event) {
    const principal = digest(a.issuer + "\0" + e.subject);
    const bound = (
      await db.query(
        "SELECT * FROM identity_event_subjects WHERE principal_id=$1 FOR UPDATE",
        [principal],
      )
    ).rows[0];
    if (bound && (bound.connection_id !== a.key || bound.subject !== e.subject))
      throw Error("DIRECTORY_IDENTITY_CONFLICT");
    const active = e.active && e.groups.includes(a.admissionGroup);
    const existing = (
      await db.query(
        "SELECT * FROM access_principals WHERE id=$1 OR (issuer=$2 AND subject=$3) FOR UPDATE",
        [principal, a.issuer, e.subject],
      )
    ).rows;
    if (
      existing.some(
        (p) =>
          p.id !== principal ||
          p.kind !== "human" ||
          p.issuer !== a.issuer ||
          p.subject !== e.subject,
      )
    )
      throw Error("DIRECTORY_IDENTITY_CONFLICT");
    const member = (
      await db.query(
        "SELECT active FROM access_team_members WHERE team_id=$1 AND principal_id=$2",
        [a.namespaceId, principal],
      )
    ).rows[0];
    if (!bound && !active && (!existing.length || !member?.active))
      throw Error("DIRECTORY_ADMISSION_REQUIRED");
    if (active && (
      bound?.manual_disabled ||
      (!bound && existing[0] && !existing[0].active)
    ))
      throw Error("DIRECTORY_MANUAL_DENY");
    let held = false;
    if (!active) {
      const last = await db.query(
        `SELECT 1 FROM access_team_members m WHERE m.principal_id=$1 AND m.active AND m.role='owner' AND NOT EXISTS(
    SELECT 1 FROM access_team_members other JOIN access_principals p ON p.id=other.principal_id AND p.active AND p.kind='human'
    WHERE other.team_id=m.team_id AND other.principal_id<>$1 AND other.active AND other.role='owner'
    AND NOT EXISTS (
      SELECT 1 FROM identity_event_subjects s JOIN identity_event_connections c ON c.id=s.connection_id
      WHERE s.principal_id=p.id AND (NOT s.active OR s.manual_disabled OR NOT c.active OR c.recovery_blocked)
    ))`,
        [principal],
      );
      held = !!last.rowCount;
    }
    await db.query("SELECT set_config('akh.directory_event','on',true)");
    if (!existing.length)
      await syncIdentity(db, { issuer: a.issuer, subject: e.subject });
    else if (active && !existing[0].active && bound?.active !== false)
      throw Error("DIRECTORY_MANUAL_DENY");
    if (!held)
      await db.query("UPDATE access_principals SET active=$2 WHERE id=$1", [
        principal,
        active,
      ]);
    const owns = bound?.owns_membership ?? !member;
    const admitted = active && !bound?.membership_revoked;
    if (!member && admitted)
      await db.query(
        "INSERT INTO access_team_members(team_id,principal_id,role) VALUES($1,$2,'member')",
        [a.namespaceId, principal],
      );
    else if (
      !held &&
      member &&
      (!active || (bound?.active === false && owns && admitted))
    )
      await db.query(
        "UPDATE access_team_members SET active=$3 WHERE team_id=$1 AND principal_id=$2",
        [a.namespaceId, principal, admitted],
      );
    await db.query(
      `INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(principal_id) DO UPDATE SET last_sequence=EXCLUDED.last_sequence,active=EXCLUDED.active`,
      [a.key, principal, e.subject, e.sequence, active, owns],
    );
    const previous = (
      await db.query(
        "SELECT group_id,active FROM identity_event_memberships WHERE principal_id=$1",
        [principal],
      )
    ).rows;
    let removed = !active;
    for (const mapping of a.groups) {
      const active = admitted && e.groups.includes(mapping.externalGroupId);
      if (
        !active &&
        (previous.some((m) => m.group_id === mapping.groupId && m.active) ||
          !bound)
      )
        removed = true;
      await db.query(
        `INSERT INTO identity_event_memberships(connection_id,principal_id,group_id,active) VALUES($1,$2,$3,$4)
    ON CONFLICT(principal_id,group_id) DO UPDATE SET active=EXCLUDED.active WHERE identity_event_memberships.connection_id=EXCLUDED.connection_id`,
        [a.key, principal, mapping.groupId, active],
      );
    }
    if (removed) await this.revoke(db, principal);
    await db.query(
      "DELETE FROM identity_directory_edges WHERE principal_id=$1",
      [principal],
    );
    await db.query(
      "DELETE FROM identity_directory_proofs WHERE principal_id=$1",
      [principal],
    );
    await projectDirectoryMemberships(db, principal);
    if (active && e.displayName)
      await registerPrincipal(db, principal, e.displayName);
    await db.query(
      "UPDATE access_spaces SET policy_version=policy_version+1 WHERE namespace_id=$1",
      [a.namespaceId],
    );
    await db.query("SELECT set_config('akh.directory_event','off',true)");
    await identityEvent(
      db,
      principal,
      held ? "directory-event.disable-held" : "directory-event.apply",
      a.key,
      { eventId: e.eventId, sequence: e.sequence, active },
    );
    return { held };
  }
  async receive(key: string, input: unknown) {
    const a = this.authority(key),
      envelope = envelopeSchema.parse(input);
    const bytes = Buffer.from(envelope.payload, "base64url"),
      signature = Buffer.from(envelope.signature, "base64url");
    if (
      bytes.length > 16384 ||
      bytes.toString("base64url") !== envelope.payload ||
      signature.toString("base64url") !== envelope.signature ||
      !verify(
        null,
        Buffer.from("akh-directory-event-v1\n" + envelope.payload),
        a.key,
        signature,
      )
    )
      throw Error("DIRECTORY_SIGNATURE_INVALID");
    let decoded: unknown;
    try {
      decoded = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      throw Error("VALIDATION_FAILED");
    }
    const e = eventSchema.parse(decoded);
    if (
      e.connectionId !== key ||
      e.issuer !== a.config.issuer ||
      e.providerId !== a.config.providerId ||
      e.namespaceId !== a.config.namespaceId
    )
      throw Error("DIRECTORY_IDENTITY_CONFLICT");
    const hash = digest(envelope.payload);
    // An authentic receipt is committed only with all mutations or an explicit rejection.
    return identityTransaction(this.pool, async (db) => {
      await assertOperationalStartup(db);
      const c = (
        await db.query(
          "SELECT * FROM identity_event_connections WHERE id=$1 FOR UPDATE",
          [key],
        )
      ).rows[0];
      if (!c) throw Error("DIRECTORY_CONNECTION_DISABLED");
      await db.query("SAVEPOINT directory_event_effect");
      try {
        if (c.recovery_blocked) throw Error("DIRECTORY_RECOVERY_BLOCKED");
        if (!c.active) throw Error("DIRECTORY_CONNECTION_DISABLED");
        if (c.configuration_hash !== a.hash)
          throw Error("DIRECTORY_CONFIGURATION_CHANGED");
        const receipt = (
          await db.query(
            "SELECT digest,status,error_code FROM identity_event_receipts WHERE connection_id=$1 AND event_id=$2",
            [key, e.eventId],
          )
        ).rows[0];
        if (receipt && receipt.digest !== hash)
          throw Error("DIRECTORY_EVENT_CONFLICT");
        if (receipt?.status === "applied")
          return {
            status: "duplicate" as const,
            eventId: e.eventId,
            sequence: e.sequence,
          };
        if (
          receipt?.error_code === "LAST_OWNER" &&
          e.sequence <= Number(c.last_sequence)
        )
          return {
            status: "rejected" as const,
            eventId: e.eventId,
            sequence: e.sequence,
            code: "LAST_OWNER",
          };
        await this.owner(db, c.approved_by, a.config);
        await this.groupPolicy(db, a.config);
        if (e.sequence !== Number(c.last_sequence) + 1)
          throw Error("DIRECTORY_EVENT_SEQUENCE");
        const now = (
          await db.query("SELECT clock_timestamp() AS at")
        ).rows[0].at.getTime();
        if (
          Date.parse(e.issuedAt) < now - 300000 ||
          Date.parse(e.issuedAt) > now + 5000
        )
          throw Error("DIRECTORY_EVENT_STALE");
        const { held } = await this.apply(db, a.config, e);
        await db.query(
          "UPDATE identity_event_connections SET last_sequence=$2 WHERE id=$1",
          [key, e.sequence],
        );
        await db.query(
          `INSERT INTO identity_event_receipts(connection_id,event_id,digest,sequence,status,error_code) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(connection_id,event_id) DO UPDATE SET status=EXCLUDED.status,error_code=EXCLUDED.error_code,at=clock_timestamp()`,
          [
            key,
            e.eventId,
            hash,
            e.sequence,
            held ? "rejected" : "applied",
            held ? "LAST_OWNER" : null,
          ],
        );
        if (held)
          return {
            status: "rejected" as const,
            eventId: e.eventId,
            sequence: e.sequence,
            code: "LAST_OWNER",
          };
        return {
          status: "applied" as const,
          eventId: e.eventId,
          sequence: e.sequence,
        };
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT directory_event_effect");
        const code =
          error instanceof Error && publicErrors.has(error.message)
            ? error.message
            : "DIRECTORY_EVENT_UNAVAILABLE";
        await db.query(
          `INSERT INTO identity_event_receipts(connection_id,event_id,digest,sequence,status,error_code) VALUES($1,$2,$3,$4,'rejected',$5) ON CONFLICT(connection_id,event_id) DO NOTHING`,
          [key, e.eventId, hash, e.sequence, code],
        );
        return {
          status: "rejected" as const,
          eventId: e.eventId,
          sequence: e.sequence,
          code,
        };
      }
    });
  }
}
