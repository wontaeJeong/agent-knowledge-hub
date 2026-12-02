import { useCallback, useEffect, useRef, useState } from "react";
import type { OperationalApi } from "../api";
import { convenienceHref } from "./route";

type Team = {
  id: string;
  slug: string;
  namespaceId: string;
  namespaceKind: string;
  namespaceSlug: string;
  teamName?: string;
  capabilities: string[];
};
type Request = {
  id: string;
  message: string;
  status: string;
  canAnswer: boolean;
  answer: { pageId: string; version: number } | null;
};
const path = "/questions/document-requests";
const failure = (e: unknown) =>
  e instanceof Error ? e.message : "문서 요청을 처리하지 못했습니다.";

export function DocumentRequestComposer({ api, visible }: { api: OperationalApi; visible: boolean }) {
  const [open, setOpen] = useState(false),
    [teams, setTeams] = useState<Team[]>([]),
    [selected, setSelected] = useState(""),
    [message, setMessage] = useState(""),
    [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [sent, setSent] = useState<Team | null>(null);
  const nonce = useRef("");
  async function start() {
    setOpen(true);
    setBusy(true);
    setError("");
    setSent(null);
    try {
      const [result, memberships] = await Promise.all([
        api.get<{ items: Team[] }>("/spaces"),
        api.get<{ items: { id: string; name: string }[] }>("/teams"),
      ]);
      const names = new Map(memberships.items.map((t) => [t.id, t.name]));
      setTeams(
        result.items
          .filter(
            (t) =>
              t.namespaceKind === "team" &&
              t.capabilities?.includes("comment.write") &&
              names.has(t.namespaceId),
          )
          .map((t) => ({ ...t, teamName: names.get(t.namespaceId) })),
      );
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  function edited() {
    setConfirmed(false);
    nonce.current = "";
  }
  async function send() {
    const target = teams.find((t) => t.id === selected);
    if (!target || !confirmed || !message.trim() || busy) return;
    setBusy(true);
    setError("");
    nonce.current ||= crypto.randomUUID();
    try {
      await api.post(path, {
        targetSpaceId: target.id,
        teamId: target.namespaceId,
        message: message.trim(),
        nonce: nonce.current,
        confirmed: true,
      });
      setSent(target);
      setOpen(false);
      setMessage("");
      setSelected("");
      edited();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  if (!visible) return null;
  if (!open)
    return (
      <>
        {sent && (
          <p role="status">
            {sent.teamName} · {sent.slug}에 문서를 요청했습니다.{" "}
            <a
              href={convenienceHref({
                kind: "section",
                spaceId: sent.id,
                section: "tasks",
              })}
            >
              보낸 요청 확인
            </a>
          </p>
        )}
        <button type="button" onClick={() => void start()}>
          이 주제 문서 요청
        </button>
      </>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <fieldset disabled={busy}>
        <legend>팀에 문서 요청</legend>
        <label>
          대상 팀과 공간
          <select
            aria-label="대상 팀과 공간"
            required
            value={selected}
            onChange={(e) => {
              setSelected(e.target.value);
              edited();
            }}
          >
            <option value="">팀과 공간 선택</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.teamName} · {t.slug}
              </option>
            ))}
          </select>
        </label>
        {!busy && !error && !teams.length && (
          <p>요청을 보낼 수 있는 팀 공간이 없습니다.</p>
        )}
        <label>
          팀에 공유할 문구
          <textarea
            required
            maxLength={2000}
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              edited();
            }}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          선택한 팀에 위 문구를 공유합니다.
        </label>
        <button disabled={!selected || !message.trim() || !confirmed}>
          문서 요청 보내기
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setConfirmed(false);
          }}
        >
          취소
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
function RequestAnswer({
  item,
  api,
  spaceId,
  canCreate,
  refresh,
}: {
  item: Request;
  api: OperationalApi;
  spaceId: string;
  canCreate: boolean;
  refresh: () => Promise<void>;
}) {
  const [pageId, setPageId] = useState(""),
    [version, setVersion] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function answer() {
    setBusy(true);
    setError("");
    try {
      await api.post(path + "/answer", {
        id: item.id,
        pageId: pageId.trim(),
        version: Number(version),
      });
      await refresh();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <li>
      <p>{item.message}</p>
      {item.status === "answered" ? (
        item.answer ? (
          <a
            href={convenienceHref({
              kind: "document",
              spaceId,
              document: item.answer.pageId,
              version: item.answer.version,
            })}
          >
            답변 문서 v{item.answer.version} 열기
          </a>
        ) : (
          <p>답변 완료 · 현재 문서를 열 수 없습니다.</p>
        )
      ) : (
        <p>답변 대기</p>
      )}
      {item.canAnswer && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void answer();
          }}
        >
          <fieldset disabled={busy}>
            <legend>문서로 답하기</legend>
            {canCreate && (
              <p>
                <a
                  href={convenienceHref({
                    kind: "section",
                    spaceId,
                    section: "compose",
                  })}
                >
                  새 문서 작성
                </a>{" "}
                후 발행한 버전을 연결할 수 있습니다.
              </p>
            )}
            <label>
              발행 문서 ID
              <input
                required
                maxLength={100}
                value={pageId}
                onChange={(e) => setPageId(e.target.value)}
              />
            </label>
            <label>
              발행 버전
              <input
                required
                type="number"
                min="1"
                step="1"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
              />
            </label>
            <button>이 버전으로 답하기</button>
          </fieldset>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </li>
  );
}
export function DocumentRequestQueue({
  api,
  spaceId,
  canCreate,
}: {
  api: OperationalApi;
  spaceId: string;
  canCreate: boolean;
}) {
  const [rows, setRows] = useState<Request[] | null>(null),
    [next, setNext] = useState<string | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const opened = useRef(false);
  const read = useCallback(async (cursor?: string | null) => {
    opened.current = true;
    const current = ++epoch.current;
    setRows(null);
    setNext(null);
    setBusy(true);
    setError("");
    try {
      const r = await api.get<{ items: Request[]; nextCursor: string | null }>(
        path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      );
      if (current === epoch.current) {
        setRows(r.items);
        setNext(r.nextCursor);
      }
    } catch (e) {
      if (current === epoch.current) {
        setRows(null);
        setNext(null);
        setError(failure(e));
      }
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }, [api]);
  useEffect(() => {
    const recheck = () => {
      if (!opened.current) return;
      if (document.visibilityState === "hidden") {
        epoch.current++;
        setRows(null);
        setNext(null);
        setBusy(false);
      } else {
        void read();
      }
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [read]);
  return (
    <section className="op-panel">
      <h2>팀 문서 요청</h2>
      <button type="button" disabled={busy} onClick={() => void read()}>
        문서 요청 조회
      </button>
      {error && <p role="alert">{error}</p>}
      {rows?.length === 0 && <p>현재 표시할 문서 요청이 없습니다.</p>}
      <ul>
        {rows?.map((item) => (
          <RequestAnswer
            key={item.id}
            item={item}
            api={api}
            spaceId={spaceId}
            canCreate={canCreate}
            refresh={() => read()}
          />
        ))}
      </ul>
      {next && (
        <button type="button" disabled={busy} onClick={() => void read(next)}>
          다음 문서 요청
        </button>
      )}
    </section>
  );
}
