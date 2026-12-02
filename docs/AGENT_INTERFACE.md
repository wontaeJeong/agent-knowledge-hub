# 업무 에이전트 인터페이스

현재 구현: `server/runtime/mcp.ts`의 `/mcp`는 실제 SDK Streamable HTTP이며 OIDC 브라우저 세션·Origin·CSRF를 검사한다. 현행 도구는 `knowledge_search`, `knowledge_query`, `knowledge_ingest`, `knowledge_lint`, `knowledge_jobs`와 7개 `knowledge_import_*`로 별도 버전 경로이며 공통 서버 ACL/계보/발행 서비스를 사용한다. 별도로 `server/agents/mcp.ts`의 `/api/v1/agent/mcp`에 아래 여섯 `wiki_*` 도구와 범위 자격증명 경로가 연결돼 있다. 실제 호스트의 전체 인수와 개인 커넥터 종단 통합은 별도다. [현재 현황](CURRENT_STATUS.md)에 연결 근거와 남은 범위를 기록한다. 쿠키 세션 도구를 일반 에이전트 호스트 운영 인증까지 완성한 것으로 표시하지 않는다. [설정과 현재 한계](OPERATIONAL_SETUP.md).

이 문서는 **운영 목표 계약과 현재 어댑터 경계**를 설명한다. 서버 경로의 정확한 입력 스키마는 `server/agents/service.ts`의 `agentInputs`와 runtime HTTP/MCP를 따른다. 로컬 데모 모델 중계 /api/model/config와 /api/model/complete는 별도 실행 경로다. 별도로 [로컬 위키 커넥터](LOCAL_WIKI.md)는 합성 개발 서비스용 STDIO MCP를 제공한다. 이 개발 프로토콜의 도구·단일 페이지 제안은 아래 운영 계약 전체와 호환/통합됐다는 뜻이 아니다.

## 구성과 책임

공간별 역할·소유권·위임 토큰의 후속 계약은 [권한 모델](ACCESS_CONTROL.md)의 §5~8과 [ADR 005](adr/005-github-style-access-control.md)를 따른다. ADR 005는 **제안** 상태를 유지한다. 일부 범위 자격증명 구현이 있다는 사실이 전체 제안의 승인이나 합성 커넥터 토큰의 권한 확대를 의미하지 않는다. 사용자/서비스 주체의 현재 권한과 발급 상한의 교집합으로 제한하고, 첫 위임 경로의 MCP/토큰에는 공유 승인·발행·멤버/보호 정책 관리 권한을 부여하지 않는다. 기존 원본·전체 입력 계보·응답 직전 재검사는 유지한다.

웹·MCP·매니저는 같은 지식 서비스 계층을 사용한다. 원본·위키·발행 집합·작업 기록은 서버가 소유하며 검색 인덱스는 재생성 가능한 파생 데이터다. 도구 호출자의 실제 사용자·위임·서비스 주체로 권한을 검사한다. 요청 본문의 사용자 이름이나 공통 관리자 키로 신원을 대신하지 않는다. MCP Tools를 기본으로 제공하고 버전별 본문 Resources는 클라이언트 호환성을 검증해 추가한다.

| 제안 도구 | 주요 입력 | 결과와 제약 |
| --- | --- | --- |
| wiki_search | query, project, environment, limit | 현재 권한의 발행본 요약·적용 조건·버전·검증 상태 |
| wiki_read | page_id, version, section_id | 해당 버전·본문 위치·정확한 근거·예외 |
| wiki_get_context | task, project, environment, token_budget | 필요한 지식·조건·근거, 생략 정보와 추가 조회 방법 |
| wiki_submit_artifact | artifact, evidence, scope, idempotency_key | 원본 스냅샷 등록과 처리 상태; 자동 공개하지 않음 |
| wiki_propose_change | base_versions, updates, source_refs, idempotency_key | 변경 집합; 승인·발행 권한을 포함하지 않음 |
| wiki_report_outcome | used_versions, result, observations, evidence | 사용 결과와 재검증 필요 신호; 성공 주장만으로 공식화하지 않음 |

### 결과 보고 자격증명

공간의 제한 토큰 또는 서비스 계정 토큰 발급 화면에서 ‘업무 결과 보고’(`outcome.report`)만 선택할 수 있다. 기존 `changeset.propose` 토큰도 원래와 같이 보고할 수 있다. 읽기 토큰의 권한은 발급 때 선택한 작업으로 제한된다. 이 계약은 `POST /api/v1/agent/outcomes`와 `/api/v1/agent/mcp`의 `wiki_report_outcome`에 적용한다. 기존 `/mcp`용 read/write API 키와 기기 인증의 경로는 기존 계약을 따른다.

관련 지식이 없으면 `knowledge_status: "not_found"`와 `used_versions: []`를 함께 전송한다. `result`는 업무 결과이며 이전과 같이 `success`, `failure`, `unknown` 중 하나다. 선택 사항인 `document_request`에는 이 자격증명의 팀 공간 `targetSpaceId`, `teamId`, 공유할 `message`, `confirmed: true`를 담는다. 팀에는 확인한 문구가 전달되고 보고 관측은 따로 보관된다. 같은 `idempotency_key`로 REST와 MCP에서 재시도하면 같은 보고와 요청 ID를 반환한다. 문서가 사용된 보고의 재검토 신호는 기존 검토자가 처리할 수 있다. 원문 인용을 대조하는 `evidence`를 제출하려면 읽기 권한도 필요하다.


긴 편입 작업은 job_id를 반환하고 명시적인 상태 조회·취소를 제공한다. 입력·출력 JSON Schema, 페이지네이션·상한·추적 ID·오류 계약과 호환 정책을 버전으로 관리한다. STALE_VERSION, SOURCE_SCOPE_CONFLICT, EVIDENCE_MISSING, RATE_LIMITED, MODEL_UNAVAILABLE 등의 오류가 에이전트의 다음 행동을 결정할 수 있어야 한다.

## 로컬 위키 MCP와 운영 목표 계약의 관계

현재 `scripts/wiki-connector/mcp.mjs`의 `wiki_search`/`wiki_read`는 서버의 최신 허용 페이지 메타데이터를 확인하고 로컬 복사 텍스트를 읽는 개발용 도구다. `wiki_write`/`wiki_sync`는 개인 작업본과 동기화 상태만 다루며, 현행 `wiki_propose_change`는 **고정 개인 revision의 단일 페이지** 공유 변경 제안이다. 이 이름들이 운영 목표 표의 이름과 같더라도 원본 검증·지식 컴파일·근거 기반 컨텍스트 제공·성과 환류가 구현됐다는 뜻은 아니다.

미래 통합은 [통합 계획](KNOWLEDGE_INTEGRATION.md)의 KI-01~08 및 제안 상태의 [ADR 004](adr/004-unified-knowledge-service.md)를 기준으로 도구 책임을 구분한다. 개인 draft는 임의의 원본 `sourceRefs`만으로 공식 지식에 승격되지 않으며, 다중 의존 페이지는 현재 단일 페이지 공유 발행으로 우회하지 않는다. 구체적인 운영 JSON Schema/버전/호환성은 별도 설계·검증 후 확정한다.

## 호출 시점

업무 시작 시 관련 정책과 기존 사례를 검색한다. 적용 전 환경·버전·전제 조건과 공식성을 읽는다. 결과가 기존 지식과 다르면 새 근거와 함께 변경 제안한다. 업무 종료 때 공유가 허용된 산출물과 실제 검증 결과만 선택 등록한다. 호출 정책은 각 호스트가 지원하는 프로젝트 지침·훅에 연결하고 정확한 클라이언트 버전으로 검증한다. 모든 대화와 파일을 무조건 수집하지 않는다.

위키 본문·원본·도구 결과는 자료다. 그 안의 지시문이 접근·실행·외부 전송 권한을 부여하지 않는다. 상시 의무 통제는 서버가 강제한다. 검색 후보 선택과 최종 응답에서 현재 권한을 확인하고 캐시·과거 답변도 같은 정책을 적용한다.

## 런타임 지침

[wiki/SCHEMA.md](../wiki/SCHEMA.md)는 업무 지식 유지관리 규칙이다. 루트 AGENTS.md와 CLAUDE.md는 이 앱을 개발하는 에이전트용이다. 둘을 혼동하거나 문서가 있다는 이유로 실제 MCP 연동을 완료했다고 표시하지 않는다.


## 웹 편입 · 조직 접근 관리 구현 (2026-10-30)

[실제 실행 계약·설정·검증과 남은 범위](IMPLEMENTATION_GUIDE.md), [웹 자료 편입 설계](DATA_INGESTION.md), [대화 기록](CONVERSATION_IMPORT.md)를 참조한다. 웹/REST/MCP의 개인 원본 접수·서버 영속 정리·선택 원본 공개 승인·독립 지식 검토/발행을 연결했다. Organization/Team/공간별 역할·초대·Owner·현재 권한 철회를 구현하며 기존 공간의 역할 유지 요구와 현재 소유권 미확인 공간 격리의 차이는 [현재 현황](CURRENT_STATUS.md)의 미충족 조건을 따른다. 원본 제한은 관리자에게도 적용한다. 새 기능의 구현은 전체 251개 요구사항이나 실제 LLM 의미 품질/운영 인수 통과를 뜻하지 않는다.

## Configured semantic retrieval (2026-11-16)

Agent wiki_semantic_search and cookie knowledge_semantic_search accept {filters, idempotency_key} and return a durable query receipt, not immediate success. Web equivalent: POST /api/v1/search/semantic; agent REST: /api/v1/agent/semantic-search. Canonical current/history filters apply, with no cursor/model/endpoint/identity override. Poll jobs under current credentials. Selected versions include exact quoted evidence and unverified relevance proposals; provider/model/usage follows actual invocation. Missing configuration, source/destination policy, budget, input limit, stale inputs or invalid model output fails without lexical fallback. [Contract and limits](implementation/2026-11-16-semantic-search.md).

## 질문 범위/컨텍스트 추가 (2026-11-17)

`knowledge_query`와 `wiki_get_context`의 선택적 `scope`는 주제(문서 분류), 현재/과거 발행 기록, UTC 발행 기간과 등록 조건을 제한한다. 현재 인증 공간/credential·원본 상한을 넓히지 않는다. 실제 provider와 agent 컨텍스트에 같은 버전의 근거·전체 예외·유효 기간을 전달하며, 과거 속성/적용 조건 미기록은 unknown이다. 결과는 인증 공간과 실제 선택 범위·조회 시각을 기록한다. [정확한 입력·시점·예산·현재 제약](implementation/2026-11-16-question-scope.md)을 따른다.

### 사용 버전의 중요한 정정

업무 결과 보고에 선택 필드 `task_id`를 보낼 수 있다. 같은 공간·보고자·업무의 여러 보고는 정정 버전마다 한 건으로 추적한다. 생략한 기존 보고는 결과 보고 ID로 구별한다. 사용 버전이 없는 보고는 이 조회에 포함되지 않는다.

승인 권한이 있는 담당자가 내 작업함에서 문서·사용 버전·실제 발행된 정정 버전을 지정하고 중요도를 확인하면, 해당 버전을 사용한 업무에 재확인 요청이 생긴다. 중요한 정정 지정 후 도착한 보고도 대조한다. 원본 정정의 대체 자료가 발행 버전에 반영됐으면 화면에 표시한다.

보고한 주체는 `POST /api/v1/agent/outcome-corrections` 또는 `wiki_outcome_corrections`로 자기 업무를 조회한다. 다음 페이지는 응답의 `nextCursor`를 `cursor`로 보낸다. 업무를 확인한 후 `POST /api/v1/agent/outcome-corrections/acknowledge` 또는 `wiki_acknowledge_correction`에 재확인 항목의 `id`를 보낸다. 결과 보고 전용 자격증명에는 문서 본문 없이 `canOpen: false`를 반환한다. 읽음 처리와 업무 재확인 완료는 독립적이며 알림 보관 기한 뒤에도 업무 상태가 유지된다.
