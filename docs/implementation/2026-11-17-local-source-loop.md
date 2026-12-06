# Connected selected-source knowledge loop (Task 12)

Requirements: CORE-009 and the bounded KI-01/02/03/05/06/07 integration path. This extends the existing P8 authenticated personal-page synchronization/proposal path; P8 is not new work. ADR 004 remains **Proposed**. The deployment shape remains one node, one application Pod and one DB. There is no local daemon, crawler, watcher, OS startup task or saved timer presented as execution.

## Contract

Use the native `/api/v1/connector` endpoint and a current `akh_` scoped credential. The selected actions require the canonical capabilities `source.create`, `knowledge.read`, `changeset.propose`, and/or `lint.run`. The credential and current human/service/space/resource policy remain authoritative. Legacy `akh_sk_` PATs do not gain routes or publication rights. Existing personal synchronization additionally requires its existing `personal.sync`/`local.copy` capabilities. Knowledge operations do not depend on personal synchronization succeeding.

Set `AGENT_KNOWLEDGE_HUB_SOURCE_ROOT` to an explicitly approved local directory. Select one file by name; the root cannot be supplied by the MCP caller. Canonical selection and secret-path checks precede a separate Node child process that anchors every directory before reading the final basename. Post-read selection checks and file/type/size/content limits also apply. No directory traversal or automatic outside-policy collection occurs. Secret-path exclusions are a path guard, not semantic classification of arbitrary file content. The local operator remains responsible for selecting permitted material.

```sh
bun run wiki source-register selection.json
bun run wiki knowledge ingest.json
bun run wiki knowledge-poll ingest-new
bun run wiki knowledge-status
bun run wiki knowledge-resume ingest-new
```

Selection example (synthetic names; use the actual authorized principal and target):

```json
{"id":"selected-1","file":"notes.md","source":{"title":"Selected notes","targetPageId":"topic","scope":"private","readers":["actual-owner-id"]}}
```

Private is the default; its readers must be exactly the current owner. Explicit team/company selection is a separate caller-selected source creation request checked by the common service, not an automatic promotion of a previously private source. Existing disclosure and independent review/publication paths apply to any later sharing. Registering a private source does not sync it into a team publication. Input verification is always forced to unverified.

Operations are explicit JSON requests:

```json
{"id":"ingest-new","kind":"ingest","sourceIds":["returned-source-id"],"mode":"offline"}
{"id":"query-new","kind":"query","question":"A question about published knowledge","mode":"model"}
{"id":"lint-new","kind":"lint"}
{"id":"file-answer-new","kind":"file-answer","answerId":"returned-derived-answer-id"}
```

`offline` is structural compilation/extraction, not model synthesis. `model` uses configured real server model transport and policy/budget gates; unconfigured or invalid output stays an error. Lint uses the existing structural maintenance service and returns review findings. Semantic Lint remains the separately configured server feature. Source registration uses AgentService's canonical immutable source registration. Ingest/Query/Lint use the existing durable job admission, worker, current identity/envelope checks and errors. The new connector adds no approve/publish operation. An independent authorized human reviews and publishes through the existing web/server review flow; subsequent Query reads that actual publication. Answer filing uses the existing derived-answer service with an atomic idempotency hook, and creates no independent raw source.

Local STDIO MCP adds `wiki_register_source`, `wiki_knowledge`, `wiki_knowledge_resume`, `wiki_knowledge_poll`, and `wiki_knowledge_status` with the same contracts. Server knowledge-capability negotiation fails explicitly on old/synthetic unsupported APIs; the ordinary synthetic synchronization service is not upgraded into a knowledge engine. A remote MCP connection by itself is not the loop.

## Receipts, reconnection and review

Before transmission, the selected operation and its key are saved atomically. Registration stores the selected path, metadata and content digest, not raw file content. Reconnection is explicit `knowledge-resume`; the file must still match the original digest. The original content is never silently replaced with a changed file. The existing store is bound to endpoint/credential hash and locks to one writer. Credentials themselves are never written to the state or printed.

Admission is not completion. Keep the same key after an unknown network outcome. The server returns the existing source/job/proposal only under current authorization; mismatched input conflicts. Client polling preserves actual queued/running/succeeded/dead/cancelled status and errors. Failed access/polling is unconfirmed, not successful execution. The 1,000-operation local receipt cap fails explicitly rather than silently evicting uncertain work. A new credential needs a separate existing connector directory, as before.

Live responses include source IDs, job IDs, proposed changeset IDs and exact citation versions as applicable. Journaled status keeps the operation key, explicit input needed to retry, optional local source digest and assigned job ID. It does not keep past result references. Reopen a current result against the server to obtain those references. A failed poll reports an unconfirmed result. A new publication can change the bound inputs and make an older job result stale. The returned pending status describes proposal creation. Review and publication are visible through the server under the human’s current access.

For private ingest, use a credential issued in the actual personal space. The personal owner saves through the existing human-only policy. An explicitly shared source in a team space follows the existing independent review policy. The local reader accepts valid UTF-8. Its digest refers to selected text before server-side field normalization.

## North Star judgments and limits

This is an adapter into maintained knowledge, not another local knowledge authority. The common server remains authoritative for raw sources, page versions, relationships, proposals and publication. New source Ingest consumes existing context and produces the common dependent change set. Query after independent publication cites exact new versions; filing remains derived knowledge. No source trust, audience expansion, approval or independent execution evidence is inferred from transport success.

Validation exercises actual PostgreSQL, scoped credentials, native HTTP, server workers, local CLI and SDK STDIO with synthetic content, plus actual loopback model HTTP transport. Source/credential revocation, duplicate admission/filing, path/secret guards, lost response/reconnect and model failures are separate regressions. The authentication lock-order prerequisite is the separately reviewed PR54 branch, not a Task12 fix. Actual company SSO/model quality, KI operational acceptance, Windows installation and KE-08 controlled downstream utility remain unverified; no quality/performance effect is claimed. No UI layout changed, so CLI/protocol evidence replaces screenshot evidence for this PR.


## PR66 containment correction (2026-11-17)

The first implementation used an absolute-path `O_NOFOLLOW` open followed by `realpath` rechecks. `O_NOFOLLOW` only protects the final component: an intermediate directory could temporarily become an outside-root symlink during open and be restored before rechecking. The controlled local regression failed with outside-root fixture content transmitted; the correction protects the read itself, rather than adding more pathname checks.

`scripts/wiki-connector/read-selected-child.mjs` is an isolated process, never a worker thread or an import into the connector. Starting at `/`, it traverses the canonical approved root and selected directory one basename at a time. Each step opens `O_DIRECTORY | O_NOFOLLOW`, keeps that fd open, changes the child's cwd to the component, and compares cwd `stat('.')` device/inode to the held fd using bigint values. A replacement during `chdir` fails before any descendant file read. After a match, the OS cwd pins the authorized directory even if an ancestor pathname changes. The final basename opens with `O_NOFOLLOW | O_NONBLOCK`; the latter avoids a substituted FIFO blocking before type validation. The parent process cwd never changes.

The child reads at most 400,001 bytes, handling short reads; an over-limit read, nonregular file, empty/NUL content or more than 100,000 UTF-16 code units is rejected. It emits content only after all checks. Parent `execFile` invokes the current absolute Node executable directly, with no shell, no inherited environment or Node flags, 400,000-byte output cap and a 10-second SIGKILL timeout. Any child error, output overflow or timeout discards partial output before any capability/registration request. macOS may synthesize `__CF_USER_TEXT_ENCODING` despite an empty supplied environment; parent secrets, PATH and NODE_OPTIONS are not inherited. Child errors expose only stable local error codes. Canonical path/secret guards, in-root symlink aliases, current selection digest, reference-only receipts and server current-credential checks remain in place.

Supported selected-file registration platforms are macOS and Linux on local POSIX filesystems with directory/no-follow flags and stable fd device/inode identity. Windows and other platforms fail closed with `SOURCE_PLATFORM_UNSUPPORTED`; this is not a Windows implementation claim. Directory descriptors require read/search permission for each canonical ancestor. An already anchored directory can remain readable after a rename, as with descriptor-relative traversal; permanent selection path changes still fail the final selection check. The trusted connector runtime, module installation and OS remain part of the boundary. This is not an OS sandbox, content-classification system, privileged mount defense or hardlink provenance check. An explicitly selected regular file's content still needs the operator's authorization. No Python/native addon, new service, Pod or schema dependency was added.

North Star impact: this restores the source-permission invariant before the existing Ingest/Query/Lint loop; it does not change knowledge synthesis, publication rights, evidence status or requirements. Existing maintained knowledge is unchanged until ordinary server registration/ingest/review. The regression evaluates containment and no transmission on denial, not model quality or downstream agent utility.

Reference semantics: [Node child_process](https://nodejs.org/download/release/v24.22.2/docs/api/child_process.html), [Node process.chdir](https://nodejs.org/api/process.html#processchdirdirectory), [POSIX open flags](https://man7.org/linux/man-pages/man2/open.2.html), and [cwd semantics](https://man7.org/linux/man-pages/man2/chdir.2.html).

Validation: macOS Node24.22.2 and ephemeral network-disabled Linux `node:24-alpine` (Node24.22.0) each passed all 12 `node --test scripts/wiki-connector/knowledge.test.mjs` tests. They cover final-open ancestor ABA, approved-root/selected-directory chdir replacement, pre-open directory replacement, final symlink replacement, short reads, growth after stat, child partial-output failure, unsupported-platform fail-closed, file/content limits, in-root aliases, lost-response same-key reconnect and current source digest. Child/selection denial scenarios issue no server requests and race-denial cases perform no selected file reads. Full `npm run check` passed: src293, Node60, import16, evaluation41, requirements251, server typecheck, build and static HTTP smoke. The existing bundle-size warning remains. Native current-policy/CLI/MCP results are recorded in AGENT_HANDOFF.
