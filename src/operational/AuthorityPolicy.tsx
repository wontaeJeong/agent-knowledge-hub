import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/primitives";
import type { OperationalApi } from "./api";
import type { RefinementPage } from "./refinement";

const names = {
  "official-policy": "공식 정책",
  "team-decision": "팀 결정",
  experiment: "실험",
  opinion: "의견",
  unclassified: "미분류",
};
type Class = Exclude<keyof typeof names, "unclassified">;
type Policy = {
  domain: string;
  revision: number;
  classes: Class[];
  exceptionRule: string;
};
type Source = {
  id: string;
  version: string;
  evidenceClass: keyof typeof names;
  binding?: "publication-snapshot" | "current-reference";
};
export type AuthorityComparison = Policy & {
  pageId: string;
  baseVersion: number;
  baseline: Source[];
  proposed: Source[];
  needsHumanProposal: boolean;
  humanExceptionReason?: string;
};
const order: Class[] = [
  "official-policy",
  "team-decision",
  "experiment",
  "opinion",
];

export type ClaimAuthority = Policy & { roots: Source[] };
export function AuthorityClaimSummary({
  authority,
}: {
  authority: ClaimAuthority;
}) {
  return (
    <p>
      기록 당시 {authority.domain} 규칙 v{authority.revision} ·{" "}
      {authority.roots
        .map((r) => r.id + " (" + names[r.evidenceClass] + ")")
        .join(", ") || "원본 미분류"}
    </p>
  );
}
export function AuthorityDetails({ items }: { items: AuthorityComparison[] }) {
  return (
    <>
      {items.map((item) => (
        <details key={item.pageId}>
          <summary>
            {item.domain} 권위 규칙 v{item.revision} · {item.pageId} 기준 v
            {item.baseVersion}
          </summary>
          <p>우선순위 {item.classes.map((key) => names[key]).join(" → ")}</p>
          <p>예외 적용 조건 {item.exceptionRule}</p>
          {(
            [
              ["기준 문서의 근거", item.baseline],
              ["편입에 선택한 근거", item.proposed],
            ] as const
          ).map(([title, roots]) => (
            <div key={title}>
              <strong>{title}</strong>
              <ul>
                {roots.map((s) => (
                  <li key={s.id}>
                    {s.id} · {names[s.evidenceClass]} ·{" "}
                    <code>{s.version.slice(0, 12)}</code>
                    {s.binding === "publication-snapshot" &&
                      " · 발행 당시 고정된 원본"}
                    {s.binding === "current-reference" &&
                      " · 현재 원본 등급, 발행 당시 판본 미확인"}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {item.humanExceptionReason && (
            <p>사람의 수정 제안 사유 {item.humanExceptionReason}</p>
          )}
          {item.needsHumanProposal && !item.humanExceptionReason && (
            <p>
              {item.baseline.some((s) => s.binding === "current-reference")
                ? "발행 당시 판본을 확인할 수 없어 최상위 이외의 근거에는 별도 검토가 필요합니다."
                : "기준보다 낮은 등급의 근거입니다."}{" "}
              반증을 반려 사유에 기록하세요. 예외가 필요하면 근거를 첨부한
              사람의 수정 제안을 독립 검토에 제출하세요.
            </p>
          )}
        </details>
      ))}
    </>
  );
}

export function AuthorityPolicyEditor({
  api,
  pages,
  sources,
}: {
  api: OperationalApi;
  pages: readonly RefinementPage[];
  sources: readonly { id: string; title: string }[];
}) {
  const [pageId, setPageId] = useState(""),
    [sourceId, setSourceId] = useState(""),
    [kind, setKind] = useState<Class | "">(""),
    [classes, setClasses] = useState<Class[]>(order),
    [rule, setRule] = useState(""),
    [loaded, setLoaded] = useState<{
      domain: string;
      policy: Policy | null;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const epoch = useRef(0),
    page = pages.find((p) => p.id === pageId),
    version = page?.version ?? page?.versions?.at(-1)?.number;
  useEffect(() => {
    const request = ++epoch.current;
    setLoaded(null);
    setMessage("");
    setRule("");
    setClasses(order);
    setSourceId("");
    setBusy(false);
    if (!pageId || !version) return;
    void api
      .post<{ domain: string; policy: Policy | null }>(
        "/refinement/authority-policy",
        { pageId, version },
      )
      .then((result) => {
        if (request !== epoch.current) return;
        setLoaded(result);
        setClasses(result.policy?.classes ?? order);
        setRule(result.policy?.exceptionRule ?? "");
      })
      .catch((e) => {
        if (request === epoch.current) setMessage(e.message);
      });
    return () => {
      epoch.current++;
    };
  }, [api, pageId, version]);
  const [snapshot, setSnapshot] = useState<{
    id: string;
    sourceVersion: string;
    content: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    setSnapshot(null);
    setKind("");
    if (sourceId)
      void api
        .post<NonNullable<typeof snapshot>>("/refinement/source-snapshot", {
          sourceId,
        })
        .then((s) => {
          if (active) setSnapshot(s);
        })
        .catch((e) => {
          if (active) setMessage(e.message);
        });
    return () => {
      active = false;
    };
  }, [api, sourceId]);
  async function save() {
    if (!loaded || !version || busy) return;
    const request = epoch.current;
    setBusy(true);
    setMessage("");
    try {
      const source = sourceId && snapshot?.id === sourceId ? snapshot : null;
      if (sourceId && (!source || !kind)) return;
      if (request !== epoch.current) return;
      const result = await api.post<{ domain: string; policy: Policy }>(
        "/refinement/authority-policy/revisions",
        {
          pageId,
          version,
          expectedRevision: loaded.policy?.revision ?? 0,
          classes,
          exceptionRule: rule,
          ...(source
            ? {
                source: {
                  id: source.id,
                  version: source.sourceVersion,
                  evidenceClass: kind,
                },
              }
            : {}),
        },
      );
      if (request === epoch.current) {
        setLoaded(result);
        setSourceId("");
        setMessage("규칙 v" + result.policy.revision + "을 저장했습니다.");
      }
    } catch (e) {
      if (request === epoch.current)
        setMessage(
          e instanceof Error ? e.message : "규칙을 저장하지 못했습니다.",
        );
    } finally {
      if (request === epoch.current) setBusy(false);
    }
  }
  return (
    <details className="op-panel">
      <summary>도메인별 근거 권위 규칙</summary>
      <fieldset disabled={busy}>
        <label>
          도메인을 확인할 문서
          <select value={pageId} onChange={(e) => setPageId(e.target.value)}>
            <option value="">문서 선택</option>
            {pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
        {loaded && (
          <>
            <p>
              {loaded.domain} ·{" "}
              {loaded.policy
                ? "현재 규칙 v" + loaded.policy.revision
                : "저장된 규칙 없음"}
            </p>
            <p>같은 분류의 문서에 적용할 우선순위</p>
            <ol>
              {classes.map((c, i) => (
                <li key={c}>
                  {names[c]}{" "}
                  <button
                    type="button"
                    disabled={!i}
                    aria-label={names[c] + " 우선순위 올리기"}
                    onClick={() => {
                      const next = [...classes];
                      [next[i - 1], next[i]] = [next[i], next[i - 1]];
                      setClasses(next);
                    }}
                  >
                    위로
                  </button>
                </li>
              ))}
            </ol>
            <label>
              예외 적용 조건
              <textarea
                maxLength={500}
                value={rule}
                onChange={(e) => setRule(e.target.value)}
              />
            </label>
            <label>
              등급을 지정할 원본
              <select
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
              >
                <option value="">기존 분류 유지</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            </label>
            {snapshot && snapshot.id === sourceId && (
              <details>
                <summary>
                  분류할 원본 버전 {snapshot.sourceVersion.slice(0, 12)}
                </summary>
                <pre>{snapshot.content}</pre>
              </details>
            )}
            {sourceId && (
              <label>
                원본 등급
                <select
                  value={kind}
                  onChange={(e) => setKind(e.target.value as Class)}
                >
                  <option value="">등급 선택</option>
                  {order.map((k) => (
                    <option key={k} value={k}>
                      {names[k]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button
              disabled={
                !rule.trim() ||
                (!!sourceId && (!kind || snapshot?.id !== sourceId))
              }
              onClick={save}
            >
              새 규칙 버전 저장
            </Button>
          </>
        )}
        {message && <p role="status">{message}</p>}
      </fieldset>
    </details>
  );
}
