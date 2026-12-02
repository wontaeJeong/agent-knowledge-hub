# 개발 에이전트 호스트와 합성 위키 연결

2026-12-02 macOS에서 설치된 CLI와 저장소의 stdio MCP 엔트리·합성 HTTP 서비스를 사용했다. 별도 임시 프로젝트, 호스트별 설정과 위키 디렉터리, 루프백 전용 통신을 사용했다. 회사 계정, 외부 모델, 실제 업무 문서는 사용하지 않았다.

| 호스트 | 실제 실행 | 확인한 결과 |
|---|---|---|
| Codex CLI 0.173.0 | `codex app-server --listen stdio://`에 초기화 후 `mcpServerStatus/list` 요청. 임시 thread에서 `mcpServer/tool/call` 실행 | 위키 도구 9개를 발견했다. 동기화와 고정된 합성 공유 문서 읽기, 개인 수정본 쓰기·재동기화·다시 읽기, 명시적인 공유 제안까지 통과했다. 제안 상태는 pending이었다. |
| Claude Code 2.1.261 | 별도 CLAUDE_CONFIG_DIR에서 `claude mcp add-json`으로 stdio 엔트리를 등록한 뒤 `claude mcp list` 실행 | CLI가 Connected를 반환했다. 커넥터의 새 상태 파일에서 공유 문서 1개, 성공한 동기화 시각, 오류 없음이 확인됐다. |
| OpenCode 2.3.0 | 합성 커넥터를 등록한 전용 서버의 MCP 상태를 조회하고 같은 서버에 연결한 CLI에서 목록을 확인했다. | 0·162ms에는 빈 목록, 272ms에는 pending, 383ms에는 connected였다. 실제 stdio 초기화와 tools/list에서 커넥터 버전 0.1.0과 도구 9개를 확인했다. |

Codex 검증 후 서버의 공유본은 기존 v1 본문이었고, 개인 변경은 별도의 검토 대기 제안으로 남았다. OpenCode에서는 시작 직후의 단발 `mcp list --standalone`이 빈 목록으로 종료했다. 임시 서버의 `/api/mcp`가 준비된 후 같은 주소로 `opencode mcp list --server URL`을 실행해 연결을 확인했다.

## 재현 조건

1. 임시 디렉터리에 [합성 서비스 설정 예시](../../../scripts/wiki-connector/example-config.json)를 복사한다. 호스트가 열 자료와 토큰, 파일의 저장 위치를 합성 공간으로 한정한다. `node scripts/wiki-connector/cli.mjs serve CONFIG.json`으로 서비스의 루프백 포트를 확인한다.
2. 호스트마다 새로운 로컬 디렉터리를 만들고 [커넥터 설정](../../../docs/LOCAL_WIKI.md)의 stdio command와 환경변수를 등록한다. 서비스 URL 경로는 `/sync`다. 자격이나 URL이 달라지면 다른 디렉터리를 사용한다.
3. Codex에서 도구 목록을 기다린 뒤 `wiki_status → wiki_sync → wiki_read → wiki_write → wiki_sync → wiki_read → wiki_propose_change`를 호출한다. 제안의 pageId, 공유 공간과 기준 공유 버전, 최신 개인 버전을 일치시킨다. 읽은 본문이 단계마다 각 작업본의 내용과 일치하는지, 마지막 제안이 독립 검토 대기인지 대조한다.
4. 확보한 검증 수준을 호스트별로 기록한다. 도구 발견과 동기화, 실제 업무의 후속 성공률은 별도의 측정값이다. 두 장치의 충돌·재연결은 [클라이언트 회귀](../../../scripts/wiki-connector/client.test.mjs)와 [stdio MCP 회귀](../../../scripts/wiki-connector/mcp.test.mjs)에서 별도로 검증한다.

실험의 독립 판정과 업무 효과는 [평가 계약](../../EVALUATION.md)을 따른다. 이 기록의 범위는 합성 호스트 호환성이다.
