# Inbound Webhooks — INT-004

승인된 Task 16의 서버 수신 경로다. 기존 원본의 편입을 canonical durable job에 요청한다. 추가 인프라 없이 App 1 / PostgreSQL 1에서 동작한다. 외부 Git·메신저 동기화, 디렉터리 변경, 외부 발신, 자동 승인·발행은 이 기능의 지원 범위가 아니다. 실제 외부 공급자나 사내 운영 인수는 검증하지 않았다.

## 설정과 신뢰 경계

기본값 `AKH_INBOUND_WEBHOOKS_JSON=[]`는 비활성이다. 미설정/미등록 연결은 `503 WEBHOOK_NOT_CONFIGURED`다. 서버 환경에만 다음 배열을 설정한다. 잘못된 필드, 중복 연결 ID 또는 재사용한 서명 키는 시작 실패이며, 설정으로 grant를 생성하거나 복구하지 않는다.

```json
[{
  "id": "source-ingest-v1",
  "workspaceId": "existing-space-id",
  "principalId": "existing-service-principal-id",
  "credentialId": "existing-scoped-service-credential-id",
  "secret": "<replace-with-a-server-only-random-secret>",
  "streams": ["approved-source-stream-v1"],
  "mode": "offline"
}]
```

`secret`는 최소 32자, 최대 4096자다. 연결별로 별도의 암호학적 난수(예: `openssl rand -hex 32`)를 생성하고 승인된 서버 비밀 저장 경로로 공급한다. 실제 값을 문서·로그·DTO·VITE_ 변수·클라이언트에 넣지 않는다. 연결 설정에는 자격증명 원문 대신 현재 서버가 발급한 credential ID를 바인딩한다. HMAC 소유자가 요청 body로 공간·신원·자격증명·ACL·mode를 선택하지 못한다.

팀 공간의 활성 서비스 주체와 활성 인간 sponsor, 현재 `knowledge.read` / `changeset.propose` grant 및 해당 원본·입력 계보 읽기 권한이 필요하다. 기존 runtime directory provider와 canonical worker가 구성되어야 한다. `ingest`와 `connectors` feature 정책도 접수/작업/재시도에서 검사한다. 설정·서비스 권한·원본·공간/모델/전송/feature 정책은 고정되거나 현재 재검사되며, 정책 변경은 대기 중 이벤트를 자동 재승인하지 않는다.

`offline`은 기존 구조화 편입이다. 자연어 모델 종합으로 표시하지 않는다. `model`은 실제 모델·전송 허용 정책·예산이 필요하며 미설정/실패는 작업과 재처리함에 남는다. 오류를 offline 성공으로 바꾸지 않는다.

## 이벤트와 서명

`POST /api/v1/inbound-webhooks/{connectionId}`만 수신한다. Cookie/Bearer 인증과 혼합하지 않는다. HTTP JSON body 최대 8192바이트, body 읽기 최대 10초이며 압축은 받지 않는다. JSON unknown field·손상 UTF-8·잘못된 ID·미등록 stream을 거부한다. 현재 지원하는 이벤트는 다음 하나다.

```json
{
  "type": "source.ingest.request",
  "eventId": "producer-unique-event-id",
  "stream": "approved-source-stream-v1",
  "sequence": 1,
  "sourceId": "existing-immutable-source-id",
  "sourceDigest": "64-lowercase-hex-sha256"
}
```

`sourceDigest`는 공통 `server/provenance.ts`의 `fingerprint(sourceRecord)`다. JSON 객체의 키를 재귀 정렬한 뒤 SHA-256한다. 원본 본문만 해시하지 않는다. 먼저 현재 인증된 `/api/v1/sources`의 정본 원본을 읽거나 원본 등록 시스템의 동일 스냅샷을 사용한다. 원본 ID/해시 일치와 현재 서비스 읽기 권한은 서버가 독립적으로 확인한다. 이벤트에는 원문·readers·source ACL·URL·명령·발행 대상 JSON을 받지 않는다. 원본 등록은 기존 승인된 등록 경로의 별도 작업이다.

- `X-AKH-Timestamp`: 정수 Unix 초 문자열. 서버 현재 시각과 ±300초 이내여야 한다.
- `X-AKH-Signature`: `v1=` 뒤 lowercase hex HMAC-SHA256 64자.
- 서명 입력: timestamp 문자열의 UTF-8 바이트 + `.` + **전송한 JSON의 원래 바이트**. 파싱/재직렬화한 JSON을 검증하지 않는다. 길이/형식을 검사한 뒤 `timingSafeEqual`로 비교한다.
- 잘못된 서명·시각은401, 잘못된 JSON은400, 초과 body는413이다. 미등록 stream은403, 순서/내용/원본 충돌은409다. 서명 오류는 원본이나 작업을 만들지 않는다.

송신자의 기존 보호된 환경에 `BASE`, `CONNECTION_ID`, `WEBHOOK_SECRET`를 두고 `event.json`을 만든 뒤 전송하는 예시다. 키나 body를 출력하지 않는다.

```bash
node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
const raw = await readFile('event.json');
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac('sha256', process.env.WEBHOOK_SECRET)
  .update(timestamp + '.').update(raw).digest('hex');
const response = await fetch(
  `${process.env.BASE}/api/v1/inbound-webhooks/${process.env.CONNECTION_ID}`,
  {method:'POST', headers:{'content-type':'application/json',
    'x-akh-timestamp':timestamp, 'x-akh-signature':'v1='+signature}, body:raw});
console.log(response.status, await response.json());
JS
```

성공202는 `{id,state,duplicate}` 접수 영수증이다. 편입·검토·발행 성공 선언이 아니다. 동일 연결의 같은 eventId는 영속 body digest가 같을 때만 같은 ID를 반환한다. 같은 eventId의 바이트가 달라지면409다. 오래된 요청은 동일 이벤트여도401이며, 송신자가 동일 body를 새로운 현재 timestamp로 다시 서명하면 같은 영수증을 재조회한다.

## 순서·작업·오류

연결+승인된 stream별 sequence는1부터 시작해 정확히1씩 증가한다(상한10억). 누락/역순은409이며 누락된 이벤트를 먼저 재전송한다. stream마다 첫 미완료 이벤트만 worker 후보가 되어 다른 stream의 진행을 막지 않는다. 앞선 canonical 작업의 성공을 확인한 뒤 다음 이벤트를 제출한다. dead letter는 해당 stream을 계속 차단한다. 검토 대기 변경안이 같은 지식을 수정하면 기존 도메인이 후속 편입을 차단할 수 있고, 그 실패를 표시한다.

PostgreSQL 접수 행 자체가 outbox다. 영수증 없는 수락이나 메모리 큐는 없다. 본문·서명·키는 저장하지 않고 event/stream/body/configuration 해시와 원본/서비스/정책 바인딩만 저장한다. worker는60초 lease와 fence를 사용하고 `webhook:{receiptId}`를 canonical 멱등 키로 사용한다. canonical queue admission과 같은 DB 트랜잭션의 서버 전용 guard가 원본·정책·fence를 다시 검사한다. enqueue 후 영수증 갱신 이전 중단도 같은 job으로 회복한다. 디렉터리·HTTP·모델 호출은 DB 잠금 밖에서 실행하며, 실제 job worker도 현재 신원·권한·입력 계보·정책을 검사한다.

상태는 `pending` → `delivering` → `submitted` → `completed`이며 실패는 `dead`다. `submitted`는 canonical job ID가 있다는 뜻이다. `completed`도 검토용 변경안 또는 변경 없음 결과이지 승인/발행이 아니다. 전송/디렉터리의 일시 실패는10/20초 backoff를 거쳐 자동3회까지 시도한다. 권한·원본·정책 실패는 즉시 dead letter이며 공개 allowlist에 없는 공급자 메시지는 저장하지 않는다. 전체 연결 최대20, 연결별 stream 최대20, 공간별 접수 행 최대10000, 한 worker cycle은 연결별 최대20개 stream head만 확인한다. 초과 접수는429다. 보존 그래프는 이 영수증의 원본·작업 참조를 일반 제품 행과 별도의 상한에서 평가한다. 고용량/영구 ledger 압축과 운영 부하 인수는 별도다.

## 운영자 조회와 재시도 API

현재 OIDC 세션의 공간 Admin/Owner와 각 원본 읽기 권한을 함께 요구한다. PAT·서비스·에이전트 자격증명은 운영자 API를 호출하지 못한다. 조회에도 현재 원본 권한이 없으면 해당 항목을 반환하지 않는다. 서버가 반환한 receipt ID로 작업을 지정한다.

```bash
curl --fail-with-body "$BASE/api/v1/webhook-receipts?offset=0" \
  --cookie "akh_session=$SESSION"
curl --fail-with-body -X POST "$BASE/api/v1/webhook-receipts/$RECEIPT_ID/retry" \
  --cookie "akh_session=$SESSION" -H "Origin: $BASE" \
  -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' --data '{}'
```

GET은 `{items,nextOffset}`이며 현재 읽을 수 있는 결과를 기준으로 25개씩 반환한다. 설정을 끈 뒤에도 운영자는 기존 영수증을 볼 수 있다. 항목의 `id`, `connectionId`, `sourceId`, `streamHash`, `sequence`, `state`, `attempts`, `retryCount`, `jobId`, `errorCode`로 문제를 확인한다. 원문·키·서명·자격증명은 포함하지 않는다. canonical 작업의 상세/변경안은 기존 인증된 `/api/v1/jobs-v2/{jobId}` 및 검토 경로를 사용한다.

원인을 해결한 뒤 POST retry를 호출한다. 일반 작업 재시도 API는 웹훅 작업을 재큐잉할 수 없다. 워커가 재시작하면 제출된 작업에 현재 연결과 등록된 자격증명이 일치하는지 검사한다. 현재 인간·서비스·sponsor·credential·directory·원본·정책을 다시 확인하고 최대3회까지 명시 재시도한다. canonical job이 이미 있으면 같은 작업의 체크포인트와 멱등 키를 유지하며, 작업 재큐잉과 영수증 전이를 한 트랜잭션으로 수행한다. canonical lifetime attempt 상한10회도 유지한다. 원본/고정 정책/연결 설정이 바뀐 요청, 취소·삭제된 작업, 법정 삭제는 자동 재기준화하거나 우회하지 않는다. 이 경우 기존 stream은 차단 상태로 남으며, 연동 담당자가 현재 권한/정책과 누락·중복 여부를 검토해 별도의 새로운 승인된 연결/stream generation을 설정해야 한다. 자동 skip/reset API는 없다.

## 보존·삭제·복구 및 평가

신규 마이그레이션은 155 하나다. `inbound_webhook_receipts`는 retention 제품 inventory와 원본/작업 계보, workspace/source 법적 보존, 승인된 삭제, signed recovery replay에 등록했다. 삭제 시 내용 없는 식별/해시 멱등 fence는 남기고 상태를 `dead/WEBHOOK_ERASED`로 바꾸어 복원 뒤 재실행을 막는다. 검토하지 않은 새 column은 수명주기 검사를 실패시킨다. 원본/파생 지식 삭제·보존을 우회하거나 source ACL을 확대하지 않는다.

North Star의 허용 원본 → 검토 가능한 연결 지식 제안 순환과 불변식1·5·6·8을 보강한다. 기존 지식은 canonical compiler가 현재 발행본과 함께 재검토하며 이 수신 기능이 별도 요약 저장소를 만들지 않는다. 단일 PostgreSQL outbox는 별도 broker/Pod보다 현재 규모의 운영 비용과 권한 경계를 줄인다. 서명·재전송·중복·순서·현재 권한·법적 보존 회귀가 기능 평가이며, 모델 의미 품질과 후속 에이전트 성능 향상은 EVALUATION.md의 대조 실험 전까지 목표다.

검증: `server/integrations/webhooks.test.ts`는 합성 서명 원문, 실제 HTTP/OIDC/CSRF/PostgreSQL 및 실제 canonical worker를 사용한다. 서비스 객체 재구성과 만료 lease는 재접속/commit-ACK 유실 경계 시험이며 실제 사내 배포 프로세스 재시작 인수나 실제 외부 공급자 호환성 검증을 뜻하지 않는다. UI 변경은 없다.
