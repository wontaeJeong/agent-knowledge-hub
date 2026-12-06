# 디렉터리 이벤트와 보존 복구의 결합

대상 요구사항: ACL-007, ACL-013, SEC-009, LIF-006. 복구 이전에 승인된 원본 접근 상한과 현재 신원 제한을 함께 보존한다. 이 변경은 지식 품질이나 운영 인수를 입증하지 않는다.

## 복구 계약

오래된 데이터베이스 백업에 디렉터리 이벤트가 없더라도 복구 시점의 서명 원장에 포함된 관리 주체를 복원본의 입장 차단 목록으로 가져온다. 복원에 사용한 연결은 중지되며 과거 세션·자격증명은 복원하지 않는다. 각 공간에 실제 입장 가능한 현재 Owner가 한 명도 없으면 격리 해제를 거부한다. 다른 입장 가능한 독립 Owner가 있으면 나머지 검증을 통과한 뒤 해제할 수 있다.

Migration 163은 관리 주체 해시와 복구 제한 상태를 보존한다. 원본 데이터베이스에 현재 migration을 적용한 뒤 독립 키를 사용해 `scripts/k8s/operations-recovery-ledger.mts`로 새 v3 원장을 캡처한다. v3에는 원본에서 관측한 현재 활성 여부가 포함된다. v1/v2 원장에는 디렉터리 미사용을 증명하는 필드가 없으므로 원장 자체만으로 이 사실을 추정하지 않으며 백업에 바인딩된 복구에서 거부한다. 디렉터리를 사용하지 않은 배포도 최신 원본에서 빈 목록을 포함한 v3 원장을 다시 발급하면 기존 백업을 사용할 수 있다. 원본이나 최신 서명 증거를 확보할 수 없다면 격리를 유지한다.

## 명시 재인가

디렉터리 관리 주체는 단순히 v2 현재 정책에서 `active`나 Owner로 표시했다고 재인가되지 않는다. 최신 v3 원장이 해당 주체의 활성 상태를 기록하고, 별도 서명하는 현재 정책 v3의 `directoryReauthorizations`에 `principalId`, `providerStatus: "active"`, `providerCheckedAt`을 명시한 경우에만 재인가한다. 확인 시각은 원장 시각 이후이며 정책 수집 시각 이하여야 한다. 기존 현재 정책에 source·target·backup·operator·현재 주체와 공간별 자격을 모두 명시하고 원장과 다른 독립 서명 키를 쓴다. `scripts/k8s/operations-current-policy.mts`의 sign, preview, release 경로를 사용하며 release는 미리보기 ID와 해시 및 기존 확인 문자열에 묶인다. 그 밖의 원본 ACL·보존·파일 검증은 계속 적용한다. 현재 provider가 차단하거나 evidence가 불명확하면 재인가하지 않는다.

`providerCheckedAt`은 독립 서명자가 제공한 확인 진술이지 서버가 실제 IdP를 조회했다는 증거가 아니다. 운영 책임자는 provider의 완전한 최신 상태와 서명자 권한을 별도 확인하고 원장 수집부터 프로모션까지 원본과 provider 변경을 통제해야 한다. 그 근거를 확보하지 못하거나 상태가 변했으면 새 원장과 현재 정책을 생성해 다시 검토하고 그동안 격리를 유지한다. 실제 IdP·운영 데이터나 운영 프로모션은 이번 시험 범위가 아니다. 이후 수동 비활성화는 복구 재인가를 무효화하며 재활성화만으로 되살리지 않는다.

운영 역할 설정은 `identity_recovery_fences`에 대해 앱 역할에 SELECT만 부여한다. 앱이 사람을 비활성화할 때 복구 재인가가 함께 취소되도록 trigger는 별도의 제한된 definer 권한으로 실행한다. 이 역할 계약은 합성 UUID PostgreSQL 역할로 검증했으며 실제 배포 역할은 검증하지 않았다.

Verification uses the official current-policy sign, preview and release CLI with synthetic keys. The older-database test simulates removing migrations 158-161 and 163 before dump/restore; it is not a production backup. In a separate synthetic-role test the application and backup roles could read, but not update, the recovery fence; the backup role could capture a v3 ledger and the application role could still revoke a principal. This does not verify deployed roles or a live identity provider.

The synthetic backup role also ran `scripts/k8s/operations-recovery-ledger.mts`; the resulting sealed file verified as v3 with independent synthetic keys. The temporary role and file were removed by the test.
