import { useEffect, useMemo, useState, useRef } from "react";
import { OperationalApi, type Identity } from "./api";
import "./controlled-audiences.css";
type Projection = {
  title: string;
  text: string;
  expiresAt: string;
  mode: string;
};
type Publication = Projection & {
  id: string;
  hash: string;
  status: string;
  pageId: string;
  version: number;
  sourceIds: string[];
  guestIssuer: string | null;
  guestSubject: string | null;
  organizationId: string;
  sourceSnapshots: { sourceId: string; hash: string }[];
  sourceAuthorizations: number;
  disclosures: string[];
  reviews: string[];
};
export default function ControlledAudiences() {
  const params = useMemo(() => new URLSearchParams(location.search), []),
    workspace = params.get("space") ?? "",
    publicationId = params.get("publication") ?? "",
    visitor = params.get("audience") === "1";
  const api = useMemo(
    () => new OperationalApi("", visitor ? "" : workspace),
    [visitor, workspace],
  );
  const [identity, setIdentity] = useState<Identity | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [page, setPage] = useState<Projection | null>(null),
    [selected, setSelected] = useState<Publication | null>(null),
    [items, setItems] = useState<Publication[]>([]),
    [loadId, setLoadId] = useState(publicationId),
    [invitation, setInvitation] = useState("");
  const readSequence = useRef(0);
  const [token, setToken] = useState(() => location.hash.slice(1));
  const [mode, setMode] = useState("company"),
    [sourcePage, setSourcePage] = useState(""),
    [version, setVersion] = useState(1),
    [title, setTitle] = useState(""),
    [text, setText] = useState(""),
    [recipient, setRecipient] = useState(""),
    [expires, setExpires] = useState(""),
    [attest, setAttest] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "요청을 처리하지 못했습니다.");
      setPage(null);
      setSelected(null);
      setItems([]);
      setInvitation("");
    } finally {
      setBusy(false);
    }
  };
  const read = async () => {
    const sequence = ++readSequence.current;
    const r = await fetch(
      `/api/v1/audience-view/${encodeURIComponent(workspace)}/${encodeURIComponent(publicationId)}`,
      { cache: "no-store", redirect: "error" },
    );
    const data = await r.json();
    if (sequence !== readSequence.current) return;
    if (!r.ok) {
      setPage(null);
      throw Error(data.code ?? "접근할 수 없습니다.");
    }
    setPage(data);
  };
  useEffect(() => {
    if (location.hash)
      history.replaceState(null, "", location.pathname + location.search);
    void api
      .me()
      .then(setIdentity)
      .catch(() => setIdentity(null));
    if (visitor) {
      void run(read);
      const timer = setInterval(
        () =>
          void read().catch(() => {
            setPage(null);
            setError("현재 공개 상태를 확인할 수 없습니다.");
          }),
        15000,
      );
      return () => {
        readSequence.current++;
        clearInterval(timer);
      };
    }
    void api
      .me()
      .then(() => api.get<Publication[]>("/audiences"))
      .then(setItems)
      .catch((e) => setError(e.message));
  }, [api, visitor]);
  const selectedWorkspace = workspace || identity?.workspaceId || "";
  const link = (id: string) =>
    `${location.origin}/?audience=1&space=${encodeURIComponent(selectedWorkspace)}&publication=${encodeURIComponent(id)}`;
  const action = async (name: string) => {
    if (!selected) return;
    await run(async () => {
      const result = await api.post<
        Publication | { revoked: boolean } | { invitationFragment: string }
      >(
        `/audiences/${selected.id}/${name}`,
        ["revoke", "invitation"].includes(name) ? {} : { hash: selected.hash },
      );
      if ("invitationFragment" in result)
        setInvitation(link(selected.id) + "#" + result.invitationFragment);
      else if ("revoked" in result) {
        setSelected(null);
        setItems([]);
      } else {
        setSelected(result);
        setItems((items) =>
          items.map((item) => (item.id === result.id ? result : item)),
        );
      }
    });
  };
  return (
    <main className="controlled-audiences">
      <header>
        <a href="/?app=1">agent-knowledge-hub</a>
        <h1>{visitor ? "공개 문서" : "공개 범위별 발행"}</h1>
      </header>
      {error && (
        <p role="alert" className="audience-error">
          {error}
        </p>
      )}
      {visitor ? (
        <>
          {page ? (
            <article>
              <h2>{page.title}</h2>
              <p className="audience-meta">
                만료: {new Date(page.expiresAt).toLocaleString()}
              </p>
              <div className="audience-text">{page.text}</div>
            </article>
          ) : (
            <p>
              이 문서를 열 수 없습니다. 로그인, 초대 수락 또는 현재 공개 상태를
              확인하세요.
            </p>
          )}
          {!identity &&
            !token &&
            page?.mode !== "anonymous" &&
            page?.mode !== "guest" && (
              <p>
                <a href="/auth/login">SSO 로그인</a> 후 받은 링크를 다시 여세요.
              </p>
            )}
          {page?.mode === "guest" && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  readSequence.current++;
                  setPage(null);
                  const response = await fetch(
                    `/api/v1/audience-logout/${workspace}/${publicationId}`,
                    { method: "POST" },
                  );
                  readSequence.current++;
                  setPage(null);
                  if (!response.ok) throw Error("게스트 세션을 종료하지 못했습니다.");
                })
              }
            >
              게스트 세션 종료
            </button>
          )}
          {token && (
            <section>
              <h2>초대 수락</h2>
              <p>
                지정된 계정의 로그인이 확인되면 초대를 수락합니다. 이 문서의
                발행본만 열람할 수 있습니다.
              </p>
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await fetch(
                      `/api/v1/audience-login/${workspace}/${publicationId}`,
                      {
                        method: "POST",
                        headers: {
                          "Content-Type": "application/json",
                        },
                        body: JSON.stringify({ token }),
                      },
                    );
                    if (!r.ok) throw Error("초대를 수락할 수 없습니다.");
                    const result = await r.json();
                    location.assign(result.authorizationUrl);
                  })
                }
              >
                초대 계정으로 로그인
              </button>
            </section>
          )}
        </>
      ) : (
        <>
          <p>
            전사 로그인, 지정 게스트, 익명 공개는 각각 별도 정책으로 활성화해야
            합니다. 기본값은 비활성입니다.
          </p>
          {!identity && <a href="/auth/login">SSO 로그인</a>}
          <section>
            <h2>정제본 작성</h2>
            <p>
              공개할 제목과 본문을 직접 작성하세요. 내용의 공개 적합성은 원본
              공개 승인자와 독립 검토자가 확인합니다. 이미지·첨부·링크는
              제공하지 않습니다.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const p = await api.post<Publication>("/audiences", {
                    pageId: sourcePage,
                    version,
                    mode,
                    title,
                    text,
                    expiresAt: new Date(expires).toISOString(),
                    ...(mode === "guest" ? { guestSubject: recipient } : {}),
                  });
                  setSelected(p);
                  setLoadId(p.id);
                  setAttest(false);
                  setItems((old) => [p, ...old]);
                });
              }}
            >
              <div className="audience-grid">
                <label>
                  문서 ID
                  <input
                    required
                    value={sourcePage}
                    onChange={(e) => setSourcePage(e.target.value)}
                  />
                </label>
                <label>
                  현재 버전
                  <input
                    required
                    type="number"
                    min="1"
                    value={version}
                    onChange={(e) => setVersion(Number(e.target.value))}
                  />
                </label>
                <label>
                  독자 범위
                  <select
                    value={mode}
                    onChange={(e) => setMode(e.target.value)}
                  >
                    <option value="company">허용 조직의 로그인 사용자</option>
                    <option value="guest">지정 게스트</option>
                    <option value="anonymous">익명</option>
                  </select>
                </label>
                <label>
                  만료 시각 (최대 7일)
                  <input
                    required
                    type="datetime-local"
                    value={expires}
                    onChange={(e) => setExpires(e.target.value)}
                  />
                </label>
              </div>
              {mode === "guest" && (
                <label>
                  게스트 OIDC subject
                  <input
                    required
                    value={recipient}
                    onChange={(e) => setRecipient(e.target.value)}
                  />
                </label>
              )}
              <label>
                공개 제목
                <input
                  required
                  maxLength={200}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label>
                공개 본문
                <textarea
                  required
                  rows={6}
                  maxLength={20000}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
              <button disabled={busy || !identity}>미리보기 저장</button>
            </form>
          </section>
          <section>
            <h2>검토할 발행본</h2>
            <div className="audience-actions">
              <label>
                발행 ID
                <input
                  value={loadId}
                  onChange={(e) => setLoadId(e.target.value)}
                />
              </label>
              <button
                disabled={busy || !loadId}
                onClick={() =>
                  void run(async () => {
                    setSelected(
                      await api.get<Publication>(
                        "/audiences/" + encodeURIComponent(loadId),
                      ),
                    );
                    setAttest(false);
                  })
                }
              >
                불러오기
              </button>
              <button
                disabled={busy || !loadId}
                onClick={() =>
                  void run(async () => {
                    await api.post(
                      `/audiences/${encodeURIComponent(loadId)}/revoke`,
                      {},
                    );
                    setSelected(null);
                    setItems([]);
                  })
                }
              >
                ID로 폐기
              </button>
            </div>
            {items.length > 0 && (
              <ul>
                {items.map((p) => (
                  <li key={p.id}>
                    <button
                      onClick={() => {
                        setLoadId(p.id);
                        void run(async () => {
                          setSelected(
                            await api.get<Publication>("/audiences/" + p.id),
                          );
                          setAttest(false);
                        });
                      }}
                    >
                      {p.title} · {p.status}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {selected && (
              <>
                <article>
                  <h3>{selected.title}</h3>
                  <div className="audience-text">{selected.text}</div>
                  <p>
                    범위: {selected.mode} · 상태: {selected.status} · 버전:{" "}
                    {selected.version}
                  </p>
                  <p>만료: {new Date(selected.expiresAt).toLocaleString()}</p>
                  <p>조직: {selected.organizationId}</p>
                  {selected.mode === "guest" && (
                    <p className="audience-hash">
                      초대 대상: {selected.guestIssuer} ·{" "}
                      {selected.guestSubject}
                    </p>
                  )}
                  <p>원본: {selected.sourceIds.join(", ")}</p>
                  {selected.sourceSnapshots.map((s) => (
                    <p className="audience-hash" key={s.sourceId}>
                      {s.sourceId} · SHA256 {s.hash}
                    </p>
                  ))}
                  <p>
                    원본 책임 확인 {selected.disclosures.length}건 · 조직 Owner
                    공개 권한 승인 {selected.sourceAuthorizations}건 · 독립 검토{" "}
                    {selected.reviews.length}건
                  </p>
                  <p className="audience-hash">검토 해시: {selected.hash}</p>
                  <p className="audience-hash">발행 ID: {selected.id}</p>
                </article>
                <label className="audience-attest">
                  <input
                    type="checkbox"
                    checked={attest}
                    onChange={(e) => setAttest(e.target.checked)}
                  />{" "}
                  이 내용과 독자 범위·기한을 확인했으며, 원본 책임 확인 시 해당
                  원본의 공개 결정 책임을 명시합니다. Owner 승인은 이
                  원본·범위·기한에 한정된 공개 권한을 부여합니다.
                </label>
                <div className="audience-actions">
                  {[
                    ["disclose", "원본 책임 확인"],
                    ["authorize-disclosure", "Owner 공개 권한 승인"],
                    ["review", "독립 검토 승인"],
                    ["publish", "별도 발행"],
                  ].map(([name, label]) => (
                    <button
                      key={name}
                      disabled={busy || !attest || selected.status !== "draft"}
                      onClick={() => void action(name)}
                    >
                      {label}
                    </button>
                  ))}
                  <button disabled={busy} onClick={() => void action("revoke")}>
                    폐기
                  </button>
                </div>
                {selected.status === "published" && (
                  <p>
                    <a href={link(selected.id)}>방문자 화면</a>
                  </p>
                )}
                {selected.status === "published" &&
                  selected.mode === "guest" && (
                    <button
                      disabled={busy}
                      onClick={() => void action("invitation")}
                    >
                      초대 링크 발급
                    </button>
                  )}
                {invitation && (
                  <label>
                    초대 링크 (이 화면에서만 제공)
                    <input readOnly value={invitation} />
                  </label>
                )}
              </>
            )}
          </section>
        </>
      )}
    </main>
  );
}
