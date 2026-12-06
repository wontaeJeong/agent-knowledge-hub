import { OutcomeCorrectionPanel } from "./convenience/OutcomeCorrections";
import { SpaceSwitcher } from "./SpaceSwitcher";
import { ReviewComparison } from "./ReviewComparison";
import { AuthorityDetails, type AuthorityComparison } from "./AuthorityPolicy";
import { DocumentRequestQueue } from "./convenience/DocumentRequests";
import { Home } from "./convenience/Home";
import { MyTasks } from "./convenience/MyTasks";
import { DocumentComposer } from "./convenience/DocumentComposer";
import { DocumentSnapshot } from "./convenience/DocumentSnapshot";
import { GlobalSearch } from "./convenience/QuickOpen";
import { SavedViews, viewHref } from "./convenience/SavedViews";
import { type SearchHandoff } from "./convenience/SearchPage";
import type { SearchItem } from "./convenience/search-client";
import { PersonalLibrary } from "./convenience/PersonalLibrary";
import { NotificationBell } from "./convenience/NotificationBell";
import { NotificationInbox } from "./convenience/NotificationInbox";
import {
  QuestionScopeFields,
  serializeQuestionScope,
  type QuestionScopeValue,
} from "./question-scope";
import { PublicationSchedule } from "./scheduled-publication";
import { ReviewRejection } from "./review-rejection";
import { convenienceHref, parseConvenienceLocation } from "./convenience/route";
import {
  convenienceSections,
  type ConvenienceLocation,
} from "./convenience/types";
import { ReviewSelection } from "./convenience/ReviewSelection";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown, type ImagePreview } from "../ui/Markdown";
import {
  ApiError,
  OperationalApi,
  pageItems,
  snapshotPath,
  documentHref,
  resumeWorkspaceLink,
} from "./api";
import type { Identity } from "./api";
import type { UsageSummary } from "../domain/usage";
import type { Source } from "../domain/types";
import type { Answer, Draft, Issue } from "../domain/wiki";
import { Button, Badge } from "../ui/primitives";
import { ConsoleShell } from "./ConsoleShell";
import { Overview } from "./Overview";
import { DiscoveryDashboard } from "./DiscoveryDashboard";
import { consoleLabel, summarizeConsole } from "./console";
import type { ConsoleTab } from "./console";
import { PreviewApi } from "./preview";
import "./styles.css";
import { SourceLifecycle } from "./workflows";
import { VersionsPanel, RestoreRelationChanges, type RestoreRelationItem } from "./versions";
import { QuestionsWorkbench } from "./questions";
import { AccessPanel } from "./access";
import { PolicyManager } from "./policy";
import { OperationsPanel } from "./operations";
import { TracePanel } from "./traces";
import { GovernanceWorkbench } from "./governance";
import { StoragePanel } from "./storage";
import { RefinementPanel } from "./refinement";
import { JobsPanel } from "./jobs";
import { IdentityManager, identityApiAdapter } from "./identity";
import { NotificationPanel } from "./notifications";
import { ToolCollectorPanel } from "./ToolCollectorPanel";
import { resolveJob, isJobReceipt } from "./jobs-client";

interface PublishedPage {
  id: string;
  category?: string;
  title: string;
  summary: string;
  version: number;
  content?: string;
  scope?: string;
  currentRecommendation?: boolean | null;
  reviewOverdue?: boolean | null;
  lifecycle?: string | null;
  effectiveFrom?: string | null;
  replacementId?: string | null;
}
interface ChangeSet {
  authorityComparisons?: AuthorityComparison[];
  reviewFeedback?: { reason: string; recordedBy: string; recordedAt: string };
  evolutionReason?: string;
  candidates?: {
    pageId: string;
    key: string;
    value: string;
    kind: string;
    conditions: Record<string, string>;
    validFrom: string | null;
    validTo: string | null;
    uncertainty: string;
    sourceId: string;
    sourceVersion: string;
    location: { start: number; end: number; quote: string };
  }[];
  restoreRelationChanges?: RestoreRelationItem[];
  reviewWarnings?: {
    pageId: string;
    key: string;
    code: "PROPERTY_REQUIRED";
    mode: "warn" | "block";
  }[];
  id: string;
  hash: string;
  status: string;
  updates: Draft[];
  triage?: string;
  proposedBy?: string;
}
interface Job {
  id: string;
  status: string;
  kind?: string;
  operation?: string;
  error?: string;
  error_code?: string;
}
const UsageReport = lazy(() =>
  import("../features/UsageDashboard").then((m) => ({
    default: m.UsageReport,
  })),
);
const Management = lazy(() =>
  import("./ManagementPreview").then((m) => ({ default: m.Management })),
);
const ImportWorkbench = lazy(() => import("./ImportWorkbench"));
const BoardsWorkbench = lazy(() => import("./BoardsWorkbench"));
const AgentCredentials = lazy(() => import("./AgentCredentials"));
const ModelAssessment = lazy(() => import("./ModelAssessment"));
const AccessManager = lazy(() => import("./AccessManager"));
const ImportPreview = lazy(() =>
  import("./ImportPreview").then((m) => ({ default: m.ImportPreview })),
);
function ListPager({
  page,
  count,
  change,
}: {
  page: number;
  count: number;
  change: (page: number) => void;
}) {
  if (count <= 25) return null;
  return (
    <div className="op-actions">
      <Button disabled={!page} onClick={() => change(page - 1)}>
        이전 25건
      </Button>
      <span>
        {page + 1} / {Math.ceil(count / 25)} · 전체 {count}건
      </span>
      <Button
        disabled={(page + 1) * 25 >= count}
        onClick={() => change(page + 1)}
      >
        다음 25건
      </Button>
    </div>
  );
}
const statusLabels: Record<string, string> = {
  pending: "검토 대기",
  approved: "승인됨",
  published: "발행됨",
  rejected: "반려됨",
  conflict: "충돌",
  queued: "대기",
  running: "실행 중",
  succeeded: "완료",
  failed: "실패",
  cancelled: "취소됨",
};

export default function OperationalApp({
  preview = false,
}: {
  preview?: boolean;
}) {
  const [spaceId, setSpaceId] = useState(() => {
    try {
      const remembered = preview
        ? null
        : sessionStorage.getItem("akh-login-return");
      if (!preview) sessionStorage.removeItem("akh-login-return");
      const params = new URLSearchParams(window.location.search);
      if (
        remembered &&
        ![
          "space",
          "document",
          "section",
          "draft",
          "view",
          "version",
          "anchor",
          "targetKind",
          "targetId",
        ].some((key) => params.has(key)) &&
        !window.location.hash
      ) {
        const restored = resumeWorkspaceLink(remembered);
        if (restored) window.history.replaceState(null, "", restored);
      }
    } catch {
      /* Storage-blocked browsers still use the server's fixed safe app redirect. */
    }
    const value =
      new URLSearchParams(window.location.search).get("space") ?? "";
    return /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : "";
  });
  return (
    <OperationalWorkspace
      key={`${preview}:${spaceId}`}
      preview={preview}
      spaceId={spaceId}
      onRestoreSpace={setSpaceId}
      onSpace={(id) => {
        if (
          !window.dispatchEvent(
            new Event("akh:before-navigate", { cancelable: true }),
          )
        )
          return;
        const current = parseConvenienceLocation(
          window.location.search,
          window.location.hash,
        );
        window.history.replaceState(
          null,
          "",
          convenienceHref(
            {
              kind: "console",
              spaceId: id,
              tab: current.kind === "console" ? current.tab : "overview",
            },
            preview ? "preview" : "workspace",
          ),
        );
        setSpaceId(id);
      }}
    />
  );
}
function OperationalWorkspace({
  preview,
  spaceId,
  onSpace,
  onRestoreSpace,
}: {
  preview: boolean;
  spaceId: string;
  onSpace: (id: string) => void;
  onRestoreSpace: (id: string) => void;
}) {
  const api = useMemo<OperationalApi>(
    () => (preview ? new PreviewApi() : new OperationalApi("", spaceId)),
    [preview, spaceId],
  );
  const readAttachment = useCallback(
    (blobId: string) =>
      api.get<ImagePreview>(`/storage/blobs/${blobId}/preview`),
    [api],
  );
  const policyApi = useCallback(
    <T,>(path: string, options?: { method: string; body: unknown }) =>
      api.request<T>(
        path.replace(/^\/api\/v1(?=\/|$)/, ""),
        options?.method ?? "GET",
        options?.body,
      ),
    [api],
  );
  const requestEpoch = useRef(0),
    loadSequence = useRef(0),
    currentScope = useRef("");
  const waitAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    waitAbort.current = controller;
    return () => controller.abort();
  }, [api]);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const savedApi=useMemo(()=>identity && !preview ? api.forSavedViews(identity) : null,
    [api,preview,identity?.workspaceId,identity?.principalId,identity?.csrfToken]);
  const [searchHandoff, setSearchHandoff] = useState<SearchHandoff | null>(null);
  const searchHandoffRevision = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [location, setLocation] = useState<ConvenienceLocation>(() =>
    parseConvenienceLocation(window.location.search, window.location.hash),
  );
  const locationTab = (value: ConvenienceLocation): ConsoleTab => {
    if (value.kind === "invalid") return "home";
    if (value.kind === "console") return value.tab;
    if (value.kind === "document") return "workflows";
    if (value.kind === "share") return "query";
    if (value.section === "tasks" && value.targetKind)
      return value.targetKind === "review"
        ? "review"
        : value.targetKind === "job"
          ? "jobs"
          : "lifecycle";
    return value.section;
  };
  const [tab, setTab] = useState<ConsoleTab>(() => locationTab(location));
  const navigate = useCallback(
    (next: ConsoleTab) => {
      if (
        !window.dispatchEvent(
          new Event("akh:before-navigate", { cancelable: true }),
        )
      )
        return false;
      const section = convenienceSections.find((section) => section === next);
      const nextLocation: ConvenienceLocation =
        section && (spaceId || identity?.workspaceId)
          ? {
              kind: "section",
              spaceId: spaceId || identity!.workspaceId,
              section,
            }
          : { kind: "console", ...(spaceId ? { spaceId } : {}), tab: next };
      setLocation(nextLocation);
      setTab(next);
      window.history.pushState(
        null,
        "",
        convenienceHref(nextLocation, preview ? "preview" : "workspace"),
      );
      requestAnimationFrame(() => {
        document.getElementById("op-main")?.focus();
        window.scrollTo(0, 0);
      });
      return true;
    },
    [spaceId, identity?.workspaceId, preview],
  );
  useEffect(() => {
    const onLocation = () => {
      if (
        !window.dispatchEvent(
          new Event("akh:before-navigate", { cancelable: true }),
        )
      ) {
        if (location.kind !== "invalid")
          window.history.pushState(
            null,
            "",
            convenienceHref(location, preview ? "preview" : "workspace"),
          );
        return;
      }
      const next = parseConvenienceLocation(
        window.location.search,
        window.location.hash,
      );
      const restored =
        new URLSearchParams(window.location.search).get("space") ?? "";
      const restoredSpace = /^[a-zA-Z0-9_-]{1,100}$/.test(restored)
        ? restored
        : "";
      if (restoredSpace !== spaceId) {
        // Remount the authenticated API owner before resolving any protected ID.
        onRestoreSpace(restoredSpace);
        return;
      }
      setLocation(next);
      setTab(locationTab(next));
    };
    window.addEventListener("hashchange", onLocation);
    window.addEventListener("popstate", onLocation);
    return () => {
      window.removeEventListener("hashchange", onLocation);
      window.removeEventListener("popstate", onLocation);
    };
  }, [location, spaceId, onRestoreSpace, preview]);
  const openSavedView = (id?:string) => {
    if(!identity || !window.dispatchEvent(new Event("akh:before-navigate",{cancelable:true}))) return;
    window.history.pushState(null,"",viewHref(identity.workspaceId,id));
    setLocation({kind:"section",section:"saved-views",spaceId:identity.workspaceId,view:id});
    setTab("saved-views");
    requestAnimationFrame(()=>document.getElementById("op-main")?.focus());
  };
  const openSearchDocument = (item: SearchItem) => {
    if (
      !identity ||
      !window.dispatchEvent(new Event("akh:before-navigate", { cancelable: true }))
    ) return false;
    const next: ConvenienceLocation = {
      kind: "document",
      spaceId: identity.workspaceId,
      document: item.pageId,
      ...(item.historical ? { version: item.version } : {}),
    };
    setLocation(next);
    setTab("workflows");
    window.history.pushState(null, "", convenienceHref(next));
    requestAnimationFrame(() => {
      document.getElementById("op-main")?.focus();
      window.scrollTo(0, 0);
    });
    return true;
  };
  const target =
    location.kind === "section" &&
    location.section === "tasks" &&
    location.targetKind
      ? location
      : undefined;
  const pendingDestination =
    (location.kind === "section" && !target && !["home","tasks","favorites","recent","subscriptions","search","compose","saved-views"].includes(location.section));
  const [pages, setPages] = useState<PublishedPage[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [changes, setChanges] = useState<ChangeSet[]>([]);
  const [members, setMembers] = useState<
    { principalId: string; role: string }[]
  >([]);
  const [selectedReaders, setSelectedReaders] = useState<string[]>([]);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [executionIdentities, setExecutionIdentities] = useState<
      { workspaceId: string; principalId: string; credentialId: string }[]
    >([]),
    [directoryConfigured, setDirectoryConfigured] = useState(false);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [answer, updateAnswer] = useState<
    | (Answer & {
        temporalMode?: string;
        asOf?: string;
        workspaceId?: string;
        queryScope?: { topic?: string; periodFrom?: string; periodTo?: string };
      })
    | null
  >(null);
  const answerRef = useRef<Answer | null>(null);
  const setAnswer = useCallback((value: Answer | null) => {
    answerRef.current = value;
    updateAnswer(value);
  }, []);
  const [snapshot, setSnapshot] = useState<{
    title: string;
    version: { number: number; content: string };
  } | null>(null);
  const [model, setModel] = useState<{
    configured: boolean;
    model: string | null;
  }>({ configured: false, model: null });
  const [mode, setMode] = useState<"model" | "offline">(
    preview ? "offline" : "model",
  );
  const [search, setSearch] = useState("");
  const [recommendationFilter, setRecommendationFilter] = useState<
    "all" | "current" | "not-current" | "unknown"
  >("all");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [question, setQuestion] = useState("");
  const [questionScope, setQuestionScope] = useState<QuestionScopeValue>({
    topic: "",
    historical: false,
    from: "",
    to: "",
  });
  const [sourcePage, setSourcePage] = useState(0);
  const [changePage, setChangePage] = useState(0);
  const [jobPage, setJobPage] = useState(0);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [usageDays, setUsageDays] = useState<7 | 14 | 30 | 90>(7);
  const [usageError, setUsageError] = useState("");
  const [usageRetry, setUsageRetry] = useState(0);
  const [dataReady, setDataReady] = useState(false);
  const clearProtected = useCallback(
    (
      reason = "세션이 만료되어 보호된 화면과 작성 중인 입력을 비웠습니다. 다시 로그인하세요.",
    ) => {
      requestEpoch.current++;
      loadSequence.current++;
      setDataReady(false);
      currentScope.current = "";
      setIdentity(null);
      setSearchHandoff(null);
      const safeLocation: ConvenienceLocation = {
        kind: "console",
        ...(spaceId ? { spaceId } : {}),
        tab: "overview",
      };
      setLocation(safeLocation);
      setTab("overview");
      window.history.replaceState(
        null,
        "",
        convenienceHref(safeLocation, preview ? "preview" : "workspace"),
      );
      setPages([]);
      setSources([]);
      setChanges([]);
      setMembers([]);
      setJobs([]);
      setExecutionIdentities([]);
      setDirectoryConfigured(false);
      setAnswer(null);
      setSnapshot(null);
      setUsage(null);
      setIssues(null);
      setTitle("");
      setContent("");
      setQuestion("");
      setQuestionScope({ topic: "", historical: false, from: "", to: "" });
      setSelectedReaders([]);
      setSelectedSources([]);
      setModel({ configured: false, model: null });
      setSearch("");
      setNotice(reason);
    },
    [],
  );

  useEffect(() => {
    api.onExpired(clearProtected);
    return () => {
      requestEpoch.current++;
      loadSequence.current++;
      api.onExpired(undefined);
    };
  }, [api, clearProtected]);

  const personalLanding = !preview && ["home", "tasks"].includes(tab) && !target;
  const publishedList = !preview && tab === "knowledge";
  const standaloneRead = !preview && (personalLanding || publishedList || ["search","favorites","recent","subscriptions","saved-views"].includes(tab) || location.kind === "document");
  const readDocumentOptions = standaloneRead && location.kind === "document" && location.version === undefined && !location.anchor;
  const [optionsError, setOptionsError] = useState(false);
  const [optionsRetry, setOptionsRetry] = useState(0);
  useEffect(() => {
    if (!dataReady || !identity || !readDocumentOptions) return;
    let active = true;
    setOptionsError(false);
    api.pageSummaries<PublishedPage>().then(result => {
      if (active) setPages(result.items);
    }).catch(e => {
      if (!active) return;
      setPages([]);
      if (e instanceof ApiError && e.status === 403)
        clearProtected("문서 목록 접근 권한이 변경되어 보호 내용을 비웠습니다.");
      else setOptionsError(true);
    });
    return () => { active = false; };
  }, [api, clearProtected, identity, dataReady, readDocumentOptions, optionsRetry]);
  const PersonalLanding = tab === "tasks" ? MyTasks : Home;
  const load = useCallback(async () => {
    let epoch = requestEpoch.current;
    let sequence = ++loadSequence.current;
    const isCurrent = () =>
      epoch === requestEpoch.current && sequence === loadSequence.current;
    setDataReady(false);
    setPages([]);
    setSources([]);
    setChanges([]);
    setIssues(null);
    setSelectedSources([]);
    setSnapshot(null);
    try {
      const current = await api.me();
      if (!isCurrent()) return;
      const nextScope = current.principalId + "\0" + current.workspaceId;
      if (currentScope.current && currentScope.current !== nextScope) {
        clearProtected(
          "사용자 또는 공간이 바뀌어 이전 보호 내용을 비웠습니다.",
        );
        epoch = requestEpoch.current;
        sequence = loadSequence.current;
      }
      const capabilities = current.capabilities ?? [];
      if (
        !preview &&
        current.capabilities &&
        !capabilities.includes("knowledge.read")
      ) {
        clearProtected(
          "현재 공간의 내용 열람 권한이 없어 보호 내용과 입력을 비웠습니다.",
        );
        epoch = requestEpoch.current;
        sequence = loadSequence.current;
        setIdentity(current);
        currentScope.current = nextScope;
        setTab("access");
        return;
      }
      if (standaloneRead) {
        if (publishedList) {
          const result = await api.pageSummaries<PublishedPage>();
          if (!isCurrent()) return;
          setPages(result.items);
          setPageNumber(0);
        }
        setIdentity(current);
        currentScope.current = nextScope;
        setDataReady(true);
        return;
      }
      const [p, s, c, m, j, config, executors] =
        await Promise.all([
          api.pageSummaries<PublishedPage>(),
          preview ||
          !current.capabilities ||
          capabilities.includes("changeset.propose") ||
          (current.legacyAccess && capabilities.includes("knowledge.read"))
            ? api.get<{ items: Source[] }>("/sources")
            : Promise.resolve({ items: [] }),
          preview ||
          !current.capabilities ||
          capabilities.includes("queue.triage")
            ? api.get<{ items: ChangeSet[] }>("/changesets")
            : Promise.resolve({ items: [] }),
          preview ||
          !current.capabilities ||
          capabilities.includes("space.admin")
            ? api.get<{ items: { principalId: string; role: string }[] }>(
                "/members",
              )
            : Promise.resolve({
                items: [
                  { principalId: current.principalId, role: current.role },
                ],
              }),
          api.get<{ items: Job[] }>(
            capabilities.includes("jobs.read") ? "/jobs-v2" : "/jobs",
          ),
          api.get<{ configured: boolean; model: string | null }>("/model"),
          capabilities.includes("jobs.manage")
            ? api.get<{
                items: {
                  workspaceId: string;
                  principalId: string;
                  credentialId: string;
                }[];
                directoryConfigured: boolean;
              }>("/execution-identities")
            : Promise.resolve({ items: [], directoryConfigured: false }),
        ]);
      if (!isCurrent()) return;
      const savedAnswer = answerRef.current;
      if (savedAnswer && !preview) {
        try {
          const fresh = await api.get<Answer>(
            `/answers/${encodeURIComponent(savedAnswer.id)}`,
          );
          if (isCurrent()) setAnswer(fresh);
        } catch (e) {
          if (!isCurrent()) return;
          if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
            setAnswer(null);
            setSnapshot(null);
            setNotice(
              "근거·버전·접근 범위가 바뀌어 이전 답변을 가렸습니다. 다시 질문하세요.",
            );
          } else throw e;
        }
      }
      if (!isCurrent()) return;
      setIdentity(current);
      currentScope.current = nextScope;
      setPages(p.items);
      setPageNumber(0);
      setSources(s.items);
      setChanges(c.items);
      setMembers(m.items);
      setJobs(j.items);
      setExecutionIdentities(executors.items);
      setDirectoryConfigured(executors.directoryConfigured);
      setModel(config);
      setDataReady(true);
    } catch (e) {
      if (isCurrent()) {
        setAnswer(null);
        throw e;
      }
    }
  }, [api, preview, clearProtected, setAnswer, standaloneRead, publishedList]);
  useEffect(() => {
    let active = true;
    let authenticated = false;
    const epoch = requestEpoch.current;
    api
      .me()
      .then(async (me) => {
        if (!active || epoch !== requestEpoch.current) return;
        authenticated = true;
        setIdentity(me);
        setSelectedReaders([me.principalId]);
        await load();
      })
      .catch((e: unknown) => {
        if (!active || epoch !== requestEpoch.current) return;
        if (e instanceof ApiError && e.status === 401) {
          if (authenticated) {
            clearProtected();
            setError(e.message);
          }
        } else setError(e instanceof Error ? e.message : "서버 연결 실패");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, load, clearProtected]);
  const recheckViewIdentity=useCallback(()=>{
    clearProtected("로그인 세션이 변경되어 현재 사용자를 다시 확인합니다.");
    void load();
  },[clearProtected,load]);
  useEffect(()=>{
    savedApi?.onExpired(recheckViewIdentity);
    savedApi?.onReadAccessLost(()=>{
      clearProtected("현재 공간의 내용 열람 권한이 없어 보호 내용과 입력을 비웠습니다.");
      void load();
    });
    return ()=>{
      savedApi?.onExpired(undefined);
      savedApi?.onReadAccessLost(undefined);
    };
  },[savedApi,recheckViewIdentity,clearProtected,load]);
  const perform = async (action: () => Promise<void>, refresh = true) => {
    const epoch = requestEpoch.current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (refresh && epoch === requestEpoch.current && action !== load) await load();
    } catch (e) {
      if (epoch !== requestEpoch.current) return;
      if (e instanceof ApiError && e.status === 401) {
        clearProtected();
      }
      setError(e instanceof Error ? e.message : "요청에 실패했습니다.");
    } finally {
      setBusy(false);
    }
  };
  const completedJob = async <T,>(value: unknown): Promise<T> => {
    const epoch = requestEpoch.current;
    const result = await resolveJob<T>(api, value, {
      signal: waitAbort.current?.signal,
      expectQueued: !!identity?.capabilities?.includes("jobs.read"),
      onProgress: (job) => {
        if (epoch === requestEpoch.current)
          setNotice(
            `작업 ${job.id} · ${job.status === "queued" ? "대기" : job.status === "running" ? "실행 중" : job.status === "succeeded" ? "실행 종료" : job.status} — 승인·발행 완료와 별개입니다.`,
          );
      },
    });
    if (epoch !== requestEpoch.current)
      throw new ApiError(
        "사용자·권한이 바뀌어 이전 결과를 표시하지 않았습니다.",
        401,
        "UNAUTHENTICATED",
      );
    return result;
  };
  useEffect(() => {
    if (!identity || preview) return;
    const shareId =
      location.kind === "share"
        ? location.share
        : location.kind === "document"
          ? location.share
          : undefined;
    if (!shareId) return;
    let active = true;
    const epoch = requestEpoch.current;
    setSnapshot(null);
    setError("");
    void api
      .get<{ id: string; version: number; content: string }>(
        `/shares/${encodeURIComponent(shareId)}`,
      )
      .then((s) => {
        if (active && epoch === requestEpoch.current)
          setSnapshot({
            title: s.id,
            version: { number: s.version, content: s.content },
          });
      })
      .catch((e) => {
        if (!active || epoch !== requestEpoch.current) return;
        if (e instanceof ApiError && e.status === 401) clearProtected();
        setError(e instanceof Error ? e.message : "공유를 열 수 없습니다.");
      });
    return () => {
      active = false;
    };
  }, [api, preview, identity?.principalId, clearProtected, location]);
  useEffect(() => {
    if (
      !identity ||
      !["overview", "usage"].includes(tab) ||
      (!preview &&
        identity.capabilities &&
        !identity.capabilities.includes("usage.read_aggregate"))
    )
      return;
    let active = true;
    setUsage(null);
    const epoch = requestEpoch.current;
    setUsageError("");
    api
      .get<UsageSummary>(`/usage?days=${tab === "overview" ? 7 : usageDays}`)
      .then((data) => {
        if (active && epoch === requestEpoch.current) setUsage(data);
      })
      .catch((e: unknown) => {
        // An obsolete tab response must still revoke the session, not just its UI data.
        if (
          e instanceof ApiError &&
          e.status === 401 &&
          epoch === requestEpoch.current
        )
          clearProtected();
        if (!active) return;
        setUsageError(e instanceof Error ? e.message : "집계 실패");
      });
    return () => {
      active = false;
    };
  }, [api, identity, tab, usageDays, usageRetry, clearProtected]);
  const refreshUsage = () => setUsageRetry((n) => n + 1);
  const write = identity?.capabilities
    ? identity.capabilities.includes("changeset.propose")
    : identity?.role !== "reader";
  const review = identity?.capabilities
    ? identity.capabilities.includes("changeset.approve")
    : (identity?.canReviewKnowledge ?? identity?.role === "reviewer");
  const [pageNumber, setPageNumber] = useState(0);
  const [matches, setMatches] = useState<{
    pages: PublishedPage[];
    query: string;
    ids: Set<string>;
    error?: string;
  } | null>(null);
  const remoteSearch =
    dataReady &&
    tab === "knowledge" &&
    !!search &&
    pages.some((p) => p.content === undefined);
  useEffect(() => {
    if (!remoteSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api
        .pageSummaries<PublishedPage>(search, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted)
            setMatches({
              pages,
              query: search,
              ids: new Set(result.items.map((p) => p.id)),
            });
        })
        .catch((e) => {
          if (!controller.signal.aborted)
            setMatches({
              pages,
              query: search,
              ids: new Set(),
              error: e instanceof Error ? e.message : "검색에 실패했습니다.",
            });
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, pages, remoteSearch, search]);
  const currentMatches =
    matches?.pages === pages && matches.query === search ? matches : null;
  const filtered = pages.filter((p) => {
    const state =
      p.currentRecommendation === true
        ? "current"
        : p.currentRecommendation === false
          ? "not-current"
          : "unknown";
    return (
      (recommendationFilter === "all" || recommendationFilter === state) &&
      (remoteSearch
        ? currentMatches?.ids.has(p.id)
        : `${p.title} ${p.summary} ${p.content ?? ""}`
            .toLocaleLowerCase()
            .includes(search.toLocaleLowerCase()))
    );
  });
  const visible = filtered.slice(pageNumber * 25, (pageNumber + 1) * 25);

  return (
    <ConsoleShell
      preview={preview}
      tab={tab}
      navigate={navigate}
      identity={identity}
      globalSearch={
        identity && savedApi && !preview && dataReady ? (
          <GlobalSearch
            api={savedApi}
            identityKey={`${identity.workspaceId}:${identity.principalId}`}
            onOpen={openSearchDocument}
            onSearch={(query) => {
              if (!identity || navigate("search") === false) return false;
              setSearchHandoff({
                api:savedApi,
                identityKey: `${identity.workspaceId}:${identity.principalId}`,
                revision: ++searchHandoffRevision.current,
                query,
              });
              return true;
            }}
          />
        ) : undefined
      }
      notificationBell={
        identity && !preview ? (
          <NotificationBell
            key={`${identity.workspaceId}:${identity.principalId}`}
            api={api}
            spaceId={identity.workspaceId}
            principalId={identity.principalId}
            onExpired={clearProtected}
            onOpenInbox={() => navigate("notifications")}
            onNavigate={() =>
              window.dispatchEvent(
                new Event("akh:before-navigate", { cancelable: true }),
              )
            }
          />
        ) : undefined
      }
      active={location.kind === "section" ? location.section : tab}
      account={
        identity && !preview
          ? {
              name: identity.principalId,
              detail: identity.effectiveRole
                ? `${identity.space?.owner ? "Owner · " : ""}${identity.spaceRole ?? identity.effectiveRole}`
                : identity.role === "reviewer"
                  ? "검토자"
                  : identity.role === "editor"
                    ? "작성자"
                    : "독자",
              busy,
              onLogout: () => {
                if (
                  !window.dispatchEvent(
                    new Event("akh:before-navigate", { cancelable: true }),
                  )
                )
                  return;
                void perform(async () => {
                  await api.logout();
                  clearProtected();
                  window.location.assign("/");
                });
              },
            }
          : null
      }
    >
      <main id="op-main" className="op-main" tabIndex={-1}>
        <h1>{consoleLabel(tab)}</h1>
        {location.kind === "invalid" && (
          <p className="op-error" role="alert">
            {location.error}
          </p>
        )}
        {error && (
          <div className="op-error" role="alert">
            <strong>요청을 완료하지 못했습니다.</strong>
            <p>{error}</p>
            <Button
              disabled={busy}
              onClick={() =>
                perform(async () => {
                  const me = await api.me();
                  setIdentity(me);
                  setSelectedReaders([me.principalId]);
                })
              }
            >
              다시 연결
            </Button>
          </div>
        )}
        {notice && (
          <div className="op-notice" role="status">
            {notice}
          </div>
        )}
        {loading ? (
          <p role="status">인증 상태와 서버 지식을 확인하고 있습니다…</p>
        ) : !identity ? (
          <section className="op-panel">
            <h2>조직 계정으로 로그인</h2>
            <p>
              접근 가능한 공간과 문서는 서버에서 확인합니다. 로컬 시연 데이터와
              운영 지식은 분리됩니다.
            </p>
            <a
              className="button primary"
              href="/auth/login"
              onClick={() => {
                try {
                  const target = resumeWorkspaceLink(
                    window.location.pathname +
                      window.location.search +
                      window.location.hash,
                  );
                  if (target)
                    sessionStorage.setItem("akh-login-return", target);
                } catch {
                  /* Optional navigation hint only, never credentials or protected content. */
                }
              }}
            >
              SSO 로그인
            </a>
          </section>
        ) : (
          <>
            {personalLanding && location.kind !== "invalid" && (
              <PersonalLanding
                landingReady={dataReady && !error}
                api={api}
                spaceId={identity.workspaceId}
                principalId={identity.principalId}
                capabilities={identity.capabilities ?? []}
                onError={e => {
                  if (e instanceof ApiError && [401, 403].includes(e.status)) clearProtected();
                }}
                onNavigate={() => window.dispatchEvent(new Event("akh:before-navigate", {cancelable: true}))}
              />
            )}
            {personalLanding && tab === "tasks" && savedApi && dataReady && (
              <OutcomeCorrectionPanel key={requestEpoch.current} api={savedApi} spaceId={identity.workspaceId} canNotify={!!identity.capabilities?.includes("changeset.approve")}/>
            )}
            {personalLanding && tab === "tasks" && savedApi && dataReady && identity.space?.namespaceKind === "team" && (
              <DocumentRequestQueue
                key={requestEpoch.current}
                api={savedApi}
                spaceId={identity.workspaceId}
                canCreate={!!identity.capabilities?.includes("changeset.propose")}
              />
            )}
            {location.kind === "section" &&
              (location.section === "favorites" || location.section === "recent" || location.section === "subscriptions") &&
              !preview && dataReady && (
                <PersonalLibrary
                  api={api}
                  spaceId={identity.workspaceId}
                  principalId={identity.principalId}
                  kind={location.section}
                  onError={e => { if (e instanceof ApiError && [401,403].includes(e.status)) clearProtected(); }}
                  onNavigate={() => window.dispatchEvent(new Event("akh:before-navigate", { cancelable: true }))}
                />
              )}
            {location.kind==="section" && location.section==="saved-views" && savedApi && dataReady && (
              <PersonalLibrary kind="saved-views" key={requestEpoch.current} api={savedApi} onIdentityChanged={recheckViewIdentity} spaceId={identity.workspaceId} principalId={identity.principalId}
                viewId={location.view} onView={openSavedView} onOpen={openSearchDocument}/>
            )}
            {location.kind === "section" && location.section === "search" && savedApi && dataReady && (
              <SavedViews searchEntry key={requestEpoch.current} api={savedApi}
                spaceId={identity.workspaceId} principalId={identity.principalId}
                handoff={searchHandoff ?? undefined} onIdentityChanged={recheckViewIdentity}
                onDiscardHandoff={()=>setSearchHandoff(null)}
                onView={openSavedView} onOpen={openSearchDocument} />
            )}
            {location.kind === "document" && (location.version !== undefined || !!location.anchor) && !preview && dataReady && (
              <DocumentSnapshot
                api={api}
                identityKey={`${identity.workspaceId}:${identity.principalId}`}
                pageId={location.document}
                version={location.version}
                spaceId={identity.workspaceId}
                targetAnchor={location.anchor}
                readAttachment={readAttachment}
              />
            )}
            {location.kind === "section" && location.section === "compose" && !preview && dataReady && (
              <DocumentComposer mode="new" api={api} principalId={identity.principalId} spaceId={identity.workspaceId} initialDraftId={location.draft} onDraftBound={draft=>setLocation(current=>current.kind === "section" && current.section === "compose" && current.spaceId === identity.workspaceId && current.draft !== draft ? {...current,section:"compose",draft} : current)} capabilities={identity.capabilities ?? []} pages={pages} members={members} onChanged={load} onExpired={clearProtected}/>
            )}
            {pendingDestination && (
              <section className="op-panel">
                <h2>
                  {location.kind === "section"
                    ? consoleLabel(location.section)
                    : "문서 위치"}
                </h2>
                <p role="status">
                  이 화면은 아직 연결되지 않았습니다. 현재 주소의 대상은
                  유지됩니다.
                </p>
              </section>
            )}
            {!preview && (identity.capabilities || personalLanding) && (
              <SpaceSwitcher key={identity.workspaceId + ":" + identity.principalId} api={api}
                identity={identity} busy={busy} onSpace={onSpace} onDenied={clearProtected} />
            )}
            {location.kind !== "invalid" && !pendingDestination && !personalLanding && (
              <>
                {!standaloneRead && ![
                  "overview",
                  "discovery",
                  "usage",
                  "users",
                  "account",
                  "access",
                  "agents",
                  "integrations",
                  "policies",
                  "lifecycle",
                  "activity",
                  "evaluation",
                  "coverage",
                ].includes(tab) && (
                  <div className="op-context">
                    <span>
                      {preview ? "합성 예시" : "서버 정본"} ·{" "}
                      {dataReady
                        ? `${pages.length}개 접근 가능 발행본`
                        : "발행본 확인 중 또는 조회 실패"}
                    </span>
                    <span>
                      모델: {model.configured ? model.model : "미연결"}
                    </span>
                    <label>
                      실행 방식{" "}
                      <select
                        value={mode}
                        disabled={busy}
                        onChange={(e) =>
                          setMode(e.target.value as "model" | "offline")
                        }
                      >
                        <option value="model">실제 모델</option>
                        <option value="offline">
                          구조 검사·발췌 (모델 미사용)
                        </option>
                      </select>
                    </label>
                  </div>
                )}
                {busy && (
                  <p role="status" className="op-progress">
                    서버에서 처리하고 있습니다. 창을 반복 제출하지 마세요.
                  </p>
                )}
                {!dataReady &&
                  tab !== "overview" &&
                  tab !== "knowledge" &&
                  tab !== "access" && (
                    <p role="status">
                      서버 지식을 확인 중이거나 불러오지 못했습니다.
                    </p>
                  )}
                {tab === "overview" && dataReady && (
                  <Overview
                    summary={summarizeConsole({
                      pages,
                      sources,
                      changes,
                      jobs,
                      issues,
                    })}
                    usage={usage}
                    usageError={usageError}
                    model={model}
                    navigate={navigate}
                    retry={refreshUsage}
                    preview={preview}
                  />
                )}
                {tab === "discovery" && dataReady && (
                  <DiscoveryDashboard
                    api={api}
                    spaceId={identity.workspaceId}
                    preview={preview}
                  />
                )}
                {tab === "overview" && !dataReady && (
                  <section className="op-panel" role="status">
                    <h2>운영 현황을 아직 집계할 수 없습니다</h2>
                    <p>
                      접근 가능한 목록 조회가 완료되지 않았습니다. 미확인을
                      0건으로 표시하지 않습니다. 연결 오류가 있으면 ‘다시
                      연결’로 재시도하세요.
                    </p>
                  </section>
                )}
                <Suspense
                  fallback={<p role="status">관리 화면을 불러오는 중…</p>}
                >
                  {tab !== "account" &&
                    (preview ||
                      ![
                        "policies",
                        "activity",
                        "lifecycle",
                        "agents",
                        "integrations",
                        "evaluation",
                      ].includes(tab)) && (
                      <Management
                        section={tab}
                        preview={preview}
                        navigate={navigate}
                      />
                    )}
                </Suspense>
                {tab === "notifications" && !preview && (
                  <>
                    <NotificationInbox
                      key={`${identity.workspaceId}:${identity.principalId}`}
                      api={api}
                      spaceId={identity.workspaceId}
                      principalId={identity.principalId}
                      onExpired={clearProtected}
                      onNavigate={() =>
                        window.dispatchEvent(
                          new Event("akh:before-navigate", {
                            cancelable: true,
                          }),
                        )
                      }
                    />
                    <NotificationPanel
                      showInbox={false}
                      api={api}
                      capabilities={identity.capabilities ?? []}
                      spaceId={identity.workspaceId}
                      onExpired={clearProtected}
                    />
                  </>
                )}
                {tab === "notifications" && preview && (
                  <p>실제 알림은 로그인한 공간에서 확인할 수 있습니다.</p>
                )}
                {tab === "account" && (
                  <section className="op-panel">
                    <h2>사용자 설정</h2>
                    {preview ? (
                      <p>
                        미리보기에서는 실제 계정과 세션을 변경하지 않습니다.
                      </p>
                    ) : (
                      <>
                        <dl className="console-definition">
                          <div>
                            <dt>사용자</dt>
                            <dd>{identity.principalId}</dd>
                          </div>
                          <div>
                            <dt>현재 공간</dt>
                            <dd>{identity.workspaceId}</dd>
                          </div>
                          <div>
                            <dt>역할</dt>
                            <dd>
                              {identity.spaceRole ??
                                identity.effectiveRole ??
                                identity.role}
                            </dd>
                          </div>
                        </dl>
                        <IdentityManager
                          api={identityApiAdapter(api)}
                          onExpired={(reason) => {
                            api.clearSession();
                            clearProtected(reason);
                          }}
                          emergencyEnabled={
                            identity.identityFeatures?.emergency
                          }
                          directoryEnabled={
                            identity.identityFeatures?.directory
                          }
                          pageOptions={pages.map(({ id, title }) => ({
                            id,
                            title,
                          }))}
                        />
                      </>
                    )}
                  </section>
                )}
                {(tab === "agents" || tab === "integrations") && !preview && (
                  <Suspense
                    fallback={<p role="status">에이전트 인증을 불러오는 중…</p>}
                  >
                    <AgentCredentials
                      key={identity.workspaceId + tab}
                      api={api}
                      identity={identity}
                      onExpired={clearProtected}
                      section={tab}
                    />
                  </Suspense>
                )}
                {tab === "integrations" &&
                  !preview &&
                  identity.capabilities?.includes("source.create") && (
                    <ToolCollectorPanel api={api} onExpired={clearProtected} />
                  )}
                {tab === "evaluation" && !preview && dataReady && (
                  <Suspense
                    fallback={<p role="status">평가 도구를 불러오는 중…</p>}
                  >
                    <ModelAssessment
                      api={api}
                      identity={identity}
                      pages={pages}
                      onExpired={clearProtected}
                    />
                  </Suspense>
                )}
                {tab === "boards" && !preview && (
                  <Suspense
                    fallback={<p role="status">공지·VOC를 불러오는 중…</p>}
                  >
                    <BoardsWorkbench
                      key={identity.workspaceId}
                      api={api}
                      identity={identity}
                      onExpired={clearProtected}
                    />
                  </Suspense>
                )}
                {tab === "boards" && preview && (
                  <section className="op-panel">
                    <h2>게시판은 운영 서버 전용입니다</h2>
                    <p>
                      합성 목업에서는 실제 공지·내부 검토·VOC를 읽거나 변경하지
                      않습니다.
                    </p>
                  </section>
                )}
                {tab === "imports" && !preview && (
                  <Suspense fallback={<p>자료 입력 화면을 불러오는 중…</p>}>
                    <ImportWorkbench
                      key={identity.principalId}
                      api={api}
                      identity={identity}
                      onExpired={clearProtected}
                      onReview={() => {
                        navigate("review");
                        void perform(load);
                      }}
                    />
                  </Suspense>
                )}
                {tab === "imports" && preview && (
                  <Suspense fallback={<p>입력 목업을 불러오는 중…</p>}>
                    <ImportPreview
                      register={async (title, content) => {
                        await api.post("/sources", {
                          source: {
                            id: `source-${crypto.randomUUID()}`,
                            title,
                            content,
                            tool: "manual",
                            project: "합성",
                            scope: "team",
                            verification: "미검증",
                            createdAt: new Date().toISOString(),
                            processed: false,
                            targetPageId: "topic-main",
                          },
                          readers: [],
                        });
                        await load();
                        navigate("sources");
                        setNotice(
                          "목업 원본을 등록했습니다. 구조 편입은 선택 원본에서 별도로 실행하세요.",
                        );
                      }}
                    />
                  </Suspense>
                )}
                {tab === "access" && !preview && (
                  <p><a href={`/?audiences=1&space=${encodeURIComponent(identity.workspaceId)}`}>공개 범위별 발행</a></p>
                )}
                {tab === "access" && !preview && (
                  <Suspense fallback={<p>접근 설정을 불러오는 중…</p>}>
                    <AccessManager
                      key={identity.workspaceId}
                      api={api}
                      identity={identity}
                      onExpired={clearProtected}
                      onChanged={load}
                    />
                  </Suspense>
                )}
                {tab === "knowledge" && !dataReady && (
                  <p role="status">
                    발행 지식을 확인 중이거나 불러오지 못했습니다.
                  </p>
                )}
                {tab === "knowledge" && dataReady && (
                  <section className="op-panel">
                    <div className="op-section-head">
                      <h2>발행 지식</h2>
                      <Button disabled={busy} onClick={() => perform(load)}>
                        새로고침
                      </Button>
                    </div>
                    <label>
                      제목·요약·본문 검색
                      <input
                        type="search"
                        value={search}
                        onChange={(e) => {
                          setSearch(e.target.value);
                          setPageNumber(0);
                        }}
                        placeholder="업무에 필요한 지식 찾기"
                      />
                    </label>
                    <label>
                      권고 상태
                      <select
                        aria-label="권고 상태 필터"
                        value={recommendationFilter}
                        onChange={(e) => {
                          setRecommendationFilter(
                            e.target.value as typeof recommendationFilter,
                          );
                          setPageNumber(0);
                        }}
                      >
                        <option value="all">모두 표시</option>
                        <option value="current">현재 권고 대상</option>
                        <option value="not-current">현재 권고 비대상</option>
                        <option value="unknown">상태 미확인</option>
                      </select>
                    </label>
                    <p>
                      검토 기한 경과는 내용이 틀렸거나 자동 폐기되었다는 뜻이
                      아닙니다.
                    </p>
                    <p>
                      현재 권고 대상은 서버의 검색 자격이며 독립 검증이나
                      공식성을 뜻하지 않습니다.
                    </p>
                    <p role="status">검색 결과 {filtered.length}건</p>
                    {remoteSearch && !currentMatches && <p role="status">발행 지식을 검색 중입니다.</p>}
                    {remoteSearch && currentMatches?.error && <p role="alert">{currentMatches.error}</p>}
                    {!filtered.length && (!remoteSearch || (currentMatches && !currentMatches.error)) && (
                      <p>
                        {pages.length
                          ? "선택한 조건에 맞는 발행 지식이 없습니다."
                          : "현재 접근 가능한 발행 지식이 없습니다. 원본을 편입하고 검토·발행하면 여기에 표시됩니다."}
                      </p>
                    )}
                    <div className="op-page-list">
                      {visible.map((page) => (
                        <PublishedRow key={page.id + ":" + page.version} page={page} api={api}
                          spaceId={identity.workspaceId} readAttachment={readAttachment} />
                      ))}
                    </div>
                    {filtered.length > 25 && (
                      <div className="op-actions">
                        <Button
                          disabled={!pageNumber}
                          onClick={() => setPageNumber((p) => p - 1)}
                        >
                          이전
                        </Button>
                        <span>
                          {pageNumber + 1} / {Math.ceil(filtered.length / 25)}
                        </span>
                        <Button
                          disabled={(pageNumber + 1) * 25 >= filtered.length}
                          onClick={() => setPageNumber((p) => p + 1)}
                        >
                          다음
                        </Button>
                      </div>
                    )}
                  </section>
                )}
                {preview && ["workflows", "refinement"].includes(tab) && (
                  <section className="op-panel">
                    <h2>{consoleLabel(tab)} · 미리보기 미지원</h2>
                    <p>
                      이 화면은 실제 서버와 현재 권한이 필요합니다. 목업에서는
                      서버를 호출하지 않습니다.
                    </p>
                  </section>
                )}
                {readDocumentOptions && optionsError && (
                  <p role="status">문서 목록을 불러오지 못했습니다. <Button onClick={() => setOptionsRetry(n => n + 1)}>문서 목록 다시 시도</Button></p>
                )}
                {tab === "workflows" && !preview && dataReady && !(location.kind === "document" && (location.version !== undefined || !!location.anchor)) && (
                  <DocumentComposer mode="edit"
                    sharedDraftsEnabled={identity.space?.namespaceKind === "team"}
                    principalId={identity.principalId}
                    spaceId={identity.workspaceId}
                    initialPageId={
                      location.kind === "document"
                        ? location.document
                        : undefined
                    }
                    key={`${identity.workspaceId}:${identity.principalId}:${location.kind === "document" ? location.document : ""}`}
                    api={api}
                    pages={pages}
                    capabilities={identity.capabilities ?? []}
                    onChanged={load}
                    onExpired={clearProtected}
                  />
                )}
                {tab === "versions" && !preview && dataReady && (
                  <VersionsPanel
                    api={api}
                    pages={pages}
                    batches={changes}
                    spaceId={identity.workspaceId}
                    principalId={identity.principalId}
                    canPropose={write}
                    canReview={review}
                    onChanged={load}
                    onExpired={clearProtected}
                  />
                )}
                {tab === "versions" && (preview || !dataReady) && (
                  <section className="op-panel">
                    <h2>버전 비교 · 복원</h2>
                    <p>
                      {preview
                        ? "실제 서버와 현재 권한이 필요한 화면입니다."
                        : "허용된 문서와 버전 정보를 불러오는 중이거나 불러오지 못했습니다."}
                    </p>
                  </section>
                )}
                {tab === "access" && !preview && identity.capabilities && (
                  <AccessPanel
                    api={api}
                    capabilities={identity.capabilities ?? []}
                    onChanged={load}
                    onExpired={clearProtected}
                    onSelect={onSpace}
                  />
                )}
                {tab === "policies" && !preview && dataReady && (
                  <PolicyManager
                    api={policyApi}
                    capabilities={identity.capabilities ?? []}
                    sourceOptions={sources.map((s) => ({
                      id: s.id,
                      title: s.title,
                    }))}
                    onChanged={load}
                    onExpired={clearProtected}
                  />
                )}
                {tab === "activity" && !preview && (
                  <>
                    <TracePanel api={api} />
                    <OperationsPanel
                      api={api}
                      canAdmin={
                        !!identity.capabilities?.includes("space.admin")
                      }
                      canOwner={identity.space?.owner ?? false}
                    />
                  </>
                )}
                {tab === "lifecycle" && !preview && (
                  <GovernanceWorkbench
                    api={policyApi}
                    capabilities={identity.capabilities ?? []}
                    initialAccessRequestId={
                      target?.targetKind === "access-request"
                        ? target.targetId
                        : undefined
                    }
                    key={`${identity.workspaceId}:${identity.principalId}`}
                    onChanged={load}
                    onExpired={clearProtected}
                  />
                )}
                {tab === "refinement" && !preview && dataReady && (
                  <RefinementPanel
                    api={api}
                    pages={pages}
                    capabilities={identity.capabilities ?? []}
                    onExpired={clearProtected}
                    onChanged={load}
                  />
                )}
                {tab === "sources" && dataReady && (
                  <>
                    {write && (
                      <section className="op-panel">
                        <h2>원본 등록</h2>
                        <p>
                          공유할 자료만 선택 등록하세요. 아래 독자에게 허용한
                          범위를 파생 지식이 자동으로 넓히지 않습니다.
                        </p>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void perform(async () => {
                              const source: Source = {
                                id: `source-${crypto.randomUUID()}`,
                                title,
                                content,
                                tool: "manual",
                                project: "기본",
                                scope: "team",
                                verification: "미검증",
                                createdAt: new Date().toISOString(),
                                processed: false,
                                targetPageId: "topic-main",
                              };
                              await api.post("/sources", {
                                source,
                                readers: [
                                  ...new Set([
                                    identity.principalId,
                                    ...selectedReaders,
                                  ]),
                                ],
                              });
                              setTitle("");
                              setContent("");
                              setNotice(
                                "원본을 서버에 보존했습니다. 편입은 아래에서 별도로 실행하세요.",
                              );
                            });
                          }}
                        >
                          <label>
                            제목
                            <input
                              required
                              maxLength={200}
                              value={title}
                              onChange={(e) => setTitle(e.target.value)}
                            />
                          </label>
                          <label>
                            원본 본문
                            <textarea
                              required
                              maxLength={100000}
                              rows={8}
                              value={content}
                              onChange={(e) => setContent(e.target.value)}
                            />
                          </label>
                          <fieldset>
                            <legend>열람을 허용할 구성원</legend>
                            {members.map((m) => (
                              <label className="op-check" key={m.principalId}>
                                <input
                                  type="checkbox"
                                  disabled={
                                    m.principalId === identity.principalId
                                  }
                                  checked={
                                    m.principalId === identity.principalId ||
                                    selectedReaders.includes(m.principalId)
                                  }
                                  onChange={(e) =>
                                    setSelectedReaders((all) =>
                                      e.target.checked
                                        ? [...all, m.principalId]
                                        : all.filter(
                                            (id) => id !== m.principalId,
                                          ),
                                    )
                                  }
                                />
                                <span>
                                  {m.principalId} ({m.role})
                                </span>
                              </label>
                            ))}
                          </fieldset>
                          <Button
                            type="submit"
                            variant="primary"
                            disabled={busy}
                          >
                            원본 보존
                          </Button>
                        </form>
                      </section>
                    )}
                    <section className="op-panel">
                      <h2>접근 가능한 원본</h2>
                      <p>
                        모델 모드는 기존 발행본과 종합하는 변경을 제안합니다.
                        구조 모드는 자연어 의미 종합을 하지 않습니다.
                      </p>
                      {sources.length === 0 && <p>등록한 원본이 없습니다.</p>}
                      {pageItems(sources, sourcePage).map((s) => (
                        <details key={s.id} className="op-source">
                          <summary>
                            <label
                              className="op-check"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={selectedSources.includes(s.id)}
                                onChange={(e) =>
                                  setSelectedSources((ids) =>
                                    e.target.checked
                                      ? [...ids, s.id]
                                      : ids.filter((id) => id !== s.id),
                                  )
                                }
                              />
                              <span>{s.title}</span>
                            </label>
                          </summary>
                          <pre>{s.content}</pre>
                          <small>
                            {s.id} · {s.verification}
                          </small>
                          {!preview && (
                            <SourceLifecycle
                              api={api}
                              sourceId={s.id}
                              canCorrect={
                                !!identity.capabilities?.includes(
                                  "source.create",
                                )
                              }
                              canWithdraw={
                                !!identity.capabilities?.includes(
                                  "lifecycle.manage",
                                )
                              }
                              canSetPolicy={
                                !!identity.capabilities?.includes("space.admin")
                              }
                              perform={perform}
                            />
                          )}
                          {!preview && (
                            <StoragePanel
                              key={`${identity.workspaceId}:${s.id}`}
                              api={api}
                              parent={{ kind: "source", id: s.id }}
                              baseVersion={
                                pages.find((p) => p.id === s.targetPageId)
                                  ?.version
                              }
                              editorPageId={
                                pages.find((p) => p.id === s.targetPageId)?.id
                              }
                              transport={(path, init) =>
                                api.transport(path, init)
                              }
                              canCreate={
                                !!identity.capabilities?.includes(
                                  "source.create",
                                )
                              }
                              canExport={
                                !!identity.capabilities?.includes("data.export")
                              }
                              onChanged={load}
                            />
                          )}
                        </details>
                      ))}
                      <ListPager
                        page={sourcePage}
                        count={sources.length}
                        change={setSourcePage}
                      />
                      <Button
                        variant="primary"
                        disabled={
                          busy ||
                          !write ||
                          !selectedSources.length ||
                          (mode === "model" && !model.configured)
                        }
                        onClick={() =>
                          perform(async () => {
                            const accepted = await api.post(
                              "/ingest",
                              { sourceIds: selectedSources, mode },
                              crypto.randomUUID(),
                            );
                            setNotice(
                              "편입 요청을 수락했습니다. 변경 검토 또는 작업 상태에서 결과를 확인하세요.",
                            );
                            navigate(
                              isJobReceipt(accepted) ? "jobs" : "review",
                            );
                          })
                        }
                      >
                        선택 원본 편입
                      </Button>
                    </section>
                  </>
                )}
                {tab === "review" && dataReady && (
                  <ReviewSelection
                    api={api}
                    initialTargetId={
                      target?.targetKind === "review"
                        ? target.targetId
                        : undefined
                    }
                    items={changes}
                    key={`${identity.workspaceId}:${identity.principalId}`}
                  >
                    {(selectedChanges) => (
                      <section className="op-panel">
                        <h2>변경 집합 검토</h2>
                        <p>
                          의존 페이지는 함께 발행됩니다. 내용·원본·기준
                          버전·권한이 바뀌면 다시 검토해야 합니다.
                        </p>
                        {!selectedChanges.length && (
                          <p>아직 변경 제안이 없습니다.</p>
                        )}
                        {pageItems(
                          selectedChanges,
                          target ? 0 : changePage,
                        ).map((c) => (
                          <article key={c.id} className="op-change">
                            <div className="op-section-head">
                              <h3>
                                {c.updates[0]?.title || c.id} 외{" "}
                                {Math.max(0, c.updates.length - 1)}개
                              </h3>
                              <Badge
                                tone={
                                  c.status === "published" ? "green" : "amber"
                                }
                              >
                                {statusLabels[c.status] || c.status}
                              </Badge>
                              {!!c.reviewWarnings?.length && (
                                <aside role="status">
                                  <h3>발행 전 필수 속성 확인</h3>
                                  <ul>
                                    {c.reviewWarnings.map((warning) => (
                                      <li
                                        key={`${warning.pageId}:${warning.key}`}
                                      >
                                        {warning.pageId} · {warning.key} 누락 ·{" "}
                                        {warning.mode === "block"
                                          ? "반영 차단"
                                          : "검토 경고"}
                                      </li>
                                    ))}
                                  </ul>
                                </aside>
                              )}
                            </div>
                            <small className="op-id">
                              {c.id} · 내용 해시 {c.hash}
                            </small>
                            {c.reviewFeedback && (
                              <p>
                                반려·수정 요청: {c.reviewFeedback.reason} ·{" "}
                                {c.reviewFeedback.recordedBy}
                              </p>
                            )}
                            {c.evolutionReason && (
                              <p>모델의 변경 이유: {c.evolutionReason}</p>
                            )}
                            {c.evolutionReason && (
                              <ul>
                                {c.updates.map((update) => (
                                  <li key={update.id}>
                                    {update.title} ·{" "}
                                    {update.baseVersion
                                      ? `기존 페이지 v${update.baseVersion} 갱신`
                                      : "새 분석 페이지"}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {c.authorityComparisons && (
                              <AuthorityDetails items={c.authorityComparisons} />
                            )}
                            {!!c.candidates?.length && (
                              <details>
                                <summary>
                                  미검증 주장 후보 {c.candidates.length}개
                                </summary>
                                <p>
                                  발행 후 재검토 후보가 되며 승인 자체는 실행
                                  검증이 아닙니다.
                                </p>
                                <ul>
                                  {c.candidates.map((candidate, index) => (
                                    <li key={index}>
                                      {candidate.pageId} · {candidate.key}:{" "}
                                      {candidate.value} · {candidate.kind} ·
                                      조건{" "}
                                      {JSON.stringify(candidate.conditions)} ·
                                      유효 {candidate.validFrom ?? "미상"} ~{" "}
                                      {candidate.validTo ?? "미상"} ·{" "}
                                      {candidate.uncertainty}
                                      <br />
                                      원본 {candidate.sourceId} · 버전{" "}
                                      {candidate.sourceVersion} · 위치{" "}
                                      {candidate.location.start}–
                                      {candidate.location.end} ·{" "}
                                      {candidate.location.quote}
                                    </li>
                                  ))}
                                </ul>
                              </details>
                            )}
                            {identity.spaceRole &&
                              identity.spaceRole !== "Read" && (
                                <label>
                                  검토 큐 분류
                                  <select
                                    aria-label={"검토 큐 분류 " + c.id}
                                    disabled={busy}
                                    value={c.triage ?? "untriaged"}
                                    onChange={(e) =>
                                      void perform(async () => {
                                        await api.post(
                                          `/changesets/${c.id}/triage`,
                                          {
                                            label: e.target.value,
                                          },
                                        );
                                      })
                                    }
                                  >
                                    <option value="untriaged">미분류</option>
                                    <option value="needs-review">
                                      검토 요청
                                    </option>
                                    <option value="duplicate">중복 후보</option>
                                    <option value="blocked">확인 필요</option>
                                  </select>
                                </label>
                              )}
                            <RestoreRelationChanges items={c.restoreRelationChanges ?? []} />
                            {c.updates.map((d) => (
                              <ReviewComparison
                                key={JSON.stringify([identity.workspaceId, identity.principalId, c.hash, d.id, d.baseVersion])}
                                api={api} draft={d} latestVersion={pages.find(p => p.id === d.id)?.version}
                              />
                            ))}
                            {review &&
                              (identity.personalSpace ||
                                !identity.spaceRole ||
                                c.proposedBy !== identity.principalId) && (
                                <div className="op-actions">
                                  <Button
                                    disabled={busy || c.status !== "pending" ||
                                      c.authorityComparisons?.some((item) => item.needsHumanProposal && !item.humanExceptionReason)}
                                    onClick={() =>
                                      perform(async () => {
                                        await api.post(
                                          `/changesets/${encodeURIComponent(c.id)}/approve`,
                                          { hash: c.hash },
                                        );
                                        setNotice(
                                          "해당 내용과 기준을 고정해 승인했습니다. 발행은 별도 작업입니다.",
                                        );
                                      })
                                    }
                                  >
                                    승인
                                  </Button>
                                  <Button
                                    variant="primary"
                                    disabled={busy || c.status !== "approved"}
                                    onClick={() =>
                                      perform(async () => {
                                        await api.post(
                                          `/changesets/${encodeURIComponent(c.id)}/publish`,
                                          { hash: c.hash },
                                          crypto.randomUUID(),
                                        );
                                        setNotice(
                                          "변경 집합 전체를 발행했습니다.",
                                        );
                                      })
                                    }
                                  >
                                    승인 집합 발행
                                  </Button>
                                  <ReviewRejection
                                    key={c.id}
                                    batchId={c.id}
                                    disabled={
                                      busy ||
                                      !["pending", "approved"].includes(
                                        c.status,
                                      )
                                    }
                                    onReject={(reason) =>
                                      perform(async () => {
                                        await api.post(
                                          `/changesets/${encodeURIComponent(c.id)}/reject`,
                                          { hash: c.hash, reason },
                                        );
                                        setNotice("변경 집합을 반려했습니다.");
                                      })
                                    }
                                  />
                                </div>
                              )}
                            {!preview && (
                              <PublicationSchedule
                                key={`${identity.workspaceId}:${identity.principalId}:${c.id}:${c.hash}`}
                                api={api}
                                batchId={c.id}
                                hash={c.hash}
                                canSchedule={
                                  review && c.status === "approved" &&
                                  (identity.personalSpace || !identity.spaceRole || c.proposedBy !== identity.principalId)
                                }
                              />
                            )}
                          </article>
                        ))}
                        <ListPager
                          page={changePage}
                          count={selectedChanges.length}
                          change={setChangePage}
                        />
                      </section>
                    )}
                  </ReviewSelection>
                )}
                {tab === "query" && dataReady && (
                  <section className="op-panel">
                    {!preview && (
                      <QuestionsWorkbench
                        key={`${identity.workspaceId}:${identity.principalId}`}
                        api={api}
                        identityKey={`${identity.workspaceId}:${identity.principalId}`}
                      />
                    )}
                    <h2>근거 기반 질문</h2>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void perform(async () => {
                          setAnswer(null);
                          setSnapshot(null);
                          const accepted = await api.post<unknown>("/query", {
                            question,
                            mode,
                            scope: serializeQuestionScope(questionScope),
                          });
                          setAnswer(await completedJob<Answer>(accepted));
                        });
                      }}
                    >
                      <label>
                        질문
                        <textarea
                          required
                          maxLength={2000}
                          rows={3}
                          value={question}
                          onChange={(e) => setQuestion(e.target.value)}
                          placeholder="적용 환경과 버전을 함께 적어주세요."
                        />
                      </label>
                      <QuestionScopeFields
                        value={questionScope}
                        onChange={setQuestionScope}
                        topics={[...new Set(pages.map((p) => p.category).filter((v): v is string => !!v))]}
                      />
                      <Button
                        type="submit"
                        variant="primary"
                        disabled={
                          busy || (mode === "model" && !model.configured)
                        }
                      >
                        발행 지식에 질문
                      </Button>
                    </form>
                    {answer && (
                      <article className="op-answer">
                        <h3>
                          {answer.insufficient
                            ? "근거가 부족합니다"
                            : "답변과 근거"}
                        </h3>
                        <Badge>
                          {answer.mode === "model"
                            ? "모델 종합"
                            : "발행본 발췌"}
                        </Badge>
                        {answer.temporalMode && (
                          <p>
                            {answer.temporalMode === "documented-history-not-current-recommendation"
                              ? "과거 발행 기록 · 현재 권고 아님" : "질문 시점의 현재 권고 발행본"}
                            {answer.asOf ? ` · 조회 ${answer.asOf}` : ""}
                          </p>
                        )}
                        {answer.queryScope && (
                          <div className="op-answer-scope">
                            <p>공간 {answer.workspaceId ?? identity.workspaceId} · 주제 {answer.queryScope.topic ?? "모든 주제"}</p>
                            {answer.temporalMode === "documented-history-not-current-recommendation" && (
                              <p>발행 기록 기간(UTC):{" "}{answer.queryScope.periodFrom ?? "시작 제한 없음"} ~{" "}{answer.queryScope.periodTo ?? "종료 제한 없음"}</p>
                            )}
                          </div>
                        )}
                        <Markdown
                          text={answer.content}
                          readAttachment={readAttachment}
                        />
                        <ol>
                          {answer.citations.map((c, i) => (
                            <li key={i}>
                              <strong>
                                {c.title} · v{c.version}
                              </strong>
                              <blockquote>{c.quote}</blockquote>
                              <Button
                                disabled={busy}
                                onClick={() =>
                                  perform(async () => {
                                    const epoch = requestEpoch.current;
                                    const sequence = loadSequence.current;
                                    setSnapshot(null);
                                    try {
                                      const version = await api.get<NonNullable<typeof snapshot>>(
                                        snapshotPath(c.pageId, c.version),
                                      );
                                      if (epoch === requestEpoch.current && sequence === loadSequence.current)
                                        setSnapshot(version);
                                    } catch (e) {
                                      if (epoch === requestEpoch.current && e instanceof ApiError && [403, 404].includes(e.status))
                                        setAnswer(null);
                                      throw e;
                                    }
                                  }, false)
                                }
                              >
                                인용 버전 열기
                              </Button>
                            </li>
                          ))}
                        </ol>
                        <p>
                          이 답변은 파생 결과입니다. 독립적인 새 원본 증거로
                          취급하지 않습니다.
                        </p>
                        <Button
                          disabled={
                            busy ||
                            !write ||
                            answer.insufficient ||
                            !!answer.filedBatchId
                          }
                          onClick={() =>
                            perform(async () => {
                              const result = await api.post<{
                                outcome?: string;
                                reason?: string;
                              }>(
                                `/answers/${encodeURIComponent(answer.id)}/file`,
                                {},
                              );
                              if (result.outcome === "no-changes") {
                                setNotice(
                                  `모델의 변경 없음 사유: ${result.reason || "추가할 변경이 없습니다."}`,
                                );
                              } else {
                                setNotice(
                                  "답변을 검토 가능한 변경 제안으로 등록했습니다.",
                                );
                                navigate("review");
                              }
                            })
                          }
                        >
                          답변을 위키에 재편입 제안
                        </Button>
                      </article>
                    )}
                    {snapshot && (
                      <article className="op-answer">
                        <div className="op-section-head">
                          <h3>
                            {snapshot.title} · 고정 v{snapshot.version.number}
                          </h3>
                          <Button onClick={() => setSnapshot(null)}>
                            인용 본문 닫기
                          </Button>
                        </div>
                        <p>
                          현재 권한을 재확인한 고정 버전입니다. 최신 발행본과
                          다를 수 있습니다.
                        </p>
                        <Markdown
                          text={snapshot.version.content}
                          readAttachment={readAttachment}
                        />
                      </article>
                    )}
                  </section>
                )}
                {tab === "lint" && dataReady && (
                  <section className="op-panel">
                    <h2>지식 건강 점검</h2>
                    <p>
                      깨진 연결·고립·근거와 검증 시점 누락·명시 사실 상충을
                      검사합니다. 구조 점검은 자연어 진실성 검증이 아닙니다.
                    </p>
                    <Button
                      variant="primary"
                      disabled={busy || !write}
                      onClick={() =>
                        perform(async () => {
                          const sequence = loadSequence.current;
                          setIssues(null);
                          const accepted = await api.post<unknown>("/lint", {});
                          const result = await completedJob<{ issues: Issue[] }>(accepted);
                          if (sequence === loadSequence.current) setIssues(result.issues);
                        }, false)
                      }
                    >
                      서버 위키 점검
                    </Button>
                    {issues !== null && (
                      <>
                        <p role="status">
                          현재 접근 범위에서 {issues.length}개 점검 항목을
                          찾았습니다.
                        </p>
                        <ul>
                          {issues.map((i) => (
                            <li key={i.id}>
                              <strong>{i.kind}</strong> — {i.detail}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </section>
                )}
                {tab === "jobs" &&
                  !preview &&
                  identity.capabilities?.includes("jobs.read") && (
                    <>
                      <p>
                        서버 접수 작업은 이 창을 닫아도 유지됩니다. 개인 요청은
                        원래 세션의 로그아웃·만료·IdP 권한 회수 시 재검사로
                        중단됩니다. 취소 요청과 실제 취소 완료는 구분됩니다.
                      </p>
                      {identity.capabilities.includes("jobs.manage") &&
                        !directoryConfigured && (
                          <p role="status">
                            무인 실행 주체의 현재 디렉터리 확인 경로가
                            미설정이어서 예약 실행을 차단합니다. 개인 대화형
                            요청과 구조 점검은 별도입니다.
                          </p>
                        )}
                      <JobsPanel
                        api={api}
                        capabilities={identity.capabilities ?? []}
                        executionIdentities={executionIdentities}
                        initialJobId={
                          target?.targetKind === "job"
                            ? target.targetId
                            : undefined
                        }
                        key={`${identity.workspaceId}:${identity.principalId}`}
                        onExpired={clearProtected}
                      />
                    </>
                  )}
                {tab === "jobs" &&
                  target?.targetKind === "job" &&
                  !identity.capabilities?.includes("jobs.read") && (
                    <p role="alert">대상이 없거나 현재 접근할 수 없습니다.</p>
                  )}
                {tab === "jobs" &&
                  !target &&
                  !identity.capabilities?.includes("jobs.read") && (
                    <section className="op-panel">
                      <div className="op-section-head">
                        <h2>내 작업 시도 이력</h2>
                        <Button disabled={busy} onClick={() => perform(load)}>
                          새로고침
                        </Button>
                      </div>
                      <p>실패·취소·미실행은 성공으로 집계하지 않습니다.</p>
                      {!jobs.length ? (
                        <p>등록된 작업이 없습니다.</p>
                      ) : (
                        <div
                          className="op-table-scroll"
                          tabIndex={0}
                          aria-label="작업 목록 가로 스크롤"
                        >
                          <table>
                            <thead>
                              <tr>
                                <th>작업 ID</th>
                                <th>종류</th>
                                <th>상태</th>
                                <th>오류</th>
                              </tr>
                            </thead>
                            <tbody>
                              {pageItems(jobs, jobPage).map((j) => (
                                <tr key={j.id}>
                                  <td>{j.id}</td>
                                  <td>{j.kind || j.operation}</td>
                                  <td>{statusLabels[j.status] || j.status}</td>
                                  <td>{j.error_code || j.error || "—"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                      <ListPager
                        page={jobPage}
                        count={jobs.length}
                        change={setJobPage}
                      />
                    </section>
                  )}
                {tab === "usage" && (
                  <section className="op-panel">
                    <h2>서버 사용량</h2>
                    {preview && (
                      <Badge tone="plum">
                        합성 예시 집계 · 실측이 아닙니다
                      </Badge>
                    )}
                    <label>
                      조회 기간
                      <select
                        value={usageDays}
                        disabled={busy}
                        onChange={(e) => {
                          const days = Number(e.target.value) as
                            7 | 14 | 30 | 90;
                          setUsageDays(days);
                        }}
                      >
                        <option value={7}>최근 7일</option>
                        <option value={14}>최근 14일</option>
                        <option value={30}>최근 30일</option>
                        <option value={90}>최근 90일</option>
                      </select>
                    </label>
                    <Button disabled={busy} onClick={() => void refreshUsage()}>
                      집계 새로고침
                    </Button>
                    {!preview && usage && (
                      <>
                        <a
                          className="button secondary"
                          href={`/api/v1/usage/export?days=${usageDays}`}
                          download="agent-knowledge-hub-usage.csv"
                        >
                          호출 CSV
                        </a>
                        <a
                          className="button secondary"
                          href={"/api/v1/usage/model-export?days=" + usageDays}
                          download="agent-knowledge-hub-model-usage.csv"
                        >
                          모델 사용량 CSV
                        </a>
                      </>
                    )}
                    {usage ? (
                      <Suspense
                        fallback={<p role="status">집계를 불러오는 중…</p>}
                      >
                        <UsageReport data={usage} />
                      </Suspense>
                    ) : (
                      <p role={usageError ? "alert" : "status"}>
                        {usageError || "서버 집계를 확인하고 있습니다…"}{" "}
                        미연결을 0건으로 대체하지 않습니다.
                      </p>
                    )}
                  </section>
                )}
              </>
            )}
          </>
        )}
        <footer className="op-footer">
          {preview
            ? "목업 · 메모리 시연 · 실제 권한 변경 없음"
            : "서버 저장 · 현재 권한 재검사 · 검토 후 발행"}
          <span>
            실제 모델 품질과 운영 인수 결과는 별도 검증 기록을 따릅니다.
          </span>
        </footer>
      </main>
    </ConsoleShell>
  );
}

function PublishedRow({
  page,
  api,
  spaceId,
  readAttachment,
}: {
  page: PublishedPage;
  api: OperationalApi;
  spaceId: string;
  readAttachment: (id: string) => Promise<ImagePreview>;
}) {
  const [open, setOpen] = useState(false),
    [body, setBody] = useState(""),
    [error, setError] = useState("");
  useEffect(() => {
    setBody("");
    setError("");
    if (!open || page.content !== undefined) return;
    const controller = new AbortController();
    void api
      .request<{ version: { content: string } }>(
        snapshotPath(page.id, page.version),
        "GET",
        undefined,
        undefined,
        undefined,
        controller.signal,
      )
      .then((data) => {
        if (!controller.signal.aborted) setBody(data.version.content);
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error ? e.message : "본문을 불러오지 못했습니다.",
          );
      });
    return () => controller.abort();
  }, [open, page.content, page.id, page.version, api]);
  return (
    <article>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>
          <strong>{page.title}</strong>
          <Badge>v{page.version}</Badge>
          <Badge>
            {page.currentRecommendation === true
              ? "현재 권고 대상"
              : page.currentRecommendation === false
                ? "현재 권고 비대상"
                : "상태 미확인"}
          </Badge>
          {page.reviewOverdue === true && <Badge>검토 기한 경과</Badge>}
          {page.currentRecommendation === false && (
            <span>
              {[
                typeof page.lifecycle === "string" &&
                  page.lifecycle &&
                  page.lifecycle !== "active" &&
                  `생애주기: ${page.lifecycle}`,
                typeof page.effectiveFrom === "string" &&
                  page.effectiveFrom &&
                  `시행일: ${page.effectiveFrom}`,
                typeof page.replacementId === "string" &&
                  page.replacementId &&
                  "대체 문서 지정됨",
              ]
                .filter(Boolean)
                .join(" · ") || "비대상 사유 미확인"}
            </span>
          )}
          <span>{page.summary}</span>
        </summary>
        {error && <p role="alert">{error}</p>}
        <Markdown text={page.content ?? body} readAttachment={readAttachment} />
        <small>
          페이지 {page.id} · 현재 조회 버전 {page.version}
        </small>
        <a href={documentHref(spaceId, page.id)}>
          문서 고유 링크 · 편집과 댓글
        </a>
      </details>
    </article>
  );
}
