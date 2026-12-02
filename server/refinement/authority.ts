import type { PoolClient } from "pg";
import { z } from "zod";
import type { State } from "../../src/domain/types";
import type { Draft } from "../../src/domain/wiki";
import { current } from "../../src/domain/wiki";
import { fingerprint, versionProvenance } from "../provenance";

export const authorityClasses = [
  "official-policy",
  "team-decision",
  "experiment",
  "opinion",
] as const;
export const authorityClass = z.enum(authorityClasses);
export type AuthorityClass = (typeof authorityClasses)[number];
export type AuthorityPolicy = {
  domain: string;
  revision: number;
  classes: AuthorityClass[];
  exceptionRule: string;
};
type SourceRank = {
  id: string;
  version: string;
  evidenceClass: AuthorityClass | "unclassified";
};
export type AuthorityComparison = AuthorityPolicy & {
  pageId: string;
  baseVersion: number;
  baseline: (SourceRank & {
    binding: "publication-snapshot" | "current-reference";
  })[];
  proposed: SourceRank[];
  needsHumanProposal: boolean;
  humanExceptionReason?: string;
};
export async function currentAuthorityPolicy(
  db: PoolClient,
  workspace: string,
  domain: string,
) {
  return (
    await db.query<AuthorityPolicy>(
      `SELECT domain,revision,classes,exception_rule AS "exceptionRule" FROM refinement_authority_policies
     WHERE workspace_id=$1 AND domain=$2 ORDER BY revision DESC LIMIT 1`,
      [workspace, domain],
    )
  ).rows[0];
}
/** Only inspect roots of the currently authorized document and submitted material. */
export async function classifyAuthority(
  db: PoolClient,
  workspace: string,
  policy: AuthorityPolicy,
  inputs: { id: string; version: string }[],
) {
  const { rows } = await db.query<SourceRank>(
    `SELECT input.id,input.version,coalesce(latest.evidence_class,'unclassified') AS "evidenceClass"
     FROM unnest($4::text[], $5::text[]) AS input(id,version)
     LEFT JOIN LATERAL (
       SELECT evidence_class FROM refinement_authority_sources
       WHERE workspace_id=$1 AND domain=$2 AND revision<=$3
         AND source_id=input.id AND source_hash=input.version
       ORDER BY revision DESC LIMIT 1
     ) latest ON true ORDER BY input.id COLLATE "C",input.version`,
    [
      workspace,
      policy.domain,
      policy.revision,
      inputs.map((s) => s.id),
      inputs.map((s) => s.version),
    ],
  );
  return rows;
}
export async function authorityComparisons(
  db: PoolClient,
  workspace: string,
  state: State,
  drafts: Draft[],
  selected: string[],
  candidates?: { pageId: string; sourceId: string }[],
  humanExceptionReason?: string,
) {
  const comparisons: AuthorityComparison[] = [];
  for (const d of drafts) {
    const p = state.pages.find((p) => p.id === d.id);
    if (!p) continue;
    const rule = await currentAuthorityPolicy(db, workspace, p.category);
    if (!rule) continue;
    const version = current(p);
    const baselineIds = new Set([
      ...version.sourceIds,
      ...versionProvenance(version).sourceIds,
    ]);
    const cited = candidates
      ?.filter((c) => c.pageId === p.id)
      .map((c) => c.sourceId);
    const proposedIds = new Set(cited?.length ? cited : selected);
    // Resolve the published version's roots from its own batch. Older bootstrap
    // documents can predate batch attribution and have only source references.
    const publication = state.knowledge?.batches.find(
      (b) => b.id === version.batchId,
    );
    const snapshots = new Map(
      (publication?.snapshots ?? []).map((s) => [s.id, fingerprint(s)]),
    );
    const publishedEnvelope = (
      publication as
        { inputEnvelope?: { sources?: Record<string, string> } } | undefined
    )?.inputEnvelope?.sources;
    for (const [id, hash] of Object.entries(publishedEnvelope ?? {}))
      if (!snapshots.has(id)) snapshots.set(id, hash);
    const roots = state.sources
      .filter((s) => baselineIds.has(s.id) || proposedIds.has(s.id))
      .map((s) => ({ id: s.id, version: fingerprint(s) }));
    const baselineRanks = await classifyAuthority(
      db,
      workspace,
      rule,
      roots
        .filter((s) => baselineIds.has(s.id))
        .map((s) => ({ id: s.id, version: snapshots.get(s.id) ?? s.version })),
    );
    const baseline = baselineRanks.map((s) => ({
      ...s,
      binding: snapshots.has(s.id)
        ? ("publication-snapshot" as const)
        : ("current-reference" as const),
    }));
    const proposed = await classifyAuthority(
      db,
      workspace,
      rule,
      roots.filter((s) => proposedIds.has(s.id)),
    );
    const rank = (e: SourceRank) =>
      e.evidenceClass === "unclassified"
        ? rule.classes.length
        : rule.classes.indexOf(e.evidenceClass);
    const prior = Math.min(
      rule.classes.length,
      // The current grade does not establish the grade when a legacy document
      // was published. Only top-ranked evidence can pass without a human exception.
      ...baseline.map((s) => (s.binding === "current-reference" ? 0 : rank(s))),
      ...(p.status === "공식 기준"
        ? [rule.classes.indexOf("official-policy")]
        : []),
    );
    // A strong citation accompanying a weaker proposed claim cannot promote the latter.
    const needsHumanProposal = proposed.length
      ? proposed.some((r) => rank(r) > prior)
      : rule.classes.length > prior;
    comparisons.push({
      ...rule,
      pageId: p.id,
      baseVersion: d.baseVersion,
      baseline,
      proposed,
      needsHumanProposal,
      ...(humanExceptionReason ? { humanExceptionReason } : {}),
    });
  }
  return comparisons;
}
