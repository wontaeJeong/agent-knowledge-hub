import { useState } from "react";
import { Button } from "../ui/primitives";

export function DisclosureAudience({
  author,
  choices,
  reviewers,
  busy,
  onSubmit,
}: {
  author: string;
  choices: string[];
  reviewers: string[];
  busy: boolean;
  onSubmit: (reviewerId: string, readers: string[]) => void;
}) {
  const [reviewer, setReviewer] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const eligible = reviewers.filter(
    (id) => id !== author && choices.includes(id),
  );
  const audience = choices
    .filter((id) => id === author || id === reviewer || selected.includes(id))
    .sort();
  return (
    <fieldset disabled={busy}>
      <legend>선택 원본의 팀 공개 검토 요청</legend>
      <p>
        공개 검토자가 선택한 원본과 독자를 확인한 뒤 공유 변경안을 만들 수
        있습니다. 지식 승인과 발행은 별도로 진행합니다.
      </p>
      <label>
        공개 검토자
        <select
          aria-label="공개 검토자"
          value={reviewer}
          onChange={(e) => setReviewer(e.target.value)}
        >
          <option value="">검토자 선택</option>
          {eligible.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </label>
      {!eligible.length && (
        <p>현재 원본을 검토할 수 있는 공개 검토자가 없습니다.</p>
      )}
      <fieldset>
        <legend>승인 후 공유할 독자</legend>
        <p>작성자와 현재 검토자는 자동으로 포함됩니다.</p>
        {choices.map((id) => (
          <label className="import-reader" key={id}>
            <input
              type="checkbox"
              checked={audience.includes(id)}
              disabled={id === author || id === reviewer}
              onChange={(e) => {
                const checked = e.currentTarget.checked;
                setSelected((previous) =>
                  checked
                    ? [...previous, id]
                    : previous.filter((item) => item !== id),
                );
              }}
            />
            {id}
          </label>
        ))}
      </fieldset>
      <p>
        요청할 공개 대상 <output>{audience.join(", ")}</output>
      </p>
      <Button
        disabled={!eligible.includes(reviewer) || !audience.includes(author)}
        onClick={() => onSubmit(reviewer, audience)}
      >
        선택 원본과 새 독자 검토 요청
      </Button>
    </fieldset>
  );
}
