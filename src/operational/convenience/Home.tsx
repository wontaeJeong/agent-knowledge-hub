import { useCallback, useEffect, useRef, useState } from "react";
import { convenienceHref } from "./route";
import { Button } from "../../ui/primitives";
import { ApiError, type OperationalApi } from "../api";
import { personalFailure, usePersonalKey } from "./personal-client";
import { useCurrentListFocus } from "./list-focus";
import "./personal.css";
import "./Home.css";
type Widget =
  | "recent"
  | "favorites"
  | "drafts"
  | "requests"
  | "revisions"
  | "reviews"
  | "failedJobs"
  | "accessRequests";
interface Item {
  id: string;
  title: string;
  state: string;
  href: string;
  assigned?: boolean;
  stale?: boolean;
}
interface Page {
  status: "ready" | "error";
  items: Item[];
  nextCursor: string | null;
  partial?: boolean;
  restricted?: true;
}
type Summary = Record<Widget, Page> & {
  firstActionUnavailable?: true;
  firstAction?: "search" | "search-personal" | "upload";
};
const labels: Record<Widget, string> = {
  recent: "최근 문서",
  favorites: "즐겨찾기",
  drafts: "내 초안",
  requests: "내가 요청한 검토",
  revisions: "수정 요청",
  reviews: "담당 · 검토 가능한 변경",
  failedJobs: "실패 작업",
  accessRequests: "내 접근 요청",
};
const states: Record<string, string> = {
  "access-pending": "접근 검토 대기",
  "access-approved": "접근 승인",
  "access-rejected": "접근 반려",
  "disclosure-submitted": "초안 공개 승인 · 지식 검토 요청됨",
  "disclosure-pending": "초안 공개 검토 대기",
  "disclosure-pending-confirmation": "개인 공개 확인 대기",
  "disclosure-approved": "초안 공개 승인 · 지식 검토 전",
  "disclosure-rejected": "초안 공개 반려",
  pending: "검토 대기",
  approved: "승인됨 · 발행 전",
  published: "발행됨",
  rejected: "반려됨",
  conflict: "충돌",
  dead: "실패",
  queued: "재시도 대기",
  succeeded: "완료",
  cancelled: "취소됨",
};
export interface HomeProps {
  api: OperationalApi;
  spaceId: string;
  principalId: string;
  capabilities: readonly string[];
  tasksOnly?: boolean;
  landingReady?: boolean;
  onError?: (e: unknown) => void;
  onNavigate?: (href: string) => boolean | void;
}
export function Home(props: HomeProps) {
  const key = usePersonalKey(
    props.api,
    `${props.spaceId}:${props.principalId}:${props.capabilities.join(",")}:${props.tasksOnly}`,
  );
  return <HomeSession key={key} {...props} />;
}
function HomeSession({
  api,
  tasksOnly,
  spaceId,
  landingReady = true,
  onError,
  onNavigate,
  capabilities,
}: HomeProps) {
  const [summary, setSummary] = useState<Summary | null>(null),
    [error, setError] = useState(""),
    [checkingSummary, setCheckingSummary] = useState(false);
  const reading = useRef(false);
  const active = useRef(false),
    seq = useRef(0),
    handler = useRef(onError);
  handler.current = onError;
  const refresh = useCallback(
    async (background = false) => {
      if (background && reading.current) return;
      reading.current = true;
      setCheckingSummary(true);
      const n = ++seq.current;
      if (!background) setSummary(null);
      setError("");
      try {
        const h = await api.get<Summary>("/convenience/home");
        if (active.current && n === seq.current) setSummary(h);
      } catch (e) {
        if (active.current && n === seq.current) {
          setError(personalFailure(e));
          handler.current?.(e);
        }
      } finally {
        if (active.current && n === seq.current) {
          reading.current = false;
          setCheckingSummary(false);
        }
      }
    },
    [api],
  );
  useEffect(() => {
    active.current = true;
    void refresh();
    return () => {
      active.current = false;
      seq.current++;
    };
  }, [refresh]);
  const firstPages =
    summary &&
    (Object.keys(labels) as Widget[]).every(
      (k) =>
        !summary[k]?.nextCursor &&
        !summary[k]?.items.some((item) => k !== "reviews" || item.assigned),
    );
  const uncertain =
    summary &&
    ((Object.keys(labels) as Widget[]).some(
      (k) => summary[k]?.status === "error" && !summary[k]?.restricted,
    ) ||
      summary.firstActionUnavailable);
  const watch = !!(
    !tasksOnly &&
    firstPages &&
    (summary?.firstAction || uncertain)
  );
  const recheck = useCallback(() => {
    void refresh(true);
  }, [refresh]);
  useEffect(() => {
    if (!watch) return;
    const verify = () => {
      if (document.visibilityState !== "hidden") recheck();
      else setCheckingSummary(true);
    };
    window.addEventListener("focus", verify);
    document.addEventListener("visibilitychange", verify);
    const timer = window.setInterval(verify, 30000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", verify);
      document.removeEventListener("visibilitychange", verify);
    };
  }, [watch, recheck]);
  const focus = useCurrentListFocus<HTMLDivElement>({
    rowSelector: "[data-home-item]",
    fallbackSelector: "[data-home-summary-fallback]",
    message: "목록이 변경되어 홈 안내로 초점을 옮겼습니다.",
  });
  const widgets = (Object.keys(labels) as Widget[]).filter(
    (k) => !tasksOnly || !["recent", "favorites"].includes(k),
  );
  return (
    <div ref={focus.container} onFocusCapture={focus.onFocusCapture}>
      {focus.notice && <p role="status">{focus.notice}</p>}
      <p tabIndex={-1} data-home-summary-fallback>
        읽음은 업무 완료를 뜻하지 않습니다. 검토 승인과 실제 발행은 별도
        단계입니다.
      </p>
      {error ? (
        <section className="op-panel" role="alert">
          <p>{error}</p>
          <Button onClick={() => void refresh()}>홈 다시 불러오기</Button>
        </section>
      ) : !summary ? (
        <p role="status">내 문서와 작업을 불러오는 중…</p>
      ) : (
        <div className="op-personal-documents personal-home">
          {!tasksOnly &&
            landingReady &&
            !checkingSummary &&
            summary.firstAction && (
              <HomeFirstAction
                current={summary}
                capabilities={capabilities}
                spaceId={spaceId}
                onNavigate={onNavigate}
              />
            )}
          {widgets.map((widget) => (
            <HomeWidget
              key={widget}
              widget={widget}
              refreshSummary={watch ? recheck : undefined}
              initial={summary[widget]}
              api={api}
              onError={onError}
              onNavigate={onNavigate}
              capabilities={capabilities}
            />
          ))}
        </div>
      )}
    </div>
  );
}
function HomeFirstAction({
  current,
  capabilities,
  spaceId,
  onNavigate,
}: Pick<HomeProps, "capabilities" | "spaceId" | "onNavigate"> & {
  current: Summary;
}) {
  const action = current?.firstAction;
  if (
    !action ||
    !capabilities.includes("knowledge.read") ||
    (action === "upload" && !capabilities.includes("source.create"))
  )
    return null;
  if (
    !(Object.keys(labels) as Widget[]).every((k) => {
      const p = current[k];
      return (
        p &&
        (p.status === "ready" ||
          (k === "drafts" &&
            p.restricted &&
            !capabilities.includes("draft.write"))) &&
        !p.partial &&
        !p.nextCursor &&
        !p.items.some((item) => k !== "reviews" || item.assigned)
      );
    })
  )
    return null;
  const upload = action === "upload";
  const href = convenienceHref(
    upload
      ? { kind: "console", spaceId, tab: "imports" }
      : { kind: "section", spaceId, section: "search" },
  );
  return (
    <section className="op-panel home-first-action" aria-label="첫 행동">
      <h2>이 공간에서 시작하기</h2>
      <a
        className="button primary"
        href={href}
        onClick={(e) => {
          if (onNavigate?.(href) === false) e.preventDefault();
        }}
      >
        {upload
          ? "첫 자료 올리기"
          : action === "search-personal"
            ? "내 문서 찾기"
            : "팀 문서 찾기"}
      </a>
    </section>
  );
}
function HomeWidget({
  widget,
  refreshSummary,
  initial,
  api,
  onError,
  onNavigate,
  capabilities,
}: {
  widget: Widget;
  refreshSummary?: () => void;
  initial: Page;
  api: OperationalApi;
  onError?: HomeProps["onError"];
  onNavigate?: HomeProps["onNavigate"];
  capabilities: readonly string[];
}) {
  const [page, setPage] = useState(initial),
    [busy, setBusy] = useState(false),
    [checking, setChecking] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    setPage(initial);
  }, [initial]);
  const live = useRef(true),
    seq = useRef(0),
    requested = useRef<string | null>(null),
    backgroundRequest = useRef<number | null>(null),
    handler = useRef(onError);
  handler.current = onError;
  const focus = useCurrentListFocus<HTMLElement>({
    rowSelector: "[data-home-item]",
    fallbackSelector: "[data-home-fallback]",
    message: "목록이 변경되어 현재 항목으로 초점을 옮겼습니다.",
  });
  const read = useCallback(
    async (cursor: string | null = requested.current, background = false) => {
      // Repeated focus/visibility/timer events must not supersede a slow check
      // forever: its timeout/error must be allowed to clear the current rows.
      if (refreshSummary) {
        if (!background) refreshSummary();
        return;
      }
      if (background && backgroundRequest.current === seq.current) return;
      requested.current = cursor;
      const n = ++seq.current;
      backgroundRequest.current = background ? n : null;
      setChecking(background);
      setError("");
      if (!background) {
        setBusy(true);
        setPage({ status: "error", items: [], nextCursor: null });
      }
      try {
        const result = await api.get<Page>(
          `/convenience/home?${new URLSearchParams({ widget, ...(cursor ? { cursor } : {}) })}`,
        );
        if (live.current && n === seq.current) setPage(result);
      } catch (e) {
        if (live.current && n === seq.current) {
          setPage({ status: "error", items: [], nextCursor: null });
          setError(personalFailure(e));
          if (e instanceof ApiError && e.status === 401) handler.current?.(e);
        }
      } finally {
        if (live.current && n === seq.current) {
          backgroundRequest.current = null;
          setBusy(false);
          setChecking(false);
        }
      }
    },
    [api, widget, refreshSummary],
  );
  useEffect(() => {
    live.current = true;
    if (refreshSummary)
      return () => {
        live.current = false;
        seq.current++;
      };
    const reload = () => {
      if (document.visibilityState !== "hidden")
        void read(requested.current, true);
    };
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", reload);
    const timer = setInterval(reload, 30000);
    return () => {
      live.current = false;
      seq.current++;
      clearInterval(timer);
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", reload);
    };
  }, [read, refreshSummary]);
  const permitted = widget !== "drafts" || capabilities.includes("draft.write");
  return (
    <section
      ref={focus.container}
      onFocusCapture={focus.onFocusCapture}
      className="op-panel personal-library"
      data-home-widget={widget}
      aria-busy={busy || checking}
    >
      <h2 tabIndex={-1} data-home-fallback>
        {labels[widget]}
      </h2>
      {focus.notice && <p role="status">{focus.notice}</p>}
      {checking && (
        <p role="status">현재 페이지의 권한과 상태를 확인하는 중…</p>
      )}
      {busy ? (
        <p role="status">불러오는 중…</p>
      ) : page.status === "error" ? (
        <p role={page.restricted && !permitted ? undefined : "alert"}>
          {page.restricted && !permitted
            ? "초안 작성 권한이 없습니다."
            : error || "목록을 불러오지 못했습니다."}
        </p>
      ) : (
        <>
          {!page.items.length && (
            <p>
              {page.partial
                ? "현재 구간에 표시할 항목이 없습니다. 다음 구간을 확인하세요."
                : "항목이 없습니다."}
            </p>
          )}
          <ul className="personal-library-list personal-home-list">
            {page.items.map((item) => (
              <li key={item.id} data-home-item={item.id}>
                <div>
                  {permitted ? (
                    <a
                      href={item.href}
                      onClick={(e) => {
                        if (onNavigate?.(item.href) === false)
                          e.preventDefault();
                      }}
                    >
                      {item.title}
                    </a>
                  ) : (
                    <span>{item.title}</span>
                  )}
                  <p>
                    {states[item.state] ?? item.state}
                    {item.assigned ? " · 담당 검토" : ""}
                    {item.stale ? " · 기준 변경 · 재검토 필요" : ""}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="op-actions">
        <Button disabled={busy} onClick={() => void read()}>
          {page.status === "error" ? "다시 시도" : "새로 고침"}
        </Button>
        {requested.current && (
          <Button disabled={busy} onClick={() => void read(null)}>
            처음부터
          </Button>
        )}
        {page.nextCursor && (
          <Button disabled={busy} onClick={() => void read(page.nextCursor)}>
            다음 25개
          </Button>
        )}
      </div>
    </section>
  );
}
