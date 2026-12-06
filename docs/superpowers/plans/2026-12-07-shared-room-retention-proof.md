# 공동 방 보존 참조 판정 구현 계획

> 구현: superpowers:executing-plans. 각 동작은 실패 회귀 후 구현한다.

**목표:** 읽을 권한이 확인되고 전체 정규 CRDT 상태가 검증된 공동 방에서 참조하지 않는 첨부의 정리를 허용하며 보류·권한·복구 격리를 보존한다.

**기준:** `docs/REALTIME_DRAFTING.md`, `docs/LLM_WIKI_CORE.md`, `docs/implementation/2026-11-17-granular-retention.md`. 기존 원본·버전 ACL 상한, 두 사람 검토, 동일 버전 재검토, signed recovery, CAS 공유·법적 보류를 약화하지 않는다. Yjs 본문에 포함된 의미상 불명확한 임의 복사까지 안전하다고 주장하지 않는다.

**설계:** DB 인벤토리는 room 본문/CRDT 대신 지문을 유지한다. 현재 사람 세션의 방·모든 원본/문서/과거 버전 권한이 확인되고 전체 CRDT 상태와 정규 본문이 동일하며 Yjs 숨은 텍스트가 없음을 제한된 worker가 증명한 방에만 DB 내부 참조 검사를 적용한다. 다른 방은 기존 불투명 차단을 유지한다. 복구는 서명된 원장·격리 아래 복원된 같은 상태를 검사한다. room 변경과 정리는 동일 workspace/gate를 사용하며 기존 데이터 상태 지문으로 승인 변경을 감지한다.

**검토 초점:** 비공개 방의 내용/존재 추론, 잘못된 Yjs와 보이지 않는 삭제 이력, escape/entity/이미지/링크별 참조, 공유 blob/현재·과거 ACL·보류, 오래된 오프라인 update와 signed 복구.

## 작업 1: Yjs 전체 상태 판정

- [ ] worker의 합성 상태 검사에서 실제 정규 상태는 통과하고 조작·불완전·숨은 텍스트 상태와 content 불일치는 차단되는 회귀를 작성해 실패를 확인한다.
- [ ] 본문을 보존 응답에 반환하지 않는 제한된 worker 검사와 DB 안의 내용 지문 비교를 구현한다. 리소스 상한 초과와 timeout은 차단한다.
- [ ] 실제 Yjs의 합성 기존 상태·split update·삭제 이력과 worker 격리 회귀를 실행한다.

## 작업 2: 공개 가능한 방과 비참조 판정

- [ ] 실제 room create→join→leave 뒤 다른 문서의 독립 첨부가 비공개 정보 없이 preview/독립 승인 후 정리되는 RED를 작성한다.
- [ ] 현재 권한과 완전한 room 페이지·정확한 기준 버전·모든 입력/조상 계보를 검증하고 공통 본문/슬롯·blob 참조 검사에서만 검증된 room을 처리한다. 다른 room과 미지 스키마는 항상 차단한다.
- [ ] 읽기 철회, 현재/과거 참조, 알려진/모호한 Markdown 및 이미지, 상태 변조, 2개 방·2개 선택의 positive/negative 회귀를 실행한다.

## 작업 3: 경합과 복구

- [ ] 은퇴한 첨부 링크를 포함하는 오래된 오프라인 업데이트를 거부하고 삭제되지 않은 무관 입력은 유지하는 RED를 작성한다.
- [ ] create/sync에 은퇴 레코드·실제 유효 attachment reference 검사를 같은 gate/트랜잭션 아래 추가한다. 불명 링크는 보수 차단하고 서버 데이터·승인 내용은 덮어쓰지 않는다.
- [ ] 동일 증거를 사용하는 quarantine 재생, 활성 보류·공유 CAS·이전 덤프·재시도와 권한 철회 회귀 및 합성 두 클러스터 복구를 실행한다.

## 최종 검증과 기록

- [ ] 코드/테스트의 정확한 입력 지문과 실패·제약을 `docs/AGENT_HANDOFF.md`, `docs/MISTAKE_LOG.md`에 기록한다.
- [ ] `bun run test`, `bun run check:requirements`, `bun run check:server`, `bun run build` 및 해당 PG 통합 파일을 실행한다. 구형·불완전·방 권한 밖 상태는 여전히 차단된다.

## 독립 검토 후 공통 gate 경합

- 128개 방 검증과 다른 공간의 실제 초안 저장, 같은 공간 동기화 및 보류를 겹쳐 전역 gate의 5초 실패를 재현한다.
- 기존 전역 exclusive gate와 잠금 순서를 유지한 짧은 트랜잭션에서 현재 권한·계보를 검증한 방의 상태를 수집하고, 전체 CRDT 격리 검사는 트랜잭션 밖에서 실행한다. 재사용값은 요청별 지문만 보유한다.
- 최종 exclusive 트랜잭션에서 현재 room·revision·본문/상태·evidence, ACL·원본·이력·보류와 삭제 CAS를 재확인한다. 변경·누락·시간 초과는 불명 또는 stale로 처리한다. 첨부가 없는 선택에는 room 검사를 생략한다.
- 독립된 128개 페이지 계보에서 실제 생성, 수집·최종 각 lock, 잠금 밖 검사 및 다른 공간 writer의 대기를 분리 계측한다. 테스트는 본인 소유 합성 DB와 임시 파일만 이용한다. 복구 격리 replay와 별도 클러스터 검증은 이전 제약을 유지한다.

## 재시도 guard와 background worker 경합

- 완료된 plan의 동일 재시도, 다른 Owner, state·hash·엄격 DTO·중복 선택을 graph drift와 함께 RED로 검증한다. preflight 앞과 최종 트랜잭션에 동일 guard를 적용하고 signed recovery는 기존 경로를 보존한다.
- 두 동시 preview와 실제 방 편집의 worker 경합, runtime-only 목록의 CRDT 접근을 RED로 검증한다. background 검사는 전역 한 개로 제한하고 대기 수·시간 초과는 불명 blocker를 유지하며 interactive worker 한 개를 남긴다.
- 입력 지문을 고정하고 project check와 보존·실시간 PG 회귀를 재실행한다. 정상 submitted batch, 임의 변형 사본, 최신 main 결합 및 이중 클러스터 공식 CLI는 미검증 제약으로 남긴다.

## 다중 프로세스 capture admission과 취소

- 두 실제 프로세스의 128페이지 preview와 다른 공간 writer를 겹쳐 5초 `55P03` RED를 재현한다. 다른 process가 admission 중일 때 connection을 보유하지 않고 기존 mutation gate·workspace row와 같은 exclusive 보호를 재확인한다.
- 별도 transaction advisory admission을 먼저 nonblocking 시도하고 실패는 rollback·연결 반환 후 bounded retry한다. plan guard는 admission 전·capture 안·최종 transaction에서 반복한다.
- pool 한 개 포화, local queue 제한, HTTP 중단, 이미 실행 중인 SQL, synthetic child crash, signed recovery와 hold/stale를 검증한다. 실제 운영 환경과 별도 클러스터 복구는 결과를 과장하지 않는다.


## 최종 graph admission 및 권한·중단 경계

- 현재 세션과 space.admin을 admission 전에 확인하고 capture 및 최종 graph에서도 재확인한다. 읽을 수 없는 첨부만 있는 목록은 CRDT 사전 수집을 하지 않되 최초 100 후보 이후는 보수적으로 차단될 수 있다.
- 별도 프로세스의 두 최종 graph가 먼저 대기한 뒤 다른 공간 writer가 합류하는 합성 경합을 재현한다. 최종 graph에도 분산 admission을 사용하며 기존 전역 exclusive gate와 CAS는 유지한다.
- checkout client 비동기 오류, pool 포화와 중단, SQL 사이 취소, commit 중 결과 불명을 검증한다. 14초 재시도 제한은 pool checkout과 실행 중 SQL을 포함한 전체 요청의 절대 기한이 아니다.


## commit 결과 대조와 과거 접근 경계

- 실제 commit 직후 합성 client 오류와 실제 rollback을 각각 재현하고 동일 plan·actor·hash·저장 receipt를 대조한다. 확인되지 않는 상태에 실패 receipt를 만들지 않고 실제 실패는 보존한다.
- historical linkReferences 및 dependencyVersions의 읽기 철회가 최종 목록과 사전 판단에서 같도록 canonical closure·버전 권한을 검증한다. 숨은 첨부 존재에 관계없이 bounded admission 횟수를 동일하게 적용하되 상수시간은 보장하지 않는다. 접근 가능한 첨부가 없으면 방 CRDT 사전 수집을 생략하며 직접 reader 후보가 없을 때만 사전 inventory도 생략한다. 최종 graph는 inventory를 읽는다.
- 공통 사전 인증/완료 재시도 트랜잭션의 client 오류·취소 처리는 이번 admission 전용 보호의 범위 밖이다.
