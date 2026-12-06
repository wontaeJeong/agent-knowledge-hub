# Task E 구현·연결 경계

대상: EDT-002, VER-012. **이 패키지만으로 두 요구사항 전체 수용 완료가 아니다.**

## 실제 제공

- `WorkflowService.saveDraft`: 기존 수동 저장과 같은 revision CAS. 선택적 UUID `mutationId`는 요청 해시와 결과를 함께 기록한다. 응답 유실 재시도는 같은 결과를 돌려주며 뒤의 승자를 덮어쓰지 않는다. 초안 이력·원본·의존 페이지 상한을 유지하고 클라이언트의 라벨 제거로 계보를 제거하지 않는다. 기존 발행/선택 revision commitGuard·원본 정정·상위 문서 분리 코드는 대체하지 않는다.
- `DraftRecoveryService.permission(ctx, metadata)` / `validate(ctx,{binding})`: 반드시 정본 `authorizeInTransaction`의 `local.copy`와 전체 페이지/원본 이력, 명시적 원본 플래그를 확인한다. `data.export`는 로컬 작업 복구에 추가 요구하지 않는다. 사용자/공간은 서버 Context에서 확인한다. 역할·권한을 담은 JWT가 아닌 해시 nonce 기반 복구 바인딩만 발급한다. 5분 만료이며 재수화는 현재 신원·ACL·정책·계보와 서버 revision을 재확인한다.
- `RecoveryCache`: 허용된 본문만 개인 평문 캐시로 보관. 항목 128KiB, 총 512KiB, 10건, 최대 5분. 로그인 토큰/CSRF/키/역할은 기록하지 않는다. 캐시의 내용·라벨은 서버 권한이 아니다. 온라인 재검사 실패/만료 시 삭제하고 화면에 반환하지 않는다. 만료된 허용으로 새 로컬 쓰기를 하지 않는다.
- `DraftAutosave`: 한 번에 한 CAS, 입력 후 최대 1초 내 시도, blur/online 시 재시도, 명시적 충돌 해결 후 새 CAS. 저장 대기/진행/확인/오프라인/충돌/실패를 구분한다. 닫기 전 전송은 최선의 시도일 뿐 보장하지 않는다. 연결 해제 후 daemon/OS 서비스는 없다.
- `ContentRetentionService`: 유형별 기간(빈 값은 영구), 기본 자동 삭제 비활성. `previewRetention`, `executeRetention`, `setPolicy`, `setHold`, `receipts`. 실제 제품/가져오기/질문/버전/협업/정련 참조와 공통 CAS 저장 그래프를 읽고 오류 시 닫힌다. 미리보기 해시+정책 revision을 다시 검사한다. 대상은 참조·법적 보류가 없는 만료 개인 초안과 비최신 발행 버전 및 원본 스냅샷이다. 원본 스냅샷의 CAS 물리 파일은 정리 대기 상태다. 삭제·원장 tombstone·완료 영수증은 같은 트랜잭션이며 실패는 롤백 후 실패 영수증으로 남긴다.
- `operations_erased_artifacts`의 비본문 `draft` retirement 기록은 기존 독립 서명 복구 원장에 자동 포함된다. 복원된 오래된 행도 일반 초안 읽기/쓰기/복구 경로에서 차단된다. `replayRetentionTombstones`는 복원 격리 해제 전에 오래된 평문 복사본을 제거하기 위한 호스트 연결점이다.
- 평문을 가진 새 테이블은 `workflow_` 접두사를 사용하여 기존 별도 승인 법정 삭제 그래프/권한 있는 삭제 함수의 실제 대상에 포함된다. 일반 보존 서비스는 법정 삭제나 전체 공간 삭제를 호출하지 않는다. 정련의 append-only 기록도 일반 보존에서 삭제하지 않는다.

## 호스트가 연결해야 하는 정확한 지점

기존 runtime HTTP 라우터는 인증·현재 신원·CSRF·선택 공간 검사 후 `handleRetentionRoute`를 연결한다. 실제 환경의 신원·디렉터리와 운영 설정은 별도로 검증한다.

| Method     | `/api/v1` 이후 경로              | 함수                             |
| ---------- | -------------------------------- | -------------------------------- |
| POST       | `/workflows/recovery/permission` | `recovery.permission`            |
| POST       | `/workflows/recovery/validate`   | `recovery.validate`              |
| GET / POST | `/retention/policy`              | `retention.policy` / `setPolicy` |
| POST       | `/retention/holds`               | `retention.setHold`              |
| POST       | `/retention/preview`             | `retention.previewRetention`     |
| POST       | `/retention/execute`             | `retention.executeRetention`     |
| GET        | `/retention/receipts`            | `retention.receipts`             |

기존 `/workflows/drafts` 저장 경로는 그대로 사용하며 `mutationId`만 선택적으로 추가한다. `WorkflowPanel`의 기존 `api`, `principalId`, `spaceId`, `capabilities` props가 실제 인증 신원/공간을 전달해야 한다. 정상 편집 폼에 자동 저장/복구/충돌 UI를 연결했다. `space.admin`일 때 같은 패널 안에 `RetentionPanel`을 표시한다. 대상·참조·영수증은 각각 25건씩 탐색한다.

운영 자동 실행은 `AKH_RETENTION_SERVICES_JSON`에 지정된 서비스 자격증명과 승인된 durable 일정·worker를 사용한다. 정책은 기본 비활성이며 현재 정책 revision, 서비스 신원·디렉터리, 승인자 및 대상의 현재·과거 페이지/원본 접근을 재검사한다. 자격증명이 없는 `retentionTick`을 운영 coordinator에 연결하지 않는다. 자동 실행 설정 자체가 삭제 승인이나 물리 purge 완료를 뜻하지 않는다.

## 남은 소프트웨어·검증 조건

1. 참조 없는 비최신 발행 버전·원본 스냅샷만 제한적으로 가지치기한다. 실행 결과 등 지원하지 않는 불변 이력은 차단한다. CAS 물리 purge와 외부 백업 삭제는 별도이며 VER-012 전체는 미완료다. 원본별 독립 기간은 없다.
2. 운영 환경의 서비스/디렉터리·복구 격리·durable worker 설정과 실제 회사 정책 인수는 별도 검증한다. 복구 원장 replay는 충돌 시 격리 해제를 차단한다.
3. 유형별 법적 보존은 기존 서명 원장에 workspace hold mirror로도 남긴다. 일반 보존은 유형을 구분하지만 기존 법정 삭제/CAS 보호는 이를 더 보수적으로 공간 전체 보존으로 취급할 수 있다. 별도 해제 근거 없이 이를 우회하지 않는다.
4. 실제 Chromium 390px/1440px·한국어 IME/키보드·브라우저 프로세스 재시작 인수는 아직 실행하지 않았다. 브라우저 캐시 인스턴스 재생성과 실제 OIDC/HTTP/DB 재접속 시험을 실제 브라우저 인수로 올리지 않는다.
5. 한 preview의 제품 행은 최대 10,000건, 공통 CAS 그래프는 기존 100,000건 한도이며 초과/SQL 오류 시 실패한다. 더 큰 공간의 점진적 그래프 처리와 정책별 작업 분할은 남아 있다.
6. 사용자가 이전에 파일로 내보낸 사본, 브라우저 자체 백업/물리 저장 장치의 완전 삭제는 보장하지 않는다. 5분 허용은 오프라인 권한을 영구 보증하거나 과거 복사본의 즉시 회수를 보증하지 않는다.

## 평가·North Star

검토 가능한 변경 후보와 계보를 장애/권한 철회 뒤에도 안전하게 유지하여 Ingest → 검토 → 발행 순환의 불변식 5·6·8을 보강한다. 기존 발행 지식을 변경하거나 효과 향상을 주장하지 않는다. 근거 없는 TTL 삭제보다 보존/차단과 미구현을 표시하는 대안을 택했다. 품질/후속 에이전트 성능은 평가 계약의 대조 실험 전까지 목표다.

검증 파일: `server/retention/{recovery,retention,http}.test.ts`, `src/operational/draft-recovery.test.ts`, 기존 `server/workflows/workflows.test.ts` 및 `server/access/access.test.ts`. 실제 런타임 HTTP 시험은 OIDC userinfo fixture·DB 세션·CSRF를 거쳐 commit 후 응답 유실/다른 탭 승자/재접속 CAS/명시 병합, 로컬 복사 금지 0건 저장, 재시작 캐시의 신원/원본 철회 차단을 확인한다. 가짜 시계로 만료와 보존 기간을 확인하고, DB 삭제 실패 rollback 및 기존 법정 삭제가 새 평문 복사본을 찾는 것도 시험한다.

## C6 새 개인 문서 확장 (2026-11-17)

페이지 없는 복구는 실제 owner의 저장 초안과 `draft.write`, 동일 Context의 `effectiveAccess.local.copy`를 먼저 확인하고, 현재/이력/본문 참조/상위 위치의 모든 page/source를 정본 `local.copy`와 명시 원본 정책으로 검사한다. 페이지 권한을 가짜로 만들거나 credential context를 제거하지 않는다. 발급 정책상 draft.write 위임 토큰은 존재하지 않으므로 실제 발급 가능한 read/local.copy 토큰의 draft.write 거부와 인간 owner 경계를 각각 시험했다.

`workflow_draft_disclosures`와 source의 `manualProvenance`는 현재 inventory/법정 삭제 그래프에 포함된다. snapshot/decisions/submission/audience는 inventory에 본문으로 반환하지 않는다. 서버 등록 관계만 owner+draft 삭제 edge가 되며 다른 owner의 동명 초안은 보존한다. private draft 삭제 후에도 등록 관계와 내부 templateIds는 남고 본문·사유·decisions는 지운다. 원계보 source 삭제와 manual source 자체 삭제의 실제 DB redaction, 완료된 workspace erasure 뒤 새 저장/공개 요청 차단을 검증했다. 기존 hold/restore/replay와 물리 purge의 한계는 그대로다.

C6 Chromium 실제 브라우저 프로세스 재시작·오프라인·두 탭 충돌·1440/390 light/dark 증거는 [검증 기록](../../docs/ui-validation/2026-11-17-new-document/README.md)에 있다. 합성 PG17/loopback 인증 어댑터를 사용하며 운영 IdP/OS IME/품질 인수로 승격하지 않는다. 템플릿 본문은 정본 계보 저장 성공 후 편집기/복구 캐시에 들어오고, 정확한 요청 초안이 현재 ACL에서 사라지면 캐시를 비운다.

C6 리뷰 수정 1차에서는 등록 전 생성한 명시 templateId 사본까지 owner-scoped template token과 초안 이력을 통해 같은 삭제 walk에 포함한다. 현재 metadata에서 templateId를 제거해도 과거 이력이 사본의 owner/draft token을 연결한다. 실제 erasure로 본문·save mutation·이력 및 recovery grant 무효화를 검사하며 원초안 삭제 후와 다른 owner의 동일 template/draft ID 보존을 모두 확인했다. inventory는 template/sourceDraft ID를 보존하되 본문과 새 공개 요청/결정 사유는 해시 projection 뒤에 둔다.

C6 리뷰 수정 2차는 등록된 파생 사본의 disclosure.source_id까지 같은 owner/workspace 그래프를 전파한다. 보호 snapshot.templateIds(현재+전체 이력)와 template.producerDraftIds(CAS 갱신 누적)는 private 삭제·생산자 필드 생략 이후의 최소 관계다. inventory는 이 ID만 투영하고 본문/사유는 해시 뒤에 둔다. 공개 DTO/외부 입력에는 내부 관계를 허용하지 않는다. 실제 submitted/published 사본의 source/batch/version redaction, derived/private 원초안 삭제 변형, 파생 page hold의 삭제 거부, 다른 owner/Source JSON spoof 보존을 검증했다. 템플릿 삭제 API는 없고 기존 법정 삭제 closure가 삭제 전 관계를 포착한다. 이미 이전 버전에서 소실된 관계는 임의 본문 추론으로 복구하지 않는다.


C6 final F2: template insert/CAS uses the existing product-write fence in its mutation-gated transaction. Completed workspace/physical-purge-blocked receipts apply regardless of page binding. Actual pageId/originPageId is used for page-bound writes; page-less draft/manual snapshot/bare template IDs never become unrelated page tombstone authority. Same-ID and actual-origin regressions test those boundaries separately.

## 일반 법적 보류의 복원과 개별 승인 범위

일반 보류의 식별자는 배치할 때마다 새 UUID다. 해제는 해당 행을 비활성화하고 이력을 보존한다. 최초 복원 및 동일 격리본 재생은 인증한 덤프의 현재 행마다 서명 원장에서 동일 공간·ID·대상 유형·대상 ID·배치자를 찾아야 한다. 같은 ID가 활성에서 비활성으로 바뀌려면 원본 DB·클러스터 바인딩이 일치해야 한다. 비활성 ID의 재활성화나 기존 행 누락은 격리 상태에서 실패한다. 따라서 벽시계가 같아도 명시적으로 해제된 보류를 구별한다. 재사용하는 클래스 ID는 별도의 클래스별 감사 순번을 따른다. 배치 역사를 재작성한 외부 DB에서의 보류 해제나 서명 이후 발생한 변경을 검증하는 프로토콜은 제공하지 않는다.

개별 정리 검토 해시는 해당 공간의 정책·권한·제품 상태와 선택된 SHA에 대한 다른 공간의 저장 참조를 포함한다. 파일 없는 작업의 미리보기에는 외부 파일 참조를 넣지 않는다. 같은 SHA의 추가 참조는 보류·공유 검사 및 승인 직전 재검토에 반영한다. 전역 CAS 그래프의 자원 상한은 100,000개이며, 백업과 물리 삭제는 전체 그래프를 검사한다.
