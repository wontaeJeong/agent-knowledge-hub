import { expect, test } from "bun:test";
import { RuntimeService } from "../runtime/knowledge";
import { RefinementService } from "./service";
import { authorizeInTransaction } from "../access/index";
import { adoptFixture, fixture, page, source } from "../test-support";
import { draftOf } from "../../src/domain/wiki";
import { digest, propose } from "../publication";
import { inventory } from "../retention/inventory";
import { selectErasureRows } from "../operations/erasure";
import { WorkflowService } from "../workflows/service";
import { claim } from "./fixtures";
import { authorityClasses, classifyAuthority } from "./authority";

test("domain policy pins roots and versions; repeated informal summaries leave a stronger baseline and counterevidence available for review", async () => {
  const f = await fixture();
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const service = new RefinementService(f.pool, authorizeInTransaction);
    const runtime = new RuntimeService(f.pool);
    const classes = [...authorityClasses],
      target = { pageId: page.id, version: 1 };
    const policy = {
      ...target,
      classes,
      exceptionRule:
        "상충하는 실험 조건은 별도 검토하고 근거와 함께 수정 제안한다.",
    };
    const evidence = (s: typeof source, evidenceClass: string) => ({
      id: s.id,
      version: digest(s),
      evidenceClass,
    });
    await expect(
      service.authorityPolicy(
        f.editor,
        { ...policy, expectedRevision: 0 },
        true,
      ),
    ).rejects.toThrow("FORBIDDEN");
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        expectedRevision: 0,
        source: evidence(source, "official-policy"),
      },
      true,
    );
    const summaries = [1, 2].map((n) => ({
      ...source,
      id: "summary-" + n,
      title: "반증 요약 " + n,
      content: "합성 실험에서 다른 결과가 나왔다.",
    }));
    for (const [i, s] of summaries.entries()) {
      await runtime.core.registerSource(f.editor, s, [
        "editor",
        "reader",
        "reviewer",
      ]);
      await service.authorityPolicy(
        f.ctx,
        { ...policy, expectedRevision: i + 1, source: evidence(s, "opinion") },
        true,
      );
    }
    await expect(
      service.authorityPolicy(f.ctx, { ...policy, expectedRevision: 0 }, true),
    ).rejects.toThrow("STALE_VERSION");
    const selected = summaries.map((s) => s.id);
    const draft = {
      ...draftOf(page),
      sourceIds: [source.id, ...selected],
      content: "현행 기준을 대체하는 후보",
    };
    const b = await propose(f.pool, f.editor, [draft], selected, {
      mode: "model",
    });
    const detail = await runtime.changeset(f.ctx, b.id);
    expect(detail.authorityComparisons).toMatchObject([
      {
        domain: page.category,
        revision: 3,
        baseVersion: 1,
        needsHumanProposal: true,
        baseline: [{ id: source.id, evidenceClass: "official-policy" }],
        proposed: selected.map((id) => ({ id, evidenceClass: "opinion" })),
      },
    ]);
    await expect(runtime.core.approve(f.ctx, b.id, b.hash)).rejects.toThrow(
      "AUTHORITY_REVIEW_REQUIRED",
    );
    expect(
      (await runtime.core.readPage(f.reader, page.id)).version.number,
    ).toBe(1);
    await runtime.reject(
      f.ctx,
      b.id,
      b.hash,
      "후속 반증은 별도 환경에서 확인한다.",
    );
    expect(
      (await runtime.changeset(f.ctx, b.id)).reviewFeedback?.reason,
    ).toContain("반증");
    const mixed = await propose(
      f.pool,
      f.editor,
      [draft],
      [source.id, ...selected],
      { mode: "model" },
    );
    await expect(
      runtime.core.approve(f.ctx, mixed.id, mixed.hash),
    ).rejects.toThrow("AUTHORITY_REVIEW_REQUIRED");
    await runtime.reject(
      f.ctx,
      mixed.id,
      mixed.hash,
      "혼합된 제안의 근거를 분리한다.",
    );
    const strong = await propose(f.pool, f.editor, [draft], [source.id], {
      mode: "model",
    });
    await runtime.core.approve(f.ctx, strong.id, strong.hash);
    await service.authorityPolicy(
      f.ctx,
      { ...policy, expectedRevision: 3 },
      true,
    );
    await expect(
      runtime.core.publish(f.ctx, strong.id, strong.hash, "policy-updated"),
    ).rejects.toThrow("APPROVAL_STALE");
    expect(
      (await runtime.core.readPage(f.reader, page.id)).version.number,
    ).toBe(1);
    await runtime.reject(
      f.ctx,
      strong.id,
      strong.hash,
      "정책 개정으로 다시 검토한다.",
    );
    const workflow = new WorkflowService(
      f.pool,
      runtime,
      authorizeInTransaction,
    );
    const reason = "서로 다른 실험 조건을 분리해 예외를 별도 기록한다.";
    const human = await workflow.proposeEdit(
      f.editor,
      page.id,
      {
        content: "기준은 유지하고 실험에서 관찰한 반증을 별도 조건에 기록한다.",
        reason,
        baseVersion: 1,
      },
      selected,
    );
    expect(
      (await runtime.changeset(f.ctx, human.id)).authorityComparisons,
    ).toMatchObject([
      { revision: 4, needsHumanProposal: true, humanExceptionReason: reason },
    ]);
    await expect(
      runtime.core.approve(f.editor, human.id, human.hash),
    ).rejects.toThrow();
    await runtime.core.approve(f.ctx, human.id, human.hash);
    await runtime.core.publish(
      f.ctx,
      human.id,
      human.hash,
      "independent-correction",
    );
    expect(
      (await runtime.core.readPage(f.reader, page.id)).version.content,
    ).toContain("별도 조건");
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id=$2 AND principal_id=$3",
      [f.workspaceId, summaries[0].id, f.ctx.principalId],
    );
    await expect(runtime.changeset(f.ctx, b.id)).rejects.toThrow();
    expect((await runtime.changesets(f.ctx)).some((c) => c.id === b.id)).toBe(
      false,
    );
  } finally {
    await f.pool.end();
  }
});

test("claim context and idempotent replay preserve the domain rule and original evidence version", async () => {
  const f = await fixture();
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const service = new RefinementService(f.pool, authorizeInTransaction);
    const policy = {
      pageId: page.id,
      version: 1,
      classes: [...authorityClasses],
      exceptionRule: "조건이 다르면 재검토한다.",
    };
    const root = {
      id: source.id,
      version: digest(source),
      evidenceClass: "experiment",
    };
    await service.authorityPolicy(
      f.ctx,
      { ...policy, expectedRevision: 0, source: root },
      true,
    );
    await service.addEvidence(f.editor, {
      id: "e1",
      kind: "claim",
      sourceId: source.id,
      sourceVersion: digest(source),
      location: { start: 0, end: source.content.length, quote: source.content },
      parentIds: [],
      assertedAt: claim.assertedAt,
      verifiedAt: null,
      conditions: claim.conditions,
    });
    const { recordedAt, recordedBy, ...input } = claim;
    const pin = { domain: page.category, revision: 1, roots: [root] };
    expect(await service.addClaim(f.editor, input)).toMatchObject({
      evidenceAuthority: pin,
      verifiedAt: null,
    });
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        expectedRevision: 1,
        source: { ...root, evidenceClass: "opinion" },
      },
      true,
    );
    expect(await service.addClaim(f.editor, input)).toMatchObject({
      evidenceAuthority: pin,
      verifiedAt: null,
    });
    const lookup = await service.context(f.reader, {
      asOf: "2026-03-01T00:00:00Z",
      environment: { os: "linux" },
    });
    expect(lookup.items[0]).toMatchObject({
      evidenceAuthority: pin,
      authority: "review-candidate",
    });
    const client = await f.pool.connect();
    try {
      const rows = await inventory(client, f.workspaceId);
      expect(
        selectErasureRows(rows, { kind: "source", id: source.id }).filter(
          (r) => r.table === "refinement_authority_sources",
        ),
      ).toHaveLength(2);
      expect(
        rows
          .filter((r) => r.table === "refinement_authority_policies")
          .every((r) => !("exception_rule" in r.data) && !("domain" in r.data)),
      ).toBe(true);
    } finally {
      client.release();
    }
  } finally {
    await f.pool.end();
  }
});

test("classifies each source hash at the requested policy revision and compares the published baseline with new material", async () => {
  const f = await fixture();
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const service = new RefinementService(f.pool, authorizeInTransaction);
    const runtime = new RuntimeService(f.pool);
    const policy = {
      pageId: page.id,
      version: 1,
      classes: [...authorityClasses],
      exceptionRule: "이전 판본과 바뀐 조건을 대조한다.",
    };
    const v1 = { id: source.id, version: digest(source) };
    const next = { ...source, content: source.content + " 변경된 원본" };
    const v2 = { id: source.id, version: digest(next) };
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        expectedRevision: 0,
        source: { ...v1, evidenceClass: "experiment" },
      },
      true,
    );
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        expectedRevision: 1,
        source: { ...v1, evidenceClass: "official-policy" },
      },
      true,
    );
    const published = await propose(
      f.pool,
      f.editor,
      [{ ...draftOf(page), content: "기존 원본에 고정한 기준" }],
      [source.id],
      { mode: "model" },
    );
    await runtime.core.approve(f.ctx, published.id, published.hash);
    await runtime.core.publish(
      f.ctx,
      published.id,
      published.hash,
      "pinned-baseline",
    );
    await f.pool.query(
      "UPDATE sources SET data=$3 WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, source.id, next],
    );
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        version: 2,
        expectedRevision: 2,
        source: { ...v2, evidenceClass: "opinion" },
      },
      true,
    );
    const client = await f.pool.connect();
    try {
      const rule = {
        domain: page.category,
        revision: 3,
        classes: policy.classes,
        exceptionRule: policy.exceptionRule,
      };
      expect(
        await classifyAuthority(client, f.workspaceId, rule, [v1, v2]),
      ).toEqual(
        expect.arrayContaining([
          { ...v1, evidenceClass: "official-policy" },
          { ...v2, evidenceClass: "opinion" },
        ]),
      );
      expect(
        await classifyAuthority(
          client,
          f.workspaceId,
          { ...rule, revision: 1 },
          [v1],
        ),
      ).toEqual([{ ...v1, evidenceClass: "experiment" }]);
    } finally {
      client.release();
    }
    const proposal = await propose(
      f.pool,
      f.editor,
      [
        {
          ...draftOf(page),
          baseVersion: 2,
          content: "바뀐 원본으로 기준 대체",
        },
      ],
      [source.id],
      { mode: "model" },
    );
    expect(
      (await runtime.changeset(f.ctx, proposal.id)).authorityComparisons,
    ).toMatchObject([
      {
        baseline: [
          {
            ...v1,
            evidenceClass: "official-policy",
            binding: "publication-snapshot",
          },
        ],
        proposed: [{ ...v2, evidenceClass: "opinion" }],
        needsHumanProposal: true,
      },
    ]);
    await expect(
      runtime.core.approve(f.ctx, proposal.id, proposal.hash),
    ).rejects.toThrow("AUTHORITY_REVIEW_REQUIRED");
  } finally {
    await f.pool.end();
  }
});

test("a legacy baseline with no snapshot cannot inherit a weaker current source grade as historical proof", async () => {
  const f = await fixture();
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const service = new RefinementService(f.pool, authorizeInTransaction);
    const runtime = new RuntimeService(f.pool);
    const policy = {
      pageId: page.id,
      version: 1,
      classes: [...authorityClasses],
      exceptionRule: "조건과 판본을 검토한다.",
    };
    await service.authorityPolicy(
      f.ctx,
      {
        ...policy,
        expectedRevision: 0,
        source: {
          id: source.id,
          version: digest(source),
          evidenceClass: "official-policy",
        },
      },
      true,
    );
    const currentSource = { ...source, content: "후속 회의에서 기록한 의견" };
    await f.pool.query(
      "UPDATE sources SET data=$3 WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, source.id, currentSource],
    );
    const weak = {
      id: source.id,
      version: digest(currentSource),
      evidenceClass: "opinion",
    };
    await service.authorityPolicy(
      f.ctx,
      { ...policy, expectedRevision: 1, source: weak },
      true,
    );
    const proposal = await propose(
      f.pool,
      f.editor,
      [{ ...draftOf(page), content: "후속 의견에 맞춰 기존 기준 변경" }],
      [source.id],
      { mode: "model" },
    );
    const result = await runtime.changeset(f.ctx, proposal.id);
    expect(result.authorityComparisons).toMatchObject([
      {
        baseline: [{ ...weak, binding: "current-reference" }],
        proposed: [weak],
        needsHumanProposal: true,
      },
    ]);
    await expect(
      runtime.core.approve(f.ctx, proposal.id, proposal.hash),
    ).rejects.toThrow("AUTHORITY_REVIEW_REQUIRED");
    expect(
      (await runtime.core.readPage(f.reader, page.id)).version.number,
    ).toBe(1);
  } finally {
    await f.pool.end();
  }
});
