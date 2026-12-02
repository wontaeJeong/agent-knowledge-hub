import { useEffect, useState } from "react";
import { Button } from "../ui/primitives";
import type { Draft } from "../domain/wiki";
import type { OperationalApi } from "./api";

type Base = { content: string } | { error: string } | null;

export function ReviewComparison({
  api,
  draft,
  latestVersion,
}: {
  api: OperationalApi;
  draft: Draft;
  latestVersion?: number;
}) {
  const [open, setOpen] = useState(false);
  const [base, setBase] = useState<Base>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open || !draft.baseVersion) return;
    let sequence = 0;
    const read = async () => {
      const request = ++sequence;
      setBase(null);
      try {
        const result = await api.get<{
          pageId: string;
          number: number;
          content: string;
        }>(
          `/versions/pages/${encodeURIComponent(draft.id)}/${draft.baseVersion}`,
        );
        if (
          result.pageId !== draft.id ||
          result.number !== draft.baseVersion ||
          typeof result.content !== "string"
        )
          throw Error("기준 문서 또는 버전이 일치하지 않습니다.");
        if (request === sequence) setBase({ content: result.content });
      } catch {
        if (request === sequence)
          setBase({ error: "현재 권한으로 기준 버전을 조회할 수 없습니다." });
      }
    };
    void read();
    window.addEventListener("focus", read);
    const timer = setInterval(read, 60000);
    return () => {
      sequence++;
      clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [api, draft.id, draft.baseVersion, open, retry]);

  const created = draft.baseVersion === 0;
  return (
    <details
      onToggle={(e) => {
        const next = e.currentTarget.open;
        if (!next) setBase(null);
        setOpen(next);
      }}
    >
      <summary>
        {draft.title} ·{" "}
        {created
          ? "새 페이지 → v1"
          : `기준 v${draft.baseVersion} → v${draft.baseVersion + 1}`}
      </summary>
      {open && (
        <>
          {latestVersion !== undefined &&
            latestVersion !== draft.baseVersion && (
              <p>최근 조회한 발행본은 v{latestVersion}입니다.</p>
            )}
          {base && "error" in base ? (
            <p role="alert">
              {base.error}{" "}
              <Button onClick={() => setRetry((n) => n + 1)}>
                기준 버전 다시 조회
              </Button>
            </p>
          ) : created || (base && "content" in base) ? (
            <>
              <div className="op-diff">
                <div>
                  <h4>
                    {created
                      ? "새 페이지"
                      : `기준 발행본 · v${draft.baseVersion}`}
                  </h4>
                  {created ? (
                    <p>이 제안에는 기준 발행본이 없습니다.</p>
                  ) : (
                    <pre>
                      {base && "content" in base && (base.content || "빈 본문")}
                    </pre>
                  )}
                </div>
                <div>
                  <h4>변경 제안</h4>
                  <pre>{draft.content}</pre>
                </div>
              </div>
              <p>근거: {draft.sourceIds.join(", ")}</p>
            </>
          ) : (
            <p role="status">현재 권한으로 기준 버전을 조회합니다.</p>
          )}
        </>
      )}
    </details>
  );
}
