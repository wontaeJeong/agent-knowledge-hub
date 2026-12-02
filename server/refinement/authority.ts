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
  baseline: SourceRank[];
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
  const ids = inputs.map((s) => s.id);
  const rows = (
    await db.query(
      `SELECT DISTINCT ON(source_id) source_id,source_hash,evidence_class
     FROM refinement_authority_sources WHERE workspace_id=$1 AND domain=$2 AND revision<=$3 AND source_id=ANY($4::text[])
     ORDER BY source_id,revision DESC`,
      [workspace, policy.domain, policy.revision, ids],
    )
  ).rows;
  return inputs
    .map((source) => {
      const version = source.version;
      const row = rows.find(
        (r) => r.source_id === source.id && r.source_hash === version,
      );
      return {
        id: source.id,
        version,
        evidenceClass: (row?.evidence_class ??
          "unclassified") as SourceRank["evidenceClass"],
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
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
    const sources = await classifyAuthority(
      db,
      workspace,
      rule,
      state.sources
        .filter((s) => baselineIds.has(s.id) || proposedIds.has(s.id))
        .map((s) => ({ id: s.id, version: fingerprint(s) })),
    );
    const baseline = sources.filter((s) => baselineIds.has(s.id));
    const proposed = sources.filter((s) => proposedIds.has(s.id));
    const rank = (e: SourceRank) =>
      e.evidenceClass === "unclassified"
        ? rule.classes.length
        : rule.classes.indexOf(e.evidenceClass);
    const prior = Math.min(
      rule.classes.length,
      ...baseline.map(rank),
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
