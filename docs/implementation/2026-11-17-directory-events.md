# Task 18 — Signed directory events (IAM-007)

Additive migration **158**. No UI change, external deployment, actual company IdP connection or policy activation is included.

## Design and product effect

A server-configured Ed25519 event authority supplies ordered, complete per-subject state to the existing canonical identity and group projection. This implements automatic human creation, profile/group updates and disable for IAM-007 without a new service, queue, database or broad SCIM surface. It retains the first-release one-node/App1/DB1 topology. Full SCIM is a valid future provider adapter; the selected bounded event protocol reuses existing Node crypto, HTTP, PostgreSQL transactions and operational recovery.

North Star: this strengthens current-authority checking across Ingest → Query → Lint, feedback, human reads and delegated execution. Existing knowledge/source bodies and provenance are unchanged. A revoked identity cannot keep an old token, session, directory proof or sponsored execution credential to access those bodies. No knowledge-quality or downstream agent-performance gain is claimed; those require the unchanged evaluation contract and controlled experiments.

The protocol is a project-specific signed envelope, **not SCIM or an RFC 8417 SET implementation**. Primary references checked for implementation: [Node 24 crypto verify/sign](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback) (Ed25519 uses `null` algorithm), [RFC 8417 security events](https://www.rfc-editor.org/rfc/rfc8417.html) (issuer/subject/event identity and security considerations). No provider-supplied URL is fetched.

## Operator configuration and HTTP contract

Default: `AKH_DIRECTORY_EVENT_AUTHORITIES` is absent/`[]`; there is no inbound event authority. A trusted operator supplies an array with these exact fields:

```json
[{
  "key": "directory-primary",
  "issuer": "https://directory.example/tenant",
  "providerId": "approved-directory",
  "workspaceId": "existing-space",
  "namespaceId": "existing-team",
  "publicKey": "<Ed25519 public SPKI PEM>",
  "admissionGroup": "opaque-admitted-group-id",
  "groups": [{"externalGroupId":"opaque-writers-group-id","groupId":"existing-product-group"}]
}]
```

The issuer must use HTTPS. Keys, identity realm, namespace, admission group and mappings come only from this process configuration. At most 20 connections and 100 mapped groups per connection are accepted. Product groups must currently belong to the configured namespace. Active Admin grants on an automatic group are rejected at activation/event time and excluded during every group projection. Neither Owner nor Admin is inferred from upstream groups. Ordinary explicit manual grants remain independent.

An authenticated human **current Owner in the exact namespace** activates the configured key with normal browser Origin/CSRF and session validation:

- `PUT /api/v1/identity/directory-events/directory-primary`: `{"expectedRevision":0,"active":true}`. Later changes require the current revision. A current owner can deactivate even after group mappings become invalid. Deactivation revokes all managed actor and sponsored credentials and sessions, removes event group contributions and fences admission until explicit reactivation.
- `GET /api/v1/identity/directory-events/directory-primary?offset=0`: connection revision, last stream sequence, active/recovery flags and 25 receipts. Offset is bounded to 100000. No subject, event body, signature, token or key is returned. A stale session, service credential, another namespace's Owner or a non-Owner cannot configure/inspect it.
- `POST /api/v1/directory-events/directory-primary`: signed provider ingress. It accepts exactly `application/json`; browser Origin/cookie and bearer credentials are rejected. Native signature verification is its authentication. Existing runtime admission/shutdown/schema gates apply.

A provider builds a strict JSON event:

```json
{"version":1,"connectionId":"directory-primary","issuer":"https://directory.example/tenant","providerId":"approved-directory","namespaceId":"existing-team","eventId":"provider-event-1","sequence":1,"issuedAt":"2026-11-17T00:00:00.000Z","subject":"stable-opaque-subject","active":true,"groups":["opaque-admitted-group-id","opaque-writers-group-id"],"displayName":"Synthetic example"}
```

Replace the example timestamp with the actual issue time. `displayName` is optional. `subject` is the canonical issuer-scoped external identity; a client principal ID, role, email-linking instruction, key or arbitrary mapping field fails strict validation. The server derives the same SHA-256 issuer + NUL + subject ID used by native OIDC login. An existing different identity, unbound principal, service principal or connection binding conflicts instead of being adopted.

Encode the exact UTF-8 event bytes as unpadded base64url `payload`. Sign the UTF-8 bytes of `akh-directory-event-v1\n` followed by that payload with Ed25519. POST `{"payload":"…","signature":"<unpadded base64url signature>"}`. No canonical-JSON transformation occurs. Envelope limit: 32768 bytes; decoded event: 16384 bytes; subject/group values: 256 characters; 1000 incoming groups. Unknown upstream groups are ignored, not converted to product groups.

## Ordering, identity, revocation and retry

- One durable contiguous stream per connection, starting at sequence 1. The next event must equal `last_sequence + 1`. A gap, lower sequence, tie or conflicting event-ID body returns an explicit rejection and cannot mutate identity/grants. Deliver missing events in order; there is no skip/reset endpoint. Event ID and digest are retained, and parallel/restarted duplicate delivery returns `202 duplicate` without another account/effect.
- Issue time must be within five minutes, with at most five seconds future skew against DB time. Provider delivery must be synchronized and timely. An already applied exact duplicate may be acknowledged after that window because it has no effect. Failed stale events must be replaced by a newly signed event with a new ID at the still-next sequence; event-ID bodies are immutable.
- A first admission requires an enabled upstream account and the configured admission group. Losing that group after admission revokes the subject and advances the stream. A first negative event requires an existing active canonical membership in this connection’s namespace. New admission creates only a human principal and team **member**, preserving existing direct roles/revocations. Newer legitimate active events can reenable event-disabled principals, but cannot restore revoked tokens/sessions or clear independent manual group/principal/team fences. Reactivation of a previously independently managed inactive membership is not inferred.
- Every mapped group gets an explicit true/false edge, even if the canonical membership never existed. Event removals override UserInfo projection. The `GroupProof` WeakSet trust boundary remains; proofs started before the latest event cannot be reused after disable/re-enable. Every event clears old proof edges; fresh proofs cannot reverse event-managed group tombstones. Independently approved manual memberships remain effective when the same group loses an automatic contribution. An explicit manual deny applies across both sources and survives future upstream adds.
- Disable and group removal atomically retire all actor sessions, canonical scoped credentials, API keys, device grants, runtime execution grants and sponsored service credentials/execution grants before acknowledgement. Cached directory status is removed. Re-enabling a principal requires issuing new credentials; old queued jobs remain revoked and final authorization still checks current policy/lineage.
- Last Owner disable is **held**, not reported as a successful canonical deletion: HTTP 409, `status=rejected`, `code=LAST_OWNER`. It deliberately advances the stream and commits a durable disabled-event fence plus credential/session revocations while preserving canonical active Owner/principal rows for ownership resolution. Login, sessions, effective access and sponsored execution honor the fence. Replay cannot undo it. An independently current Owner must resolve/reapprove connection ownership before a newer authorized event can progress; a fenced sole Owner cannot self-approve. Use the existing authorized ownership/recovery process, not a role inferred from the directory.
- Other effect failures roll back all identity/group/revocation changes to a savepoint, persist a rejection receipt and leave the sequence unchanged. `DIRECTORY_EVENT_UNAVAILABLE` returns 503. Repair the cause and resend the identical signed event within its freshness window. There is no provider body in receipts or logs. Connection configuration/Owner/group policy are rechecked at the transaction boundary.

All application event transactions use the existing global mutation gate followed by directory serialization before identity/session/workspace rows. No network fetch occurs inside a write transaction. The auth refresh lock-order regression remains green.

## Retention, erasure and recovery

The four new tables are authority metadata: `identity_event_connections`, `identity_event_subjects`, `identity_event_memberships`, `identity_event_receipts`. The shared exact SQL-visible descriptor in `directory-event-controls.ts` freezes columns, types/nullability and rejects content-resource foreign keys. Retention inventory classifies them explicitly; unknown added content columns fail closed. Workspace erasure and signed erasure-ledger replay disable/recovery-block the connection and tombstones while retaining sequence/digests. Legal holds still block erasure. Ordinary retention never deletes anti-replay/deny records.

Restored historical authority is disabled with `recovery_blocked=true`. A historical restore with a verified backup binding also refuses opening a newly configured stream at sequence zero, even if that stream was absent from the snapshot; current-policy release does not reactivate an old event stream. An ordinary configuration update cannot clear that fence. Recovery of that same stream, key rotation, remapping and authority migration need a separately designed current-provider checkpoint procedure; they are intentionally blocked rather than guessing a new initial sequence. At process startup, missing or changed server configuration retires previously active contributions before the listener opens. This is conservative and can require operator resolution.

## Validation and remaining limits

The Bun standard suite and native PostgreSQL identity, OIDC, lock-order and recovery suites cover this adapter. They verify exact signature and configured scope, ordered replay, revocation, scoped first negative events, loss of admission, overlapping last Owner holds, manual group contributions, safe deactivation and historical restore fencing. Include the actual company directory provider, policy mapping and operational acceptance in a separate authorized rollout.
