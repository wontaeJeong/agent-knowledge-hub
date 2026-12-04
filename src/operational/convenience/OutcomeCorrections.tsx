import { useEffect, useRef, useState } from "react";
import type { OperationalApi } from "../api";
import { convenienceHref } from "./route";

type Pair = { pageId: string; usedVersion: number; correctedVersion: number };
type Item = Pair & {
  canOpen: boolean;
  id: string;
  taskId: string;
  reporter: string;
  status: string;
  sourceCorrection: boolean;
  acknowledgedAt: string | null;
};
type Query = { mode: "mine" | "track"; pair?: Pair };
const base = "/workflows/outcome-corrections/";
export function OutcomeCorrectionPanel({
  api,
  spaceId,
  canNotify,
}: {
  api: OperationalApi;
  spaceId: string;
  canNotify: boolean;
}) {
  const [doc, setDoc] = useState(""),
    [old, setOld] = useState(""),
    [corrected, setCorrected] = useState(""),
    [important, setImportant] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null),
    [next, setNext] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const query = useRef<Query | null>(null),
    generation = useRef(0),
    alive = useRef(true);
  const pair = {
    pageId: doc.trim(),
    usedVersion: Number(old),
    correctedVersion: Number(corrected),
  };
  const valid =
    !!pair.pageId &&
    Number.isInteger(pair.usedVersion) &&
    pair.usedVersion > 0 &&
    Number.isInteger(pair.correctedVersion) &&
    pair.correctedVersion > pair.usedVersion;
  const clear = () => {
    generation.current++;
    setItems(null);
    setNext(null);
    setError("");
  };
  async function read(q: Query, cursor?: string | null) {
    clear();
    const epoch = generation.current;
    query.current = q;
    setBusy(true);
    try {
      const r = await api.post<{ items: Item[]; nextCursor: string | null }>(
        base + q.mode,
        { ...q.pair, cursor },
      );
      if (epoch === generation.current) {
        setItems(r.items);
        setNext(r.nextCursor);
      }
    } catch (e) {
      if (epoch === generation.current)
        setError(e instanceof Error ? e.message : "처리 상태 조회 실패");
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    const recheck = () => {
      if (document.visibilityState === "hidden") {
        clear();
        setBusy(false);
      } else if (query.current) void read(query.current);
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      alive.current = false;
      generation.current++;
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [api]);
  async function change(action: "request" | "acknowledge", id?: string) {
    const q: Query =
      action === "request" ? { mode: "track", pair } : { mode: "mine" };
    query.current = null;
    clear();
    const epoch = generation.current;
    setBusy(true);
    try {
      if (action === "acknowledge") await api.post(base + action, { id });
      else await api.post(base + action, { ...pair, important: true });
      if (alive.current && epoch === generation.current) {
        setImportant(false);
        await read(q);
      }
    } catch (e) {
      if (alive.current && epoch === generation.current)
        setError(e instanceof Error ? e.message : "재확인 요청 처리 실패");
    } finally {
      if (alive.current && epoch === generation.current) setBusy(false);
    }
  }
  const edit = () => {
    query.current = null;
    clear();
    setImportant(false);
  };
  return (
    <section className="op-panel">
      <h2>업무 정정 재확인</h2>
      <button
        type="button"
        disabled={busy}
        onClick={() => void read({ mode: "mine" })}
      >
        내 재확인 요청
      </button>
      {canNotify && (
        <details>
          <summary>문서 정정으로 업무 재확인 요청</summary>
          <fieldset disabled={busy}>
            <legend>발행된 정정 버전</legend>
            <label>
              문서 ID
              <input
                value={doc}
                onChange={(e) => {
                  edit();
                  setDoc(e.target.value);
                }}
              />
            </label>
            <label>
              업무에서 사용한 버전
              <input
                type="number"
                min="1"
                value={old}
                onChange={(e) => {
                  edit();
                  setOld(e.target.value);
                }}
              />
            </label>
            <label>
              정정 발행 버전
              <input
                type="number"
                min="2"
                value={corrected}
                onChange={(e) => {
                  edit();
                  setCorrected(e.target.value);
                }}
              />
            </label>
            <button
              type="button"
              disabled={!valid}
              onClick={() => void read({ mode: "track", pair })}
            >
              이 정정의 업무 확인 현황
            </button>
            <label>
              <input
                type="checkbox"
                checked={important}
                onChange={(e) => setImportant(e.target.checked)}
              />
              업무 재확인이 필요한 중요한 정정입니다.
            </label>
            <button
              type="button"
              disabled={!valid || !important}
              onClick={() => void change("request")}
            >
              사용한 업무에 재확인 요청
            </button>
          </fieldset>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      {items && (
        <>
          <h3>
            {query.current?.mode === "mine"
              ? "내 재확인 요청"
              : "이 정정의 업무 확인 현황"}
          </h3>
          {!items.length && <p>현재 표시할 업무가 없습니다.</p>}
          <ul>
            {items.map((item) => (
              <li key={item.id}>
                <strong>{item.taskId}</strong> ·{" "}
                {item.status === "pending" ? "확인 대기" : "재확인 완료"}
                <p>
                  {item.reporter} · 사용 v{item.usedVersion} → 정정 v
                  {item.correctedVersion}
                  {item.sourceCorrection ? " · 원본 정정 반영" : ""}
                </p>
                {item.canOpen && (
                  <a
                    href={convenienceHref({
                      kind: "document",
                      spaceId,
                      document: item.pageId,
                      version: item.correctedVersion,
                    })}
                  >
                    정정 v{item.correctedVersion} 열기
                  </a>
                )}{" "}
                {query.current?.mode === "mine" &&
                  item.status === "pending" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void change("acknowledge", item.id)}
                    >
                      업무 재확인 완료
                    </button>
                  )}
              </li>
            ))}
          </ul>
          {next && (
            <button
              type="button"
              onClick={() => query.current && void read(query.current, next)}
            >
              다음 업무
            </button>
          )}
        </>
      )}
    </section>
  );
}
