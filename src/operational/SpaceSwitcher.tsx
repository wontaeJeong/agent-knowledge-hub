import { useEffect, useState } from "react";
import { ApiError, type Identity, type OperationalApi } from "./api";
import { Button } from "../ui/primitives";

type Space = {
  id: string;
  namespaceSlug: string;
  slug: string;
  role: string;
  legacyAccess?: boolean;
};

export function SpaceSwitcher({
  api,
  identity,
  busy,
  onSpace,
  onDenied,
}: {
  api: OperationalApi;
  identity: Identity;
  busy: boolean;
  onSpace: (id: string) => void;
  onDenied: (message: string) => void;
}) {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    api
      .get<{ items: Space[] }>("/spaces")
      .then((result) => {
        if (active) setSpaces(result.items);
      })
      .catch((e) => {
        if (!active) return;
        setSpaces([]);
        if (e instanceof ApiError && e.status === 403)
          onDenied("공간 접근 권한이 변경되어 보호 내용을 비웠습니다.");
        else setError(true);
      });
    return () => {
      active = false;
    };
  }, [api, identity.workspaceId, identity.principalId, retry, onDenied]);
  if (error)
    return (
      <div role="status" className="op-context">
        공간 목록을 불러오지 못했습니다.{" "}
        <Button onClick={() => setRetry((n) => n + 1)}>
          공간 목록 다시 시도
        </Button>
      </div>
    );
  return spaces.length ? (
    <div className="op-context">
      <label>
        지식 공간
        <select
          value={identity.workspaceId}
          disabled={busy}
          onChange={(e) => {
            if (
              window.confirm(
                "공간을 전환하면 저장하지 않은 입력과 현재 화면을 비웁니다. 전환할까요?",
              )
            )
              onSpace(e.target.value);
          }}
        >
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.legacyAccess
                ? `기존 공간 ${s.id}`
                : `@${s.namespaceSlug}/${s.slug}`}{" "}
              · {s.role}
            </option>
          ))}
        </select>
      </label>
    </div>
  ) : null;
}
