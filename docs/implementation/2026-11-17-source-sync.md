# Task17 — approved local Git source synchronization

Migration **156** adds three tables for checkpoints, paths and permanent retirement records. Requirements addressed: INT-008, LIF-005/006, ACL-005/007/013/014, COL-009/010, LIF-007, CORE-002/003/007. This is implementation and synthetic execution evidence, not company source, model quality, deployment or 251-requirement acceptance.

## Design and choice

The operator invokes a bounded local Git adapter in the existing App process. A Git repository snapshot supplies actual committed text plus a complete path→group manifest. Process configuration, not repository text or HTTP input, pins repository root/ref/prefixes, source classification, actor identity and group→existing-principal ceilings. No daemon, Pod, remote fetch, token, outbound message or write is introduced. Existing 1-node / 1-App-Pod / 1-DB-Pod release constraints remain.

A remote Git/provider adapter would require approved host/network policy and service credentials; a messenger adapter additionally needs pagination, deletion and group-identity contracts. The local read-only adapter uses the same review/lifecycle boundaries with no invented corporate integration. The app reads a trusted, operator-owned checkout with its existing OS identity. Mount the repository read-only through reviewed site configuration. Its Git metadata must be controlled by the operator and confined to the same volume, including local configuration, refs and objects. Canonical mutations require a currently authenticated, issuer/subject-bound human with existing source-create and lifecycle-manage authority. Machine/delegated credentials cannot activate this manual operator path.

The North Star loop improved is permitted evidence→immutable canonical source→existing-knowledge correction impact→independent review. Content updates create exact commit/ref/path/blob/SHA256 provenance on new immutable sources, preserving old bytes. Existing `RefinementService.sourceCorrectionDb` creates per-page impact requests for old conclusions/claims. The adapter does not call a model, approve, publish, mark evidence verified or assert knowledge quality. Initial new sources are explicit candidates for existing ingest/review/publication. Corrected/deleted old context is withdrawn immediately, so old lineage may no longer be accessible even to the former reviewer: the receipt explicitly returns `withdrawn-context-requires-human-review`, rather than implying automatic correction succeeded. Human remediation must build a currently authorized replacement proposal; it cannot bypass denied old context.

## Operator setup

`AKH_SOURCE_SYNC_BINDINGS_JSON` defaults to `[]` (disabled/unconfigured). On startup bindings are validated and pinned by configuration hash in PostgreSQL. The hash binds normalized absolute configuration and the approved root/`.git` directory device+inode identity. Changed bindings fail with `SOURCE_SYNC_CONFIGURATION_CHANGED`; changing identity or widening ceilings requires a separate reviewed policy/migration procedure, never editing the old hash or deleting the checkpoint. There is no self-service regrant endpoint.

Example shape, with synthetic placeholders only:

```json
[{
  "id": "approved-docs",
  "workspaceId": "existing-workspace-id",
  "principalId": "existing-maintainer-id",
  "issuer": "https://idp.example.invalid",
  "subject": "existing-subject",
  "root": "/srv/approved-git/documents",
  "ref": "refs/heads/main",
  "paths": ["docs/"],
  "aclPath": "knowledge-acl.json",
  "groups": {"staff": ["existing-maintainer-id", "existing-reader-id"]},
  "scope": "team",
  "project": "approved-documents",
  "targetPageId": "existing-topic-id",
  "maxAgeSeconds": 300
}]
```

The repository must be an operator-owned ordinary SHA1 Git repository with a real `.git` directory, mounted read-only at an absolute path. Lexical `/.`, trailing-slash and dot-segment aliases are normalized once before every configuration/repository hash; filesystem symlinks and relative roots remain rejected. Bare/linked worktrees, symlinked root paths, shallow repositories, object alternates and grafts are rejected. There is no network update step in the App: an independently approved operator process can maintain the repository; its credentials and policy are outside this adapter. Server image installs the distribution Git binary at `/usr/bin/git`; the existing system `/usr/bin/perl` provides a fixed descriptor-based `fchdir` launcher.

The committed manifest must contain exactly every selected blob, and no unknown path. Example: `{"docs/design.md":["staff"]}`. Groups may only name process-configured mappings to existing currently authorized principals. An empty group list is a complete withdrawal. The manifest grants no application role, membership, Owner, Admin, source-egress policy or broader source audience. Removed readers are intersected with the original ceiling, current stored grants and signed recovery fences on every later revision. A previously withdrawn path with no groups stays withdrawn while its active siblings synchronize. A subsequent manifest asking to regrant access returns `SOURCE_SYNC_REGRANT_REQUIRED`. If the operator loses source-reader eligibility, the adapter conservatively withdraws the path for all readers and requires independent policy review.

Use the existing browser session cookie, same-origin Origin, CSRF token and selected workspace. Call bodies cannot carry roots, URLs, refs, paths, groups, source IDs, actor IDs or content:

```text
GET  /api/v1/source-sync/approved-docs
POST /api/v1/source-sync/approved-docs/sync   body: {}
```

Inspection returns the current commit and last committed receipt. Sync returns `connectionId`, exact `commit`, DB-clock `syncedAt`, `created`, `withdrawn`, `restricted`, `status`, explicit `reviewState`, `activePaths`, `observedPaths`, `retiredPathsSkipped` and `published:false`. The same POST is the retry action. The connectors feature policy gates the Git synchronization before the snapshot read and again before writing the checkpoint. An authorized operator can still inspect the last receipt. A successful duplicate/restart/current concurrent retry returns `unchanged` and refreshes freshness evidence after a real Git read. Errors are explicit sanitized public codes; inspect keeps the last successful checkpoint. Partial Git read, malformed/unknown ACL, bounds, failed ref ancestry and failed current authorization do not advance it.

When a Git-managed source needs correction, change the upstream document and resynchronize. The generic source correction endpoint returns `SOURCE_SYNC_CORRECTION_REQUIRED` for managed sources. Git content revisions record the existing source-correction event for version lineage. The operator receipt identifies the current replacement and indicates when human review is required. The ordinary refinement inbox requires access to its original context, so a withdrawn input does not grant access to affected old claims or versions. New `created` IDs can be submitted to existing `POST /api/v1/ingest` with explicit source IDs and configured mode, followed by existing independent review/publication. A sync receipt is not that downstream pipeline's success. Existing source/model transmission policies remain default deny. No model supplier, cost or usage is fabricated.

## Safety, freshness and atomicity

- Fixed `spawn` argv and a constant, non-interpolated Perl launcher inherit the approved `.git` directory descriptor, `fchdir` to it and exec only `/usr/bin/git`. There is no shell, caller-supplied program, checkout, hook, filter, submodule command or arbitrary Git option. System/global configuration and inherited Git variables are excluded; replacement objects, hooks, fsmonitor, protocols, prompts and lazy fetch are disabled. Only fixed read-only plumbing executes.
- `rev-parse` pins one commit, `ls-tree -r -t -z --full-tree` enumerates it, and `cat-file -s` checks size before `cat-file blob` reads exact raw object bytes. Working-tree edits are ignored. Symlinks, submodules, traversal/unsafe paths, binary/NUL or invalid UTF8 text and incomplete object reads fail closed. Unicode path support and SHA256 Git repositories remain unsupported.
- Permanently retired paths are filtered after complete tree/ACL-manifest validation and before `cat-file` size/body reads. Only active paths are collected. A captured retirement set is compared again under the final transaction; a newly retired path returns `SOURCE_SYNC_RETIREMENT_CHANGED` with no effects/freshness advance, then a retry excludes it. Receipts explicitly count observed/active/excluded paths instead of implying erased content was processed.
- One snapshot has a 10-second total Git deadline, 2 MiB command-output bound, 1,000 tree entries, 100 selected files, 100,000 bytes per blob and 1,000,000 total blob bytes including manifest. One connection retains at most 100 historical paths / conservatively 1,000 revision references; reaching a bound requires reviewed maintenance. Limits reject rather than silently truncate.
- Authorize before reads, revalidate live OIDC identity after reads, then recheck session/principal/workspace privileges under the standard mutation gate and workspace transaction lock. Canonical registration uses the existing validation/audit implementation extracted as trusted `registerSourceDb`; registration, all restrictions, correction requests, mapping and checkpoint commit atomically. Native rollback tests cover a valid first file followed by an invalid second file.
- Rewritten/backward refs reject by actual Git ancestry. An intervening different checkpoint returns `SOURCE_SYNC_CHECKPOINT_CHANGED`; duplicate concurrent sync does not add sources. Failed reads are never interpreted as an empty repository/deletion.
- Every historical source revision loses removed readers; content correction/deletion withdraws old revisions through canonical lifecycle and ACL, and invalidates affected pending approvals. Existing full ancestry checks thereby deny historical page reads, page/search projection, stored answers, question/model inputs and pinned shares. Tests include actual previously published data, an actual stored answer and an actual share.
- Freshness defaults to 300 seconds, configurable 60–3,600. Canonical source reads use DB-clock last successful snapshot evidence; expired or missing evidence denies the source and all derived access. A stopped/failed sync cannot serve restricted data indefinitely. Only a successful currently authorized Git read refreshes the checkpoint freshness; expired evidence is not treated as a permanent revocation during that refresh.
- Existing `operations_tombstones` carry per-source restrictions plus hashed permanent path fences, `delete_content:false`. They preserve originals/holds and participate in the existing independently encrypted/signed current recovery ledger. Restored historical checkpoints cannot automatically reopen a path fenced to no readers. Normal recovery still quarantines the restore and revokes historical authority before release.

## Retention and recovery boundaries

`source_sync_connections` and `source_sync_files` are typed product lineage in both retention and privileged erasure inventories. Exact frozen table/column/type/nullability descriptors cover those tables and the separately retained `source_sync_retirements` deletion-authority table. Checkpoints and mappings have stable repository and external-path hash identity; canonical immutable Git provenance also pins the configuration hash. Unknown columns and malformed/rewritten mappings fail closed. Typed metadata does not create blanket `UNKNOWN_REFERENCE` blockers for unrelated draft/version retention.

Approved source erasure actually redacts the selected canonical source and linked derivative graph and deletes its resumable mapping. Logical-path closure includes its fixed historical revisions. It preserves unrelated paths and their checkpoint freshness; normal retries continue renewing active siblings even while a retired file remains upstream, and private receipt arrays are cleared. Whole-workspace erasure actually removes all checkpoint/file rows after recording permanent connection and path retirements. These are ordinary constrained SQL deletes/updates under the existing exclusive mutation gate; this feature adds no trigger/FK disabling or alternate erasure function.

Deletion-only authority for a withdrawn revision is narrowly separate from raw read authority: the explicit current source must already be read-authorized, Owner/policy-authorized and approved against the exact preview hash. Both source IDs must be in the same fixed mapping, `currentSourceId` must be the actual active last revision, and immutable configuration/repository/path identity must match. A different connection/source-policy ceiling still needs its normal current source read authorization. This exception grants no read, export, model-transmission, approval or publication rights. Scoped erasure requires a currently readable source to anchor the exact mapping. A path without a readable revision requires its normal separately approved erasure scope. Preview DTOs contain counts/hash and the already authorized target, never withdrawn body/title/readers or another path's IDs. Current legal holds are checked separately across the selected graph before any retirement or deletion; actual sync changes while erasure waits invalidate the preview.

`source_sync_retirements` retains no original content. It records trusted configuration/connection, stable repository/path commitments, source IDs, the approving actor and original DB retirement time. Replays union source IDs without widening grants and preserve the earliest retirement time. Path retirement blocks the same original bytes under later commits/new canonical IDs and alternative connection IDs for the same configured repository root. Connection retirement prevents checkpoint recreation on restart after workspace deletion. No automatic or self-service regrant exists. An independently changed actual repository-root binding is a new operator policy decision, not an automatic retry. A lexical alias is the same root, never a new deletion identity. Physical root/`.git` replacement fails the pinned configuration check, including after restart.

The current independently signed/encrypted recovery ledger includes these typed retirements. Restore validates them against restored canonical provenance/configuration, imports them before product erasure replay, discovers historical path snapshots from the actual restored mappings and executes erasure rather than merely hiding metadata. Missing current sync retirement records on a backup containing sync state, or a mismatched/forged mapping, blocks release. All restored sync `syncedAt` values are removed: historical timestamps never become fresh external ACL evidence. Current legal holds remain authoritative. Source/workspace dump→restore→replay and repeated replay are tested; ordinary recovery quarantine and historical authority revocation remain intact.

A pre-156 snapshot remains recoverable with an older or empty source-sync ledger. A current ledger with retirement records requires the source-sync schema in quarantine before replay. A partially present or changed schema blocks replay.

## Verification

Run the repository standard and the native PostgreSQL integration suites with the configured disposable test database.

```sh
bun run check
bun run test:server server/source-sync server/operations/erasure-db.test.ts server/operations/recovery-release.test.ts server/retention server/workflows
```

The native cases exercise exact Git bytes, OIDC and CSRF checks, whole-snapshot rollback, policy revocation, expiry, independent correction review, erasure of a path and an entire workspace, and signed recovery replay. They include a pre-156 dump and distinguish Git-origin changes from generic source corrections.

Synthetic tests cover the application contract. Site mount and identity approval, measured ACL propagation in production, live source operators and controlled knowledge-quality evaluation require separate operating evidence.
