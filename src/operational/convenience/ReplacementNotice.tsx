import { documentHref } from "../api";

export interface Replacement {
  id: string;
  title: string;
  reason: string | null;
}

export function ReplacementNotice({ spaceId, replacement }: {
  spaceId?: string;
  replacement?: Replacement | null;
}) {
  if (!spaceId || !replacement) return null;
  return (
    <aside className="op-replacement" aria-label="문서 통합 안내">
      <p>이 문서는 <a href={documentHref(spaceId, replacement.id)}>{replacement.title}</a> 문서로 통합되었습니다.</p>
      <p>{replacement.reason ? `통합 사유 · ${replacement.reason}` : "통합 사유 기록 없음"}</p>
    </aside>
  );
}
