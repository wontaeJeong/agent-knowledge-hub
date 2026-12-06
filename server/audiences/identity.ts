import { assertDirectoryEventAdmission } from "../identity/directory-event-controls";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import * as oidc from "openid-client";
import { cookie, sessionHash, type OidcAuth } from "../runtime/auth";
import { transaction } from "../database";
import { syncIdentity } from "../access/index";
import { identityTransaction } from "../identity/sessions";
import type { AudienceContext, ControlledAudiences } from "./service";
const token = () => randomBytes(32).toString("base64url");

export async function expireAudienceCredentials(pool: Pool) {
  return identityTransaction(pool, async (db) => {
    await db.query(
      `WITH expired AS (
        SELECT workspace_id,id FROM workflow_audience_sessions
        WHERE expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 500
      ) DELETE FROM workflow_audience_sessions s USING expired e
        WHERE s.workspace_id=e.workspace_id AND s.id=e.id`,
    );
  });
}
/** An external verified identity has no access_grant, membership or personal-space bootstrap. */
export class IsolatedGuestIdentity {
  constructor(
    readonly pool: Pool,
    readonly auth: OidcAuth,
    readonly audiences: ControlledAudiences,
    readonly origin: string,
  ) {}
  private cookie(
    res: ServerResponse,
    name: string,
    value: string,
    seconds: number,
  ) {
    res.setHeader(
      "Set-Cookie",
      `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}${this.origin.startsWith("https:") ? "; Secure" : ""}`,
    );
  }
  async login(
    workspace: string,
    publicationId: string,
    invitation: string,
    res: ServerResponse,
  ) {
    const binding = await this.audiences.guestLoginBinding(
      workspace,
      publicationId,
      invitation,
    );
    if (binding.issuer !== this.auth.config.serverMetadata().issuer)
      throw Error("UNAUTHENTICATED");
    const login = token(),
      verifier = oidc.randomPKCECodeVerifier(),
      state = oidc.randomState(),
      nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(this.auth.config, {
      redirect_uri: this.origin + "/auth/audience/callback",
      scope: "openid profile",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
    await transaction(this.pool, workspace, async (db) => {
      await assertDirectoryEventAdmission(db, binding.recipientId);
      await this.audiences.assertGuestBindingDb(
        db,
        workspace,
        publicationId,
        binding.invitationHash,
        binding.publicationHash,
      );
      const counts = await db.query(
        `SELECT count(*)::int AS total, count(*) FILTER (
          WHERE publication_id=$2 AND kind='login'
        )::int AS pending
        FROM workflow_audience_sessions WHERE workspace_id=$1 AND expires_at>clock_timestamp()`,
        [workspace, publicationId],
      );
      if (counts.rows[0].total >= 1000 || counts.rows[0].pending >= 4)
        throw Error("RATE_LIMITED");
      await db.query(
        "INSERT INTO workflow_audience_sessions(workspace_id,id,page_id,publication_id,principal_id,kind,expires_at,data) VALUES($1,$2,$3,$4,$5,'login',LEAST($6::timestamptz,clock_timestamp()+interval '5 minutes'),$7)",
        [
          workspace,
          sessionHash(login),
          binding.pageId,
          publicationId,
          binding.recipientId,
          binding.expiresAt,
          { binding, verifier, state, nonce },
        ],
      );
    });
    // Opaque lookup includes workspace only in the cookie, never token or identity in callback query.
    this.cookie(res, "akh_audience_login", workspace + "." + login, 300);
    return { authorizationUrl: url.href };
  }
  async callback(req: IncomingMessage, res: ServerResponse) {
    const raw = cookie(req, "akh_audience_login"),
      match = raw?.match(/^([a-zA-Z0-9_-]{1,100})\.([A-Za-z0-9_-]{43})$/);
    if (!match) throw Error("UNAUTHENTICATED");
    const row = await transaction(
      this.pool,
      match[1],
      async (db) =>
        (
          await db.query(
            "UPDATE workflow_audience_sessions SET data=jsonb_set(data,'{claimed}','true') WHERE workspace_id=$1 AND id=$2 AND kind='login' AND expires_at>clock_timestamp() AND NOT (data ? 'claimed') RETURNING *",
            [match[1], sessionHash(match[2])],
          )
        ).rows[0],
    );
    if (!row) throw Error("UNAUTHENTICATED");
    const rawSession = token();
    try {
      const { binding, verifier, state, nonce } = row.data;
      const tokens = await oidc.authorizationCodeGrant(
        this.auth.config,
        new URL(req.url!, this.origin),
        {
          pkceCodeVerifier: verifier,
          expectedState: state,
          expectedNonce: nonce,
          idTokenExpected: true,
        },
      );
      const claims = tokens.claims();
      if (
        !claims?.sub ||
        claims.sub !== binding.subject ||
        this.auth.config.serverMetadata().issuer !== binding.issuer
      )
        throw Error("UNAUTHENTICATED");
      await oidc.fetchUserInfo(
        this.auth.config,
        tokens.access_token,
        binding.subject,
      );
      await transaction(this.pool, row.workspace_id, async (db) => {
        // Keep the claimed login visible to directory revocation, invite rotation,
        // and expiry until the same transaction creates the isolated session.
        const claim = await db.query(
          "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND id=$2 AND kind='login' AND expires_at>clock_timestamp() AND data->>'claimed'='true' AND data->>'state'=$3 RETURNING id",
          [row.workspace_id, row.id, state],
        );
        if (!claim.rowCount) throw Error("UNAUTHENTICATED");
        const principalId = await syncIdentity(db, {
          issuer: binding.issuer,
          subject: binding.subject,
        });
        if (principalId !== row.principal_id) throw Error("UNAUTHENTICATED");
        await this.audiences.acceptGuestDb(
          db,
          row.workspace_id,
          row.publication_id,
          principalId,
          binding.invitationHash,
          binding.publicationHash,
        );
        await db.query(
          "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND publication_id=$2 AND kind='login'",
          [row.workspace_id, row.publication_id],
        );
        await db.query(
          "INSERT INTO workflow_audience_sessions(workspace_id,id,page_id,publication_id,principal_id,kind,expires_at,data) VALUES($1,$2,$3,$4,$5,'session',LEAST($6::timestamptz,clock_timestamp()+make_interval(secs=>$7)),$8)",
          [
            row.workspace_id,
            sessionHash(rawSession),
            row.page_id,
            row.publication_id,
            principalId,
            binding.expiresAt,
            Math.min(900, tokens.expires_in ?? 900),
            {
              issuer: binding.issuer,
              subject: binding.subject,
              accessToken: tokens.access_token,
              publicationHash: binding.publicationHash,
              envelope: binding.envelope,
            },
          ],
        );
      });
    } catch (error) {
      // Expiry maintenance remains the fallback if the database is unavailable.
      await transaction(this.pool, row.workspace_id, async (db) => {
        await db.query(
          "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND id=$2 AND kind='login'",
          [row.workspace_id, row.id],
        );
      }).catch(() => {});
      throw error;
    }
    this.cookie(res, "akh_audience_session", rawSession, 900);
    res.writeHead(302, {
      Location: `${this.origin}/?audience=1&space=${encodeURIComponent(row.workspace_id)}&publication=${encodeURIComponent(row.publication_id)}`,
    });
    res.end();
  }
  async logout(
    req: IncomingMessage,
    res: ServerResponse,
    workspace: string,
    publicationId: string,
  ) {
    const raw = cookie(req, "akh_audience_session");
    if (raw && /^[A-Za-z0-9_-]{43}$/.test(raw))
      await transaction(this.pool, workspace, async (db) => {
        await db.query(
          "DELETE FROM workflow_audience_sessions WHERE workspace_id=$1 AND id=$2 AND publication_id=$3 AND kind='session'",
          [workspace, sessionHash(raw), publicationId],
        );
      });
    this.cookie(res, "akh_audience_session", "", 0);
    return { ok: true };
  }
  async authenticate(
    req: IncomingMessage,
    workspace: string,
    publicationId: string,
  ): Promise<AudienceContext | undefined> {
    const raw = cookie(req, "akh_audience_session");
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return undefined;
    const sessionId = sessionHash(raw);
    const get = async (db: Pick<PoolClient, "query">) => {
      const r = (
        await db.query(
          "SELECT s.* FROM workflow_audience_sessions s JOIN access_principals p ON p.id=s.principal_id AND p.active AND p.kind='human' AND p.issuer=s.data->>'issuer' AND p.subject=s.data->>'subject' WHERE s.workspace_id=$1 AND s.id=$2 AND s.publication_id=$3 AND s.kind='session' AND s.expires_at>clock_timestamp() FOR SHARE OF s,p",
          [workspace, sessionId, publicationId],
        )
      ).rows[0];
      if (
        !r ||
        r.data.issuer !== this.auth.config.serverMetadata().issuer ||
        sessionHash(r.data.issuer + "\0" + r.data.subject) !== r.principal_id
      )
        throw Error("UNAUTHENTICATED");
      await assertDirectoryEventAdmission(db, r.principal_id);
      return r;
    };
    let current;
    try {
      current = await get(this.pool);
      await oidc.fetchUserInfo(
        this.auth.config,
        current.data.accessToken,
        current.data.subject,
      );
    } catch {
      throw Error("UNAUTHENTICATED");
    }
    const principalId = current.principal_id;
    return {
      workspaceId: workspace,
      principalId,
      audiencePublicationId: publicationId,
      authorization: {
        verifiedIssuer: current.data.issuer,
        assertSession: async (db) => {
          const r = await get(db);
          if (r.principal_id !== principalId) throw Error("UNAUTHENTICATED");
        },
        revalidate: async () => {
          const r = await get(this.pool);
          if (r.principal_id !== principalId) throw Error("UNAUTHENTICATED");
          await oidc.fetchUserInfo(
            this.auth.config,
            r.data.accessToken,
            r.data.subject,
          );
        },
      },
    };
  }
}
