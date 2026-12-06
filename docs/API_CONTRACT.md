# 서버 API 제안 계약

현재 마운트·차단 경로는 [현재 현황](CURRENT_STATUS.md) 및 `server/runtime/http.ts`를 따른다. 아래 제안 URL은 구현 경로의 전체 목록이 아니며, 과거 기반 단계 기록은 당시 범위다.

후속 실행 경로: `server/runtime/http.ts`는 OIDC 세션·CSRF가 적용된 `/api/v1/me`, `pages`/고정 버전, `sources`, `members`, `changesets`/승인·발행·반려, `ingest`, `query`, `answers/:id/file`, `lint`, `jobs`, `model`, `usage`를 제공한다. 현행 스키마는 `server/runtime/schema.ts`가 기준이며 목록은 `{items}`, 오류는 `{code,requestId}`다. 아래 artifacts/manager/restore/shares 등 목표 계약 전체를 구현한 것은 아니다. [실제 설정/검증/제약](OPERATIONAL_SETUP.md)을 따른다.

현재 실행 중계 API는 docs/MODEL_SETUP.md에 별도 정의한다. 아래는 여전히 프로덕션 서버의 목표 계약이다. MCP 도구 상세는 AGENT_INTERFACE.md를 따른다.

후속 구현으로 `server/http.ts`의 **인증 어댑터 주입형** `GET /api/v1/usage?days=7|30` 핸들러를 추가했다. 실제 호스트 세션 검증과 같은 origin 마운트가 필요하며 기본 정적 데모에 이 엔드포인트가 활성화된 것은 아니다. 일반 구성원은 본인, 검토자는 workspace 전체 집계를 읽는다. 오류/권한/측정 범위는 [SERVER_FOUNDATION.md](SERVER_FOUNDATION.md)를 따른다. 아래 업무 API는 계속 목표 계약이다.

이 파일은 다음 구현의 계약 제안이며 현재 정적 데모에 아래 엔드포인트가 존재하는 것은 아니다. Repository와 도메인 개체를 서버 DTO에 매핑하고, 서버가 모든 권한·버전·발행을 강제한다.

| 경로 | 동작과 주요 조건 |
| --- | --- |
| GET /api/v1/me | 실제 인증 주체·그룹·권한·기능 범위 |
| GET /api/v1/pages | 권한 있는 현재 발행본 검색·필터·커서 페이지네이션 |
| GET /api/v1/pages/{id}/versions/{version} | 현재 권한으로 버전과 근거 열람 |
| POST /api/v1/artifacts | 정규화된 산출물·공개 범위·검증 근거 등록, Idempotency-Key |
| POST /api/v1/manager/runs | 규칙 버전·범위·예산·실행 주체로 지속 작업 수락 |
| GET /api/v1/changesets/{id} | 기준 버전·내용 해시·근거·항목 의존성 |
| POST /api/v1/changesets/{id}/approve | 승인 대상 해시·기준 버전 고정 |
| POST /api/v1/changesets/{id}/publish | If-Match 및 현재 권한 재검사, 의존 그룹 원자 발행 |
| POST /api/v1/pages/{id}/restore | 기존 버전을 새 버전으로 복원, 현재 ACL 유지 |
| POST /api/v1/shares | 대상·버전·독자·만료·허용 공유 범위 검증 |
| DELETE /api/v1/shares/{id} | 공유 철회 및 첨부·캐시 차단 |
| GET /api/v1/jobs/{id} | 수락·진행·실패·취소·재처리 상태 |

에러는 요청 추적 ID와 NOT_FOUND, FORBIDDEN, STALE_VERSION, SOURCE_SCOPE_CONFLICT, APPROVAL_STALE, VALIDATION_FAILED, RATE_LIMITED, DEPENDENCY_UNAVAILABLE 등을 구분한다. 원문 비밀을 에러 메시지에 넣지 않는다. 권한 없는 자료의 존재를 드러내지 않는 응답 정책을 통일한다.

MCP의 검색·읽기·등록·변경 제안도 같은 서비스 계층을 호출해야 한다. MCP 호출자의 대화 속 사용자 이름으로 신원을 결정하지 않는다. 실제 도구 버전·스키마를 fixture로 검증하고 현재 미구현 도구를 지원한다고 표기하지 않는다.

## 공간 권한의 확장 계약과 현행 API (2026-10-30)

[권한 모델](ACCESS_CONTROL.md)과 [ADR 005](adr/005-github-style-access-control.md)의 소유권·5역할·공개/자료 제한을 구현할 때 필요한 경계다. 아래 표의 경로명은 최종 확장 설계다. 현재 실제 경로는 이 문서 끝의 `/api/v1/access`와 IMPLEMENTATION_GUIDE를 따른다. 서버는 세션에 선택한 관리 공간을 사용하며 클라이언트의 임의 workspace 헤더로 경계를 넓히지 않는다. 기존 API에 space ID를 받는 것만으로 범위를 늘리지 말고 신원·공간·자원·위임 상한을 공통 서비스에서 검증한다. 기존 클라이언트 호환/버전 정책은 구현 PR에서 명시한다.

| 제안 경로 | 정책/응답의 핵심 |
| --- | --- |
| POST /api/v1/teams | `team.create` 정책의 활성 사내 사용자만 생성, 첫 Owner 고정 |
| GET /api/v1/teams/{teamId}/members | 해당 팀의 관리 권한·멤버 목록 공개 정책 검사 |
| POST /api/v1/teams/{teamId}/invitations | 팀 Owner만 멤버 초대, 수락/만료/취소 전 접근 없음 |
| POST /api/v1/teams/{teamId}/ownership-transfers | 현재 Owner 요청·대상 수락, 마지막 Owner 조건과 원자 이전 |
| GET /api/v1/spaces | 실제 권한 있는 공간만 열거. 문서 한정 공유를 공간 전체 접근으로 표시하지 않음 |
| POST /api/v1/spaces | 개인은 본인, 팀은 Owner 또는 명시적 공간 생성 권한. 기본 Private |
| GET /api/v1/spaces/{spaceId}/capabilities | 현재 자원/작업별 실효 capability·공개 범위·정책 버전. 다른 사람/공간 정보 제외 |
| GET /api/v1/spaces/{spaceId}/access | Admin의 해당 범위 grant·경로·만료, 자료 내용은 별도 권한 |
| POST /api/v1/spaces/{spaceId}/access/preview | Admin의 역할/공개/공유 변경 전후 새 독자·제약·영향. 서버에서 계산 |
| PUT/DELETE /api/v1/spaces/{spaceId}/grants/{grantId} | Admin, 소유 Owner 예외 조건, 수신자/자원/작업 한도·만료·이유와 If-Match 정책 버전 |
| PATCH /api/v1/spaces/{spaceId}/visibility | Admin 및 회사 공개 결정, 원본/파생 제한·예상 독자 검사. Company는 기본 비활성 |
| POST /api/v1/access-requests | 인증 주체의 내용 없는 요청. 무권한 객체 존재·제목·담당자 비노출 |

미발행 개인 스냅샷/변경 집합은 개인 공간 권한을 목적지에 넘기지 않는 별도 제출 계약을 사용한다. 기존 changesets 승인/발행에도 목적지 공간, 지정 검토자·독립 승인, 고정 개인 revision·기준/정책/ACL 해시와 현재 자격을 적용한다. API/MCP 위임 토큰에는 승인·발행·멤버/정책 관리 경로를 노출하지 않는다.

접근 변경은 `If-Match`로 정책 버전을 검사하고 결과의 새 정책 버전과 추적 ID를 반환한다. 버전 충돌은 `STALE_VERSION`, 승인 스냅샷 변경은 `APPROVAL_STALE`, 근거보다 넓은 공개는 `SOURCE_SCOPE_CONFLICT`로 구분한다. 존재 비노출·입력/출력 상한·멱등 생성·페이지네이션·자격증명 원문 비노출을 유지한다. AC-01~24는 후속 실행 수용 사례이며 현재 API 시험의 통과 결과가 아니다.


## 웹 편입 · 조직 접근 관리 구현 (2026-10-30)

[실제 실행 계약·설정·검증과 남은 범위](IMPLEMENTATION_GUIDE.md), [웹 자료 편입 설계](DATA_INGESTION.md), [대화 기록](CONVERSATION_IMPORT.md)를 참조한다. 웹/REST/MCP의 개인 원본 접수·서버 영속 정리·선택 원본 공개 승인·독립 지식 검토/발행을 연결했다. Organization/Team/공간별 역할·초대·Owner·현재 권한 철회를 구현하며 기존 공간은 명시적 이관 전까지 기존 OIDC 역할을 유지한다. 원본 제한은 관리자에게도 적용한다. 새 기능의 구현은 전체 251개 요구사항이나 실제 LLM 의미 품질/운영 인수 통과를 뜻하지 않는다.

현재 접근 관리 REST: `/api/v1/access`는 현재 공간의 서버 capability·실효 경로를, `/spaces`, `/organizations`, `/invitations`는 본인에게 보이는 목록을 반환한다. POST `/bootstrap`은 명시적 운영자 바인딩 이관, `/spaces`·`/organizations`는 생성, `/switch`는 허용된 공간 선택과 CSRF 교체다. 초대 생성/수락/취소, 조직 멤버 강등/제명, Team 생성·멤버 추가/회수, `/grants` 역할/만료·회수, `/reviewers` 지정, `/visibility`는 서버의 관리 capability를 요구한다. 요청 DTO/엄격한 검증은 `server/access-http.ts`가 기준이다. 실제 제품 grant를 `OIDC_GROUP_ROLES` 값으로 클라이언트에서 덮어쓰지 않는다.

`POST /api/v1/changesets/:id/triage`는 Triage 이상의 공간 역할과 변경안 전체 근거의 현재 읽기를 함께 확인하고 `untriaged/needs-review/duplicate/blocked` 분류만 바꾼다. 승인·본문·발행 상태를 바꾸지 않는다.


## 개인 알림함 (C2 / UXC-01, 2026-11-17)

기존 인증·공간·CSRF 경로 아래 다음 API를 추가했다. 기존 `/collaboration/notifications`·preferences·구독·검토 기한·전달 API는 유지한다. UI 조회는 이벤트 생성이나 메일 발송을 수행하지 않는다.

| `/api/v1` 뒤 경로 | 계약 |
| --- | --- |
| GET `/collaboration/inbox` | `state=all|unread|archived`, 선택적 `type`, `limit` 1~25(기본25, bell5), `cursor`. `{items,nextCursor,unreadCount,readBoundary}`. all은 보관 제외 |
| POST `/collaboration/inbox/:id/state` | `{read?,archived?,expectedRevision,mutationId}`. 읽음과 보관을 독립 수정, 현재 인가된 InboxItem 반환 |
| POST `/collaboration/inbox/read-all` | `{boundary,mutationId}` → `{updated}`. 해당 주체/공간의 서명된 관찰 경계까지, 현재 보이는 미보관·미읽음 항목만 변경 |
| GET `/changesets/:id` | 기존 지식 서비스의 정확한 검토 대상 조회. 현재 작성자 또는 기존 qualified reviewer, 전체 페이지/입력/원본 계보 ACL 검사. rejected 결과는 readOnly이며 승인 권한을 부여하지 않음 |
| GET `/governance/access-requests/:id` | 현재 요청자 본인의 `{id,status,revision,createdAt,decidedAt,readOnly:true}`만 반환. 문서 열람 권한과 별개이며 문서 제목·본문·원본·정책·요청/결정 사유·다른 요청자는 반환하지 않음 |

InboxItem은 `{id,sequence,revision,type,createdAt,readAt,archivedAt,target,title,actionState}`다. 정수 `revision`을 호환 추가했다. 실제 상태가 바뀔 때 증가하며 같은 mutationId/본문 재시도는 중복 변경하지 않는다. 다른 본문 재사용은 MUTATION_CONFLICT, 오래된 revision은 STALE_VERSION이다. 기존 읽음 API로 변경된 상태도 같은 revision에 반영된다. read-all은 이후 전달된 outbox와 이후 명시적 미읽음 변경을 덮지 않는다. 재시도 영수증도 현재 주체·공간·본문·가시성을 다시 확인한다.

타입은 mention/document-updated/review-requested/review-decided/review-due/job-succeeded/job-failed/access-decided다. 실제 언급 수신자만 mention이고 다른 댓글 수신자는 document-updated 및 정확한 comment target이다. 기한 검토는 문서 target과 실제 due-work 상태(needs-review/needs-assignment/acknowledged)를 사용한다. 지식 변경 검토는 정확한 batch ID를 사용한다. 기존 철회는 `rejected` 상태와 canonical `batch.withdraw` 감사 기록으로 구분하며 정확한 조회에서 unavailable 처리한다. 접근 요청 본인 결과는 일반 제목을 사용하고 기존 관리자 타인 요청 조회/결정 권한은 변경하지 않는다.

목록 제목·개수·커서는 현재 대상/상위 위치/원본/입력 계보와 세션 인가를 사용한다. 커서는 주체·공간·필터·현재 정책 및 인가된 데이터 해시에 바인딩된다. 보호 대상 변경 시 오래된 커서를 재사용하지 않는다. 현재 조회 후보가 10,000건을 넘으면 부분 개수나 0건으로 위장하지 않고 INBOX_QUERY_LIMIT(413)을 반환한다. INVALID_BOUNDARY는400, STALE_CURSOR·STALE_VERSION·MUTATION_CONFLICT는409다. 권한·삭제에 의한 unavailable은 보호 내용을 포함하지 않는다.

서명 키 설정/재시작 동작과 메타데이터 보존은 [운영 설정](OPERATIONAL_SETUP.md#개인-알림함-설정-c2)을 따른다. 읽음은 검토 완료가 아니며 보관은 업무 취소가 아니다.


C2 리뷰 보완(2026-11-17): immutable approved 결정 이벤트는 동일 batch/hash의 canonical published 전이 뒤에도 검토 결정 알림으로 남는다. 이것은 현재 승인 권한을 부여하지 않으며 현재 철회·작성자/reviewer·전체 계보 ACL 검사를 계속 적용한다. 결정 이벤트 커서의 내부 인가 fingerprint에 현재 전체 페이지/원본 내용과 reader 집합을 포함하고, 공개 exact-detail/InboxItem DTO에는 해당 fingerprint 또는 계보 envelope를 넣지 않는다.

## 개인 문서 목록 (C3 / UXC-02, 2026-11-17)

기존 인증·선택 공간·CSRF와 WorkflowService의 문서/원본/계보/상위 위치 검사를 사용한다. 즐겨찾기 저장은 열람 권한이나 원본 복제가 아니다. 기존 favorite/subscribe 변경 URL과 `{pageId,enabled}` 응답은 유지한다.

| `/api/v1` 뒤 경로 | 계약 |
| --- | --- |
| GET `/workflows/favorites`, `/workflows/recent`, `/workflows/subscriptions` | `limit` 1~25(기본25), 선택적 `cursor`. `{items,nextCursor,revision}`. 각 항목은 `{id,title,version,at}`이고 구독의 at은 null이다. 기존 items에 페이지 정보와 개인 정렬 revision을 추가한다 |
| GET `/workflows/pages/:id/personal-state` | 현재 열람 가능한 문서의 `{favorite,subscribed}`. 방문을 기록하지 않는다 |
| POST `/workflows/favorites/reorder` | `{pageIds,expectedRevision,mutationId}` → `{revision}`. 중복 없는 현재 즐겨찾기 1~50개를 지정 순서로 해당 항목들의 기존 슬롯에 배치한다. 다른 현재 열람 가능한 항목의 상대 순서를 보존하며 숨긴 항목을 반환하지 않는다 |
| POST `/workflows/favorites/move` | `{pageId,direction:'up'|'down',expectedRevision,mutationId}` → `{revision,cursor}`. 서버가 현재 인가된 전체 즐겨찾기에서 바로 이웃과 교환하고 이동한 문서를 포함하는 현재25행 페이지의 새 서명 cursor를 반환한다(first page는 null). 클라이언트에 전체 목록/숨긴 이웃 ID를 보내지 않는다 |

즐겨찾기 변경과 재정렬은 같은 사용자·공간의 잠금/revision을 사용한다. 오래된 기준은 STALE_VERSION(409), 같은 mutationId의 다른 본문은 MUTATION_CONFLICT(409)다. 재시도에도 현재 문서/원본/상위/계보 인가와 입력을 재검사하며 저장된 문서 ID·제목을 재생하지 않는다. 재정렬 영수증은 해시·revision만 가진다.

커서는 사용자·공간·목록 종류·limit·현재 인가된 결과와 전체 의존 내용/reader 해시에 바인딩한다. 바뀐 기준 또는 변조된 커서는 STALE_CURSOR(409)다. 문서 ID·제목을 토큰에 넣지 않는다. 현재 구현의 서명 키는 프로세스 범위이며 재시작이나 다른 인스턴스에서는 처음부터 현재 인가된 목록을 다시 조회해야 한다. 개인 목록 후보가 10,000개를 넘으면 PERSONAL_LIBRARY_CAPACITY(409)를 반환하며 0건이나 잘린 성공으로 표시하지 않는다. 대규모 부하/다중 인스턴스 운용 인수는 미검증이다.

최근 방문은 기존 `/workflows/pages/:id`의 성공한 현재 인가 조회에서만 upsert하며 같은 문서는 한 항목이다. 개인 목록·상태 조회·키워드 링크 검색은 이 방문 기록 경로를 호출하지 않는다. 화면은 활성 상태에서 30초/재초점 때 재검사하고 숨긴 탭의 주기 갱신을 멈춘다. 이동 뒤 오래된 커서를 버리고 서버가 반환한 현재25행 context cursor로 다시 읽어 대상 문서와 키보드 초점을 유지한다. 이전 계정·공간·API 인스턴스의 늦은 응답은 현재 화면에 반영하지 않으며 제목/목록을 URL이나 브라우저 저장소에 복사하지 않는다.

migration141은 기존 workflow_activity에 nullable position을 추가한다. 기존 5개 값 INSERT와 기존 구독 저장소를 유지한다. 새 state/mutation 테이블은 내용이나 자원 ID를 갖지 않는 제어 메타데이터로 분류하고 보존/삭제 inventory의 정확한 스키마 검사에 등록했다. 상세 실행 증거와 한계는 [화면 검증](ui-validation/2026-11-17-personal-library/README.md)을 따른다.

C3 최종 리뷰 보완: favorite 항목의 호환 추가 `canMoveUp`/`canMoveDown`은 현재 열람 가능한 전체 즐겨찾기의 경계만 표시한다. 페이지25행 제한은 순서 범위를 나누지 않는다. move는 기존 reorder와 같은 canonical private primitive/사용자·공간 잠금/CAS/해시 영수증을 사용하며 별도 트랜잭션 안에 public 변경 메서드를 중첩 호출하지 않는다. 같은 mutationId를 다른 move/reorder 본문에 재사용하면 MUTATION_CONFLICT다. 현재 인가·목록 존재·전체 의존 envelope를 먼저 확인한 후 replay를 처리하고 실제 전역 끝의 새 이동은 FAVORITE_BOUNDARY(409)다. replay에서도 현재 인가된 snapshot으로 새 context cursor를 발급하며 과거 cursor/보호 DTO를 영수증에 보관하지 않는다. 현재 권한/목록이 바뀌거나 문서가 사라지면 generic stale/not-found 오류다. 기존 reorder의 입력1~50ID와 응답 `{revision}`은 그대로다. migration141은 바꾸지 않았다.

일반 목록 새로고침으로 초점 행이 사라지면 공용 현재 DOM helper가 현재 허용된 이웃의 같은 제어 또는 안정된 refresh/error 제어로 복구한다. 외부 keyboard/pointer 선택은 존중하며 과거 행·제목을 캐시하지 않는다. C2 useInboxFocus 공개 동작/선택자/안내는 compat wrapper로 유지한다.


## 전역 키워드 검색과 고정 버전 열기 (2026-11-17, C5)

기존 `POST /api/v1/questions/search`와 `ScopedSearch`를 사용한다. `src/domain/search-filters.ts`의 단일 검증 스키마를 서버·새 UI·기존 QuestionsWorkbench가 공유한다. 기존 필드·`historical=false`·25건·API 최대100건을 유지하고 선택적 `sort:recent|title`을 추가한다(기본 recent). title은 허용된 전체 후보를 정확 제목 → 제목 접두어 → 제목 포함 → 본문/요약 일치로 정렬한 뒤 같은 키로 페이지를 자른다. 빠른 열기10건·상세 검색25건이며 별도 검색 엔진이나 모델 작업을 만들지 않는다. cursor는 주체·credential·공간·필터(sort/limit 포함)·현재 권한/내용 revision에 결합된다. stale cursor는 결과를 비우고 처음부터 다시 검색한다.

기존 `historical`은 과거 포함 **조회 모드**이고 `currentRecommendation=false`는 그 모드의 보수적 값이다. additive `isCurrentVersion`은 해당 결과의 실제 최신 버전 여부다. UI는 세 값을 혼동하지 않으며 구형 DTO의 최신 여부는 unknown으로 표시한다. 과거 속성/제목은 당시 snapshot 또는 unknown이며 현재 메타데이터로 채우지 않는다. UI의 날짜·시각 선택은 기기의 현지 시각이며 전송 시 기존 UTC ISO 계약으로 변환한다. 빈 값은 조건을 제외하고 잘못된 날짜·역전 기간은 오류를 표시한다.

`GET /api/v1/versions/pages/{id}/{number}`는 기존 비방문 조회/DTO를 유지하고 `isCurrentVersion`을 추가한다. 실제 고정 문서 route 전체 열기만 `?visit=1`을 사용한다. visit 값은 정확히 하나의 `1`만 허용하며 잘못된 값/중복은 validation 오류다. VersionService의 동일 트랜잭션에서 현재 page/version/metadata 권한 확인 후 기존 문서 열기와 공유하는 `recordDocumentVisit`으로 인증 주체의 최근 방문을 upsert한다. 목록·미리보기·비교·인용·포커스 refresh는 비방문이다. URL에는 공간/문서/버전만 넣고 검색어·제목·본문은 URL/localStorage에 저장하지 않는다. `anchor` 경로는 C9의 현재/고정 발행 Reader에서 처리한다.

## C6 수동 신규 문서의 현재 구현 계약

`server/workflows/{service,manual-disclosure,new-document,http}.ts`가 아래 경로를 런타임 OIDC/CSRF 라우터 안에서 처리한다. 정적 데모의 저장이나 운영 인수 결과를 뜻하지 않는다.

| 경로 (`/api/v1` 이후) | 현재 계약 |
| --- | --- |
| POST `/workflows/drafts` | 기존 개인 CAS 저장. `pageId` 없는 문서, `parentId`, `templateId`/`templateRevision`을 수용하며 서버가 전체 템플릿·과거 계보를 합친다. |
| POST `/workflows/drafts/:id/disclosure` | `{expectedRevision,title,parentId,readers,reviewerId?,reason,mutationId}`. 소유자의 정확한 저장본·독자·위치·정책을 고정한다. 팀은 지정 독립 검토자, 실제 owner-only 개인 공간은 본인 확인 대기다. |
| GET `/workflows/draft-disclosures` | optional `queue=all` 또는 `queue=assigned-pending`, `draftId`, `cursor`. 현재 권한의 본인/지정 검토를 기본 25건씩 반환한다. `{items,nextCursor,partial}`이며 정확한 draft 조회도 같은 권한/계속 조회 계약을 따른다. 타인의 일반 초안 읽기 권한은 부여하지 않는다. |
| POST `/workflows/draft-disclosures/:id/decision` | `{hash,decision:'approve'|'reject',reason,mutationId}`. 서버가 검토 모드·현재 자격·계보를 재검사한다. |
| POST `/workflows/drafts/:id/submit-new` | `{expectedRevision,title,parentId,reason,disclosureId,disclosureHash,mutationId}`. 승인한 같은 본문을 immutable 수동 원본과 초기 변경 집합으로 한 트랜잭션에 등록한다. `{status:'knowledge-review-pending',sourceId,batchId,hash}`이며 별도의 기존 approve/publish가 필요하다. |
| POST `/workflows/recovery/permission`, `/validate` | 기존 page 바인딩과 `{kind:'draft',id,draftId,expectedRevision,sourceIds,dependencyVersions}`를 수용한다. 서버의 실제 owner·revision·전체 계보·local.copy 허용에 묶인다. |

기존 `submitDraft`의 `SOURCE_REGISTRATION_REQUIRED`는 유지한다. 모델 호출·가짜 import_run·즉시 발행은 없다. 동일 mutation은 같은 결과만 반환하며 내용·기준·정책 변경 시 재검토한다. C4는 `/?app=1&space=<space>&section=compose&draft=<id>`로 정확한 새 초안을 재개할 수 있다. C7 복제는 기존 `saveDraft`의 `sourceIds`/`dependencyVersions`를 보존하는 개인 저장 계약을 사용하고 공개 절차를 생략할 수 없다.

### 영속 스키마와 삭제 경계

migration `142-new-document-disclosure.sql`은 `workflow_draft_disclosures`에 workspace/owner/draft/revision, snapshot/content hash, dependency envelope, parent/policy hash, audience/reviewer/server policy mode, status/revision, request/decision mutation 기록, source/batch/submission 관계를 저장한다. 요청·제출 유일 키가 중복 생성을 막는다. import 테이블과 FK는 변경하지 않는다.

새 `sources.data.manualProvenance`는 기존 captureEnvelope에서 얻은 page/source ID만 보존하며 원본 직접 읽기·목록도 모든 현재/과거 계보의 canonical readers 교집합을 따른다. 외부 source DTO에 이 메타데이터 주입 권한은 없다. 초기 parent 위치는 hash-bound batch의 trusted `initialDocument`로 저장하고 실제 발행 시에만 정본 문서 위치가 된다.

삭제 권위는 Source JSON의 임의 owner/draft 주장이 아니라 `workflow_draft_disclosures.source_id → owner_id,draft_id` 관계다. private draft 삭제 시 미제출 요청과 본문 이력/복구 grant를 삭제하고, 제출된 관계는 본문·사유·decisions를 지우고 snapshot의 서버 소유 templateIds만 남겨 템플릿 사본을 이후 원본 삭제 그래프에서 찾는다. 원계보 source 삭제와 등록된 manual source 자체 삭제 모두 기존 법정 삭제 walk를 사용한다. 보존 inventory는 비공개 본문을 해시로 투영하고 계보 ID만 유지한다. 기존 hold·retirement·workspace erasure write fence를 우회하지 않는다.

C6 리뷰 수정 1차: 공개 요청의 `reason`은 보호 snapshot의 `requestReason`, 결정 사유는 기존 `decisions`의 `{decision,reason,principalId}`로 저장한다. authorized list는 이를 `requestReason`/`decision`으로 반환한다. 동일 mutation의 다른 사유는 idempotency conflict이며, 별도 댓글 권한이나 공개 감사 평문을 만들지 않는다. 이전 버전이 폐기한 사유는 없음으로 표시한다. 목록은 예상 권한/기준/retirement 거부만 제외하고 정책 의존성·SQL·프로그램 실패는 오류로 반환한다.

명시적 templateId 복사 계보는 owner-scoped template→draft/history token으로 기존 삭제 그래프에 연결한다. 원본 등록 전 복사도 포함하며, 현재 초안에서 templateId를 지워도 서버 이력은 유지한다. 다른 소유자의 동명 템플릿/초안이나 연결 없는 동일 본문에는 삭제 권위를 부여하지 않는다. UI는 고정 공개 독자/검토자와 새 선택을 구분하고 선택이 바뀌면 fresh disclosure 없이 이전 승인으로 제출하지 않는다.

C6 등록된 파생 사본의 삭제는 disclosure의 정본 `source_id`까지 전파하여 source/batch/발행 version을 같은 그래프에 포함한다. 공개 요청 snapshot의 내부 `templateIds`는 서버가 확인한 해당 owner의 현재+과거 초안에서 수집한다. 템플릿 내부 `producerDraftIds`는 검증한 생산 초안 ID를 누적하여 CAS 갱신에서 sourceDraftId를 생략해도 삭제 관계를 유지한다. 두 필드는 외부 입력 schema에서 허용하지 않고 save/list DTO에 노출하지 않는다. 이전 sourceIds/dependencyVersions 상한도 갱신에 보존하며 제거하려는 요청은 기존 scope 검사를 통과해야 한다. 새 테이블·삭제 API·동일 텍스트 추론은 추가하지 않는다.

최종 리뷰 F1: 목록은 `(created_at DESC,id DESC)` keyset으로 한 요청에서 raw100까지 검사한다. `partial:true`는 탐색 미완료이며 숨은 수/ID나 전체0을 뜻하지 않는다. `nextCursor`로 이어 조회하고 `null`일 때만 완료다. cursor는 서버 프로세스 AES-GCM 키로 암호화하며 principal/credential/session/workspace/filter/고정25 한도, 현재 effective capability·검토자 설정, SQL 데이터/권한 hash 및 시간 만료를 바인딩한다. 변경·위조·15분 경과·프로세스 재시작은 `STALE_CURSOR`409로 처음부터 재조회한다. cursor·owner lookup 상태는 브라우저 메모리에만 두며 본문/제목/검색어를 URL/storage에 넣지 않는다. SQL hash는 비공개 corpus를 애플리케이션으로 반환하지 않지만 공간 데이터 크기에 비례한 DB 비용과 보수적인 무관 변경 invalidation이 있다. 운영 규모 성능 인수는 별도다.

최종 리뷰 F2: template insert/CAS도 동일 트랜잭션·mutation gate의 기존 product-write fence를 먼저 적용한다. 완료 workspace receipt와 물리 purge 대기 blocked receipt는 새 제목/본문을 저장하지 않는다. provenance/current ACL 검사는 별도로 유지한다.

## C7 문서 구조 (2026-11-18)

현재 인증 주체/공간의 `GET /api/v1/convenience/tree`는 `parentId?`, `cursor?`, `limit?`(기본/최대25)를 받는다. 현재 허용 노드의 `{id,title,version,revision,hasChildren}`와 opaque `revision`, `nextCursor`, `partial`을 반환한다. raw 후보 scan은100건이고 숨긴 위치는 암호화 cursor 안에만 남는다. 실제 빈 목록과 partial scan을 구분한다. `GET /api/v1/convenience/pages/:id/path`는 현재 허용된 경로만 반환하며 기존 정본 ancestor ACL을 우회하지 않는다.

`POST /api/v1/convenience/pages/move`는 `{pageId,parentId,beforeId?,expectedRevision,expectedStructureRevision?,mutationId,reason}`다. `mutationId`는 UUID이며 actor/space별로 바인딩한다. `beforeId`가 있으면 destination tree의 opaque `revision`을 `expectedStructureRevision`으로 반드시 보낸다. append도 token을 보낼 수 있다. 현재 권한 검사 후 동일 요청 receipt를 먼저 재생하므로 성공 응답 유실 재시도는 stale CAS로 바뀌지 않는다. 다른 payload의 key 재사용, 순환, self/trash parent, 옮겨진 이웃, stale revision, 유효 독자 확대는 전체 transaction rollback이다. 기존 `/workflows/pages/:id/state`의 clamp 계약은 유지한다.

`POST /api/v1/convenience/pages/duplicate`는 `{pageId,version,parentId,mutationId}`로 원본 고정 버전/source/dependency를 유지한 새 page-less 개인 초안을 정본 private save 흐름으로 만든다. 공개·발행·독립 증거 생성이 아니다. 현재 원본/계보/상위 권한과 삭제 fence는 재시도에서도 확인한다. child 작성은 같은 private save에 parentId를 고정한 뒤 C6 compose/draft URL을 연다. 기존 문서·댓글·공유 URL은 바뀌지 않는다.

쿠키/세션 MCP의 `knowledge_tree`, `knowledge_path`, `knowledge_move`, `knowledge_duplicate`는 같은 서비스를 사용한다. 기존 `agent-credentials` read/write key(`akh_sk_`) 및 별도 agent MCP `wiki_*`의 도구 allowlist에는 추가하지 않았다. 기존 일반 action credential의 delegated ceiling도 그대로다.

C7 기계 변경은 인증된 사람 세션이 **명시적으로** `POST /api/v1/convenience/credentials`에 `{operation:"move"|"duplicate",input:<해당 변경의 전체 정규화 입력>,expiresAt:<지금부터 최대15분 ISO>}`를 보내 발급한다(CSRF 필수). 발급 결과는 `{id,secret,spaceId,operation,expiresAt}`이고 `secret`은 기존 `akh_` 형식이다. 기존 credential 저장소에 전용 operation marker, 정확 입력 hash, 부모 session 및 snapshot을 보관하며 전역 권한이나 기존 키를 확장하지 않는다. 입력에는 page/parent/version 또는 CAS·배치 token, mutationId·reason까지 포함되므로 다른 작업/자료/입력으로 재사용할 수 없다. 사람의 현재 원본/상위 읽기 및 해당 canonical capability가 발급 시에도 필요하다.

이 키는 해당 `POST /convenience/pages/move|duplicate` 또는 `/mcp`의 해당 `knowledge_move|knowledge_duplicate` 하나만 허용한다. MCP 목록도 해당 한 도구만 표시한다. 일반 API·tree/path·다른 MCP 호출·새 키 발급에는 사용할 수 없다. 사람이 변경할 정확한 입력과 현재 구조 token을 준비해야 한다. 키 실행은 현재 OIDC 신원·부모 세션을 다시 확인하고, canonical workspace 잠금 안에서 credential row/current expiry·revocation/session·원본/계보/상위/삭제 정책과 사람의 현재 capability를 다시 검사한다. 승격된 내부 context는 C7 dispatch 밖으로 반환하지 않는다. 같은 입력의 재시도는 현재 인가 후 원래 결과를 반환한다. 사람 세션의 기존 `DELETE /api/v1/credentials/:id`로 취소하며 세션 종료/권한 회수/만료 역시 실행을 차단한다. 새 grant 전용 UI나 장기 무인 서비스 계정 권한은 추가하지 않았다.


### C7 exact grant placement and rendered-link parity

The human destination-tree `revision` can be included unchanged as `expectedStructureRevision` in an explicitly issued exact C7 move grant, including non-null `beforeId`. Issuance of the exact server-defined C7-only grant shape does not itself invalidate the structure snapshot. Ordinary/mixed/unknown credential changes and real order/current-authority changes still invalidate it; C6/Home cursor credential binding is unchanged. The executing grant/session/current capability, source, parent and erasure fences remain checked in the canonical transaction. Same-input mutation replay returns its original result only after current authorization; replacing the bound input is denied.

Runtime HTTP and MCP both use the trusted deployment-configured origin for duplicate rendered-link lineage and receipt revalidation. Relative and absolute same-origin stable document links pin dependencies; external origins do not. Caller Host/Origin headers cannot redefine trusted origin. Linked-page or source access revocation blocks copy replay without a second draft or copied body response. These are local actual HTTP/MCP/OIDC/PostgreSQL regression results, not corporate deployment acceptance.


## C8 published references and selected restoration

GET /api/v1/convenience/pages/:id/backlinks adds authorized published backlinks with default/max25 and an opaque ten-minute identity/space/authority/data-bound cursor. Unknown/duplicate query keys fail validation; stale cursor is an explicit error, not empty success. Current target/origin/raw-source/ancestor/erasure authorization is independent of derived-index freshness. Legacy workflow navigation remains compatible.

New published versions contain linkReferences entries {targetPageId,label,sourceBlockId}; sourceBlockId:null means unknown, not a verified C9 anchor. Legacy rebuild uses existing canonical body/relations to replace only version-keyed derived index entries. It must not rewrite historical version JSON, approvals or answer envelopes. The bounded100 operator CLI uses only trusted configured APP_ORIGIN for absolute local links.

POST /api/v1/versions/restore/preview retains the selected fields and adds per-item relationChanges:{before,selected,effective,induced}. Selected content determines required body-link refs; selected relation metadata is preserved and required refs are unioned before current target authorization, dependency capture and preview/plan hashing. Inaccessible targets use existing generic denial. No title is inferred from unresolved text or an external URL.

Authorized GET /api/v1/changesets and /api/v1/changesets/:id add restoreRelationChanges:[{pageId,relationChanges:{induced:string[]}}] for restore proposals. Only authorized induced IDs are projected, not internal snapshots or authorization fingerprints. The same frozen change is shown before proposal and independent approval. Proposal/publication still require exact plan/draft/hash equality and current source/target access. These additive DTOs do not mark whole-product export/authority/redirect acceptance complete.

Restore preview and exact reviewer detail reproject under current canonical authorization after asynchronous identity refresh. The initial preview projection is pure; only the final authorized projection writes its one receipt. Generic transaction runners and approval/publication writes do not replay.

C8 erasure/retention recognizes targetPageId only at versions.data.linkReferences[] and target_page_id only on published_page_links rows. Source placement hints and arbitrary intake metadata confer no deletion authority. Generic existing page references remain unchanged. Historical canonical target IDs survive content redaction for recovery/hold closure; labels are redacted. Retention projects only these IDs, never private link labels or bodies, and follows historical versions even if the current derived index is empty.


## C9 문서 읽기와 부분 위치

- 기존 `GET /api/v1/versions/pages/{id}/{number}`에 더해 `{number}=latest`는 같은 VersionService transaction·현재 문서/원본/상위/계보 인가로 최신 발행본과 기존 `anchors` DTO를 읽는다. 고정 조회는 당시 제목·메타데이터를 유지하고 latest는 인가된 현재 제목을 표시한다. `visit=1`은 최초 실제 열기에만, focus/60초 갱신에는 비방문 조회를 사용한다.
- 기존 `GET /api/v1/workflows/pages/{id}` 응답에 `anchors`를 추가한다. 기존 기본 방문 계약을 유지하며 `?visit=0`은 현재 인가 재검증만 하고 최근 방문을 갱신하지 않는다. `visit`은 하나의 `0`/`1`만 받는다.
- URL은 C1 codec의 `space`, `document`, 선택 `version`, 선택 `anchor`를 사용한다. 문서 위치에 hash를 쓰지 않으며 기존 댓글·공유 hash와 혼합을 거부한다. 로그인 복귀에서도 동일 URL을 보존한다.
- 새 발행 metadata는 기존 `segmentAnchors`의 identity/중복 거부 규칙으로 Markdown top-level 토큰 경계를 저장한다. 최대 1000블록, 끝 범위는 불안정으로 표시한다. 원래 coarse metadata와 metadata가 없는 과거 버전의 legacy fallback은 재작성하지 않는다. 같은 블록은 ID를 유지하고 변경·삭제·모호한 위치는 이동하지 않는다.
- 새 내부 관계 추출은 표시 renderer와 동일하게 원시 HTML을 제외한다. 일반 Markdown·query/absolute/network 링크의 신뢰 Origin 규칙과 현재 권한 상한은 유지한다. 이미 발행된 `linkReferences`, `Page.links`, provenance, 승인과 버전은 이 변경으로 재작성하지 않는다.

C9 Round1: 새 token capture는 standalone CR과 LF의 줄 경계를 renderer와 일치시키며 CRLF 원래 해시 bytes와 legacy coarse fallback을 보존한다. 기존 저장 본문/metadata는 재작성하지 않는다. Clipboard 안내는 현재 문서와 가장 최근 복사 요청의 응답만 반영한다.


## C10 문서 속성과 일괄 작업 (2026-11-18)

단일 속성 제안, 기존 token 태그 변경 및 작업자 태그 변경은 서버에 설정된 배포 origin으로 기존 본문의 내부 링크를 해석한다. 본문에서 유도한 대상, 현재 대상 버전과 상위 문서를 검토 계획 및 입력 의존성에 고정한다. 독립 승인·발행 때 원본과 대상의 권한을 재확인한다. 기존 버전에 linkReferences가 없더라도 발행본의 Markdown, 링크 표시 이름과 백링크가 유지된다.

고급 문자열 속성 JSON과 일반 속성 입력은 같은 값을 사용한다. JSON이 유효해지면 사용자 정의 필수 키의 경고와 일반 입력이 함께 갱신된다. 잘못된 JSON은 수정할 때까지 제출과 일반 사용자 정의 속성 변경을 막는다. 정식 환경은 적용 환경 입력에서 관리한다.

미리보기만 발급했거나 실제 큐 접수가 실패한 요청의 영수증 조회는 404다. 큐 접수 이후 요청의 job_id 기록 전에 프로세스가 중단되면 같은 공간·사용자·원래 세션·mutation·request ID·입력 해시에 일치하는 작업의 저장된 상태를 반환한다. 공식 기준의 필수 검토 정책 거부는 해당 항목의 failed/OFFICIAL_REVIEW_REQUIRED로 기록한다. 별도 문서는 계속 처리한다. 세션·실행 승인·임대·무결성 오류와 알 수 없는 인프라 오류는 작업 수준에 남는다. 공간 관리자 작업 목록에서도 다른 사람의 일괄 작업은 제외한다.

문서 환경 검색의 입력은 문자열이다. 현재 검색은 현재 발행 문서의 workflow 환경을, 이력 검색은 해당 버전 스냅샷의 환경을 읽는다. 두 경로 모두 정식 environment 필드가 없을 때만 이전 properties.environment를 사용한다. 정식 필드가 null·빈 문자열·구조화 값인 문서는 예전 중첩 문자열로 검색되지 않는다. 과거 버전 조회에도 현재 원본·상위 문서 접근 권한을 적용한다.

각 미리보기는 고유 mutationId를 사용한다. 접수 응답을 받지 못한 경우 원래 previewToken·mutationId로 재생한다. 종료된 영수증에 남은 pending과 재시도 가능한 실패를 새 미리보기로 다시 확인한다. 적용 또는 검토 요청이 끝난 문서는 자동으로 재선택하지 않는다.

환경 정책은 정식 environment 필드가 있으면 해당 값을 사용하고, 이전 형식의 데이터에서는 properties.environment를 읽는다. 공백뿐인 문자열, 빈 객체, 모든 값이 공백인 객체와 null은 필수 환경 미입력으로 처리한다. 속성 제안을 발행하면 환경은 정식 필드 한 곳에 저장된다. 이전 클라이언트로 화면만 전환할 때는 현행 서버와 스키마 145를 유지한다. main 29a892b 클라이언트는 needs-review를 ‘실패’로 표시하지만 실제 검토 제안은 생성된다. 구버전의 고정된 상태 매핑은 서버 응답만으로 ‘검토 필요’를 표시할 수 없다. 새 자산을 미리 준비한 뒤 현행 서버·UI를 함께 활성화하거나 원자적으로 전환한다. 29a892b 서버에는 새 속성 읽기 경로가 없고 태그 독립 검토 계약도 도입되기 전이다. 새 UI만 먼저 활성화하는 전체 앱 배포는 확인되지 않았다. 구 UI로 돌아간 동안 태그 변경 결과는 현행 UI나 정식 영수증·검토 목록에서 확인한다. 영속 bulk grant가 있는 스키마 145에 스키마 144의 허용 작업 제약을 복원하면 PostgreSQL이 거부한다.

`GET /api/v1/workflows/pages/:id/properties`는 현재 canonical metadata, 문서 유형별 required-key 정책, 업무 담당자/대체자 attribution을 반환한다. `POST`는 `{category,summary,tags,properties,environment,reviewDue,expectedVersion,expectedRevision,reason,mutationId}`를 받아 독립 검토할 변경안 `{id,hash,status:'needs-review'}`를 생성한다. environment는 기존 문자열/문자열 맵을 보존한다. owner 변경은 기존 governance owner API/권한을 사용하며 접근 권한을 부여하지 않는다. 새 저장소에 metadata를 복제하지 않는다.

기존 `POST /api/v1/workflows/bulk/preview`의 최대 50개·10분 계약을 유지한다. 작업자가 연결된 사람 세션에는 기존 HMAC `token`과 추가 opaque `previewToken`을 함께 반환한다. 현재 허가된 항목에만 정규화한 `before`/`patch`를 제공한다. `POST /workflows/bulk/apply`의 `{previewToken,mutationId}` (또는 `{token:previewToken,mutationId}`)는 durable job를 접수하고 HTTP 202 `{id,status}`를 반환한다. `GET /workflows/bulk/:id`는 원래 사람 세션과 현재 항목 권한으로 재검사한 receipt다. 신규 접수의 status는 queued이고 멱등 재생은 기존 작업 상태를 반환한다. 항목 상태는 pending/applied/needs-review/denied/stale/failed이고 queued는 완료를 뜻하지 않는다. 숨겨진 항목은 ID/제목/총수/숨겨진 수 없이 제외한다. generic jobs API는 동일 원래 세션의 queue 상태만 제공하며 bulk result/checkpoint는 null이다.

기존 `{token}` 호출은 동기 move/archive 응답·멱등성을 유지한다. **태그만 승인된 계약 변경**으로 즉시 applied가 아니라 동일한 reviewed proposal의 needs-review와 batch/hash를 반환한다. 응답 유실·동시 재시도는 같은 proposal을 재생한다. 구형 태그 호출자는 승인/발행 완료로 해석하면 안 된다. 단일 `/workflows/pages/:id/state`의 tags 입력도 HTTP 409 METADATA_REVIEW_REQUIRED와 properties 경로 안내를 반환한다. 구조 이동, 보관, 보호, reviewDue 등 운영 설정과 기존 properties map 입력 계약은 유지한다. 발행 metadata의 속성 폼 경로는 검토되는 새 버전으로 반영한다.

승인은 정확한 actor·원래 session·operation hash·mutation·job에 한정하며 machine key/일반 delegated job로 발급할 수 없다. 실행 grant는 기존 runtime timeout(기본 120초, 설정 상한 1시간)과 부모 세션 만료 중 빠른 시각에 끝난다. 10분 preview 만료 후 새 접수는 금지하고, 실제 영속 job가 존재하는 동일 입력 재생만 허용한다. 원래 session이 끝나거나 grant가 만료되면 자동으로 권한을 연장하지 않는다. 중단 사유와 미처리 항목을 표시하고 현재 권한으로 다시 미리보기/명시 접수해야 한다. 일부 원본/대상 ACL 철회는 그 항목 실행을 denied로 만들고 조회에서 숨기며 나머지 허가된 항목을 막지 않는다. 기존 HMAC preview 자체는 서버 프로세스 재시작 시 무효화될 수 있으며 새 durable receipt/작업 재시작 보장과 구별한다.

## 개인 저장 보기 (UXC-10)

로그인한 사람이 현재 공간에서 `knowledge.read`를 보유하면 `/api/v1/convenience/views`로 본인의 저장 보기를 관리할 수 있다. 사용자·공간은 요청 본문의 입력을 받지 않고 인증된 컨텍스트에서 결정한다. 변경은 같은 origin과 CSRF 토큰을 검사한다.

| 메서드 | 경로 | 입력과 결과 |
| --- | --- | --- |
| GET | `/convenience/views` | 개인 정렬 순서의 `{items}` |
| GET | `/convenience/views/:id` | 현재 소유자·공간의 정의. 다른 개인·공간의 ID는 404 |
| POST | `/convenience/views` | `{name, filters, sort, expectedRevision: 0, mutationId}` → 201 |
| PATCH | `/convenience/views/:id` | 같은 정의와 양수 기준 revision으로 수정. 순서 변경은 `{direction, neighborId, neighborRevision, expectedRevision, mutationId}` |
| DELETE | `/convenience/views/:id` | `{expectedRevision, mutationId}` |

변경 결과는 `{id, revision}`이다. 동일 요청의 UUID 재시도는 처음 발급한 영수증을 반환한다. 서로 다른 요청에 같은 UUID를 쓰거나 기준 revision이 바뀌면 409다. 양옆 항목의 순서를 바꾸면 둘의 revision을 함께 올린다. 정의에는 이름(1~100 유니코드 코드 포인트), 정규화된 검색 조건과 결과 정렬(`recent` 또는 `title`)을 보관한다. 개인·공간당 최대 100개이며 페이지 커서와 알 수 없는 검색 필드는 거부한다.

저장 링크는 앱·공간·섹션 라우팅에 UUID만 추가한다. 열 때마다 세션과 `knowledge.read`로 정의를 조회한 후 `POST /questions/search`가 당시의 원본·상위 문서·이력 접근을 재검사한다. 보기 정의에 포함된 개인 입력은 보호된 서버 데이터다. API 응답은 `private, no-store`이며 URL과 브라우저 저장소에는 이름·검색어·결과를 기록하지 않는다.

일반 검색에서 보기 작성, 빠른 검색에서 상세 검색으로 전달, 저장 보기 예시·목록·상세의 요청은 최초 `/me`의 주체·공간·세션 CSRF 값을 메모리에 묶어 `X-Expected-Principal`, `X-Space-Id`, `X-CSRF-Token`으로 전달한다. 서버가 현재 쿠키와 세 값을 대조하면 `X-Personal-Scope-Verified`를 응답한다. 브라우저는 정의·검색·변경 응답을 받은 뒤 같은 바인딩으로 `/me`를 다시 확인한다. 세 식별값이 같고 현재 capability 목록에 `knowledge.read`가 있어야 개인 데이터를 화면에 반영한다. 역할을 잃은 활성 사용자의 200 응답은 보호 입력과 결과의 폐기를 유발한다. 쓰기용 capability만 사라지고 읽기 권한을 유지한 사용자는 현재 개인 보기를 조회할 수 있다. 불일치하면 보호 화면과 메모리 입력을 비우고 앱 신원을 재조회한다. 포커스·가시성 복귀와 명시적 갱신 중에는 개인 내용을 숨긴다. 같은 정의·revision이면 미저장 조건·이름과 입력 선택을 복원한다. 다른 revision이면 사용자가 새 정의로 전환할 때까지 충돌을 표시한다. 권한 거부는 이전 결과와 미완료 응답을 무효화한다. 일시적인 503·연결 실패에서는 편집 내용을 가린 채 이름·조건·선택 위치·응답 유실 재시도 UUID를 메모리에 유지한다. 같은 신원·공간·revision으로 재확인하면 복원하며, 영구 거부나 신원 변경이면 폐기한다. 보기 이름·검색 조건을 조합하는 동안 검색과 저장을 잠근다. 재확인 직전 입력 노드의 실제 문자열을 읽어 미저장 변경에 반영한다. 같은 revision이면 입력을 복원하고, 바뀐 revision이면 이전 입력을 유지해 사용자가 새 정의 적용을 선택하게 한다. 빠른 검색에서 전달한 조건이 있는 화면에서도 확정 거부 시 전달값을 폐기하고 거부 안내를 유지한다. 생성과 수정 요청 동안 이름과 모든 검색 조건을 잠근다. 같은 범위의 창 재확인 중에도 잠금이 유지되며 이미 폐기한 권한 범위에서 온 늦은 저장 성공으로 이동하지 않는다. 기존 정의의 이름·조건 변경 또는 새 보기 이름 입력은 메뉴·공간 전환·뒤로가기·브라우저 이탈 보호를 활성화한다. 일반 검색어만 입력한 상태는 보호 확인을 요구하지 않는다. 저장 성공에 따른 이동과 인증·읽기 권한 상실로 인한 필수 폐기는 개인 보기 확인창을 거치지 않는다. 창 초점·가시성 변화로 빈 조건을 자동 실행하지 않으며 명시적인 재조회나 새 검색·신원 전환에서 다시 확인한다.

147은 각 성공한 변경의 종류(create/edit/move/delete)와 DB 시각을 기존 개인 영수증의 actor·공간·대상 UUID와 같은 트랜잭션에 기록한다. 재생은 새 행을 추가하지 않는다. 개인 영수증은 일반 감사 목록·내보내기에 포함하지 않는다. 기존 146 영수증의 종류·시각은 NULL로 보존한다. 148부터 두 필드가 없는 INSERT/UPDATE가 거부되므로 배포 중 구버전 쓰기 프로세스를 교체해야 한다. 구 영수증의 동일 재생은 읽기만 수행하며 보류 및 공간 삭제·복구 정책에 참여한다. 운영 화면의 삭제 건수·합계와 보존 의존 대상 표시에서 이 두 개인 테이블의 건수·ID·유무 표지를 제외한다. 자료 단위 승인 해시는 현재 공간의 개인 정의와 영수증 지문을 포함한다. 개인 정의의 생성·변경·삭제 또는 영수증 변경 뒤에는 기존 승인이 만료되고 새 미리보기가 필요하다. 변경 전 발급된 자료 단위 미리보기 역시 다시 생성해야 한다. 전체 공간 승인도 기존 전체 스냅샷에 결합되며 일반적인 삭제 미확정 또는 보존 사유는 표시할 수 있다.

Retention과 법정 삭제 인벤토리에는 정의의 PostgreSQL 해시를 전달한다. 자유 입력의 원본 계보를 증명할 수 없어 보관 기간 점검에서 관련 후보에는 `UNKNOWN_REFERENCE` 또는 의존성 차단이 적용된다. 단일 원본 법정 삭제는 확인된 계보를 지운 뒤 남은 자유 입력이 있으면 `UNLINEAGED_CONTENT_REQUIRES_SEPARATE_PREVIEW`로 기록한다. 불완전한 복구 재적용은 롤백된다. 전체 공간 삭제·복구 재적용은 보류·승인·미리보기 경계를 확인하고 정의와 변경 영수증을 제거한다. 활성 법정 보류가 있으면 개인 보기를 덮어쓰거나 삭제할 수 없다. 자격 중지·공간 접근 해제는 정의 접근을 차단한다. 개인 입력의 물리적 백업 만료는 운영 보존 정책을 따른다.

### 승인된 인바운드 웹훅 · INT-004

`POST /api/v1/inbound-webhooks/{connectionId}`는 승인된 연결로 서명한 기존 원본 편입 이벤트를 받는다. `202`는 접수 영수증이다. 공간 관리자는 `GET /api/v1/webhook-receipts`에서 현재 접근할 수 있는 영수증을 확인하고 해당 영수증의 전용 경로에서 재시도할 수 있다. 서명·원문은 응답과 영수증에 보관하지 않는다. [설정 및 계약](INBOUND_WEBHOOKS.md)
