# K8s 운영 앱과 로컬 kind 개발

현재 구현·미연결·삭제/복구 차단은 [현재 현황](CURRENT_STATUS.md)을 함께 확인한다. 아래 날짜별 도구 기록과 이전 backlog는 당시 범위이며 실제 운영 인수를 대체하지 않는다.

이 문서는 운영형 전환 경로다. 기존 정적 데모와 다르며 **문서 또는 manifest가 있다는 이유만으로 운영 인수 완료를 뜻하지 않는다.** 현재 실제 실행 근거·미충족 항목은 AGENT_HANDOFF/TESTING을 함께 확인한다.

## 기본 구성

- 운영은 STG/PROD 분리 namespace의 앱1/PostgreSQL1이다. 최초 부하 계약은 동시 사용자10명 이하다. 다중 replica/DB HA/자동 확장은 후순위이며 중단 없는 운영을 보장하지 않는다.
- 로컬도 앱/DB/Keycloak을 kind에 올린다. Compose는 필수 개발 경로가 아니다.
- 신원은 표준 OIDC issuer+subject, 개발 Keycloak 그룹을 역할로 매핑한다. 운영에서는 실제 사내 SSO/가입 허용/그룹 정책을 입력해야 한다.
- 모델은 서버의 OpenAI 호환 adapter다. 현재 DeepSeek 설정을 쓰고 사내에서는 base URL/model/key를 온프레미스 endpoint로 교체한다.
- 공개 소개는 `/`, 운영 UI는 `/?app=1`, 기존 합성 시연은 명시적인 `/?demo=1`이다. 소개는 로그인/API 없이 표시되며 SSO 성공 후에는 운영 UI로 복귀한다. 정적 데모 실행기는 로그인/DB/API를 제공하지 않는다.

## 로컬 준비

Bun 1.4.5, Docker, kubectl, kind가 필요하다. Docker에는 최소4GiB 메모리와 디스크 여유를 확보한다. 여러 프로젝트가 같은 VM을 쓰면 추가 여유가 필요하다. 다른 프로젝트를 중지하거나 기존 Docker VM을 임의 재시작하지 않는다.

macOS Colima에서 별도 VM이 필요하다면 기존 profile을 바꾸지 않고 다음처럼 분리할 수 있다.

```sh
colima start --profile knowledge-hub-dev --cpu 2 --memory 4 --disk 20 --activate=false
export DOCKER_CONTEXT=colima-knowledge-hub-dev
```

기본 체크아웃의 cluster 이름은 `knowledge-hub-dev`, kubectl context는 `kind-knowledge-hub-dev`다. Git 연결 워크트리에서는 절대 경로에서 만든 고유 이름, 앱 이미지 태그, `.local-kind/kubeconfig` 및 Docker가 할당한 loopback 포트 두 개를 쓴다. 이 kubeconfig는 기본 kubectl context를 바꾸지 않는다. 각 kind 인스턴스에 충분한 Docker 메모리를 확보한다.

```sh
bun install --frozen-lockfile
bun scripts/k8s/local.mjs up
bun scripts/k8s/local.mjs status
bun scripts/k8s/local.mjs logs
bun scripts/k8s/local.mjs urls
bun scripts/k8s/e2e.mjs
```

연결 워크트리의 폐기 가능한 환경을 정리할 때는 `urls`에서 이름을 확인한 뒤 같은 Docker context에서 `kind delete cluster --name <cluster> --kubeconfig .local-kind/kubeconfig`를 실행한다. 해당 클러스터의 로컬 DB와 파일도 함께 제거된다.

합성 E2E는 세 역할의 Keycloak 로그인으로 읽기·거절과 지식 순환을 검사한다. 편입·질문·점검 요청마다 멱등 키로 지속 작업을 접수하고, 같은 사용자의 작업이 성공해 반환한 결과를 검증한다. 출력 파일에는 완료한 단계와 실패 위치가 기록된다. 운영 SSO와 실제 모델 검증에는 각각 사이트 계정과 승인된 모델 설정이 필요하다.

기본 체크아웃은 앱 `http://localhost:28080`, IdP `http://localhost:28081`을 사용한다. 워크트리는 `local.mjs urls`의 주소를 사용한다. 같은 브라우저에서 여러 kind 환경에 동시에 로그인할 때는 localhost 쿠키가 포트 간 공유되므로 별도 브라우저 프로필을 사용한다. 합성 E2E는 실행별 쿠키를 메모리에 보관한다. 로컬 합성 계정은 `reviewer`, `writer`, `reader`이고 비밀번호는 모두 `local-test-only`다. `disabled`는 로그인 거부 사례다. 이 계정·HTTP·Keycloak `start-dev`는 **로컬 overlay에만** 존재한다. 운영에 복사하지 않는다.

기본 모델은 미연결이다. 서버 설정 파일에서 필요한 세 값만 읽어 Kubernetes Secret에 넣을 수 있다. 파일을 shell로 실행하거나 전체 환경을 복사하지 않는다.

```sh
bun scripts/k8s/local.mjs up --model-env /absolute/path/to/private.env --allow-model-transmission --model-thinking disabled
```

인식하는 키는 `AGENT_KNOWLEDGE_HUB_LLM_BASE_URL`, `_MODEL`, `_API_KEY`이며 개발 설정의 `AGENT_OPT_MODEL_BASE_URL`, `AGENT_OPT_MODEL_ID`, `AGENT_OPT_MODEL_API_KEY`도 입력 어댑터로 읽는다. `--allow-model-transmission` 또는 명시적인 `AGENT_KNOWLEDGE_HUB_LLM_ALLOW_TRANSMISSION=true` 없이는 모델 전송을 허용하지 않는다. 외부 DeepSeek 시험에는 합성 자료만 사용한다. 사내 자료를 외부로 보낼 권한으로 해석하지 않는다. Secret·키·설정 파일은 Git/프런트/PR에 넣지 않는다.

DeepSeek의 기본 thinking 모드는 추론도 `max_tokens` 예산을 소비한다. 실제 시험에서 6000토큰 중 5642토큰이 추론에 쓰여 `finish_reason=length`로 JSON이 잘렸다. 로컬 구조화 출력 시험은 `--model-thinking disabled`(서버 `AGENT_KNOWLEDGE_HUB_LLM_THINKING=disabled`)를 명시한다. `enabled`도 지원하지만 잘린 응답은 JSON이 파싱돼도 `MODEL_OUTPUT_LIMIT`로 거부한다. 이 설정은 기본값이 없으며 온프레미스/다른 OpenAI 호환 서버에는 설정하지 않으면 `thinking` 필드를 전송하지 않는다. 온프레미스로 전환할 때 공급자별 옵션도 함께 검토한다. thinking 비활성화가 의미 품질을 개선했다는 주장은 하지 않는다.

설치 순서는 인프라 → DB 준비 → 단일 migration Job 성공 → 앱 적용/재시작 → rollout 확인이다. migration 실패 시 새 앱 rollout을 하지 않는다. 기존 버전이 실행 중인 업그레이드는 backward-compatible migration만 사용한다. DB 파괴적 변경/다운그레이드는 별도 검토한다.

Keycloak fixture 사용자 UUID를 고정하여 개발 IdP Pod 재생성 시 DB의 주체 참조를 유지한다. 운영 IdP 영속화/복구를 이 개발 fixture로 대신하지 않는다. 권한을 시험하려면 우선 검토자와 작성자로 한 번씩 로그인하여 허용된 membership를 만들고 자료 등록 시 독자를 명시한다.

## 개발·회귀

```sh
bun run check
bun scripts/k8s/test.mjs
kubectl kustomize deploy/overlays/local
```

자료 편입 워커는 Linux·macOS·Windows 호스트에서 Bun으로 직접 실행할 수 있다. 마이그레이션을 적용한 PostgreSQL과 서버 설정을 준비한 뒤 `bun run start:import-worker`로 실행한다. 운영체제별 메모리 제한과 시간 제한은 [자료 편입 가이드](DATA_INGESTION.md)를 따른다.

운영 이미지는 `Dockerfile.server`이고 정적 데모 `Dockerfile`과 구분한다. 단일 앱8080에서 UI/업무 API/인증을 제공한다. migration과 업무 시작은 별도 명령이다. 빠른 로컬 서버 개발은 kind DB/IdP를 명시적으로 port-forward하고 환경을 공급하여 수행할 수 있다. 최종 배포 시험은 실제 이미지로 다시 한다.

## 운영 site overlay

`deploy/overlays/stg`, `prod`는 **미설정 안전 템플릿**이다. CHANGE-ME/invalid 호스트가 있는 그대로 운영에 적용하지 않는다. 실제 환경 파일은 별도 site overlay/비밀 관리로 공급한다.

다음은 운영 전 필수 입력/실행 항목이다.

1. 실제 APP_ORIGIN/IngressClass/FQDN/TLS와 OIDC issuer/client/secret/그룹-역할 매핑. HTTP/개발 우회 금지.
2. 환경별 DB/PVC/StorageClass/비밀·백업 격리. 앱 계정과 DB 운영자 권한의 분리.
3. 동일한 불변 이미지 digest를 STG에서 검증 후 PROD로 승격. 앱·migration·DB 등 모든 실행 이미지 고정.
4. namespace 기본 거부 NetworkPolicy에 실제 ingress-controller 및 IdP/model/blob IP/서비스 허용 경로를 추가하고, 사용 CNI에서 실제 차단/허용 시험. 기본 kind CNI는 집행 증거가 아니다.
5. 실제 원본/첨부 저장소, 독립 백업 보관 대상·암호키·보관 기간·삭제 정책·복구 담당자.
6. 관측/오류·백업 실패 알림의 실제 수신자와 담당자. 조직 승인 품질/보안/비용 임계값.
7. 사내 SSO 비활성화/철회, 모델 장애, DB 재시작, 백업복원, 10개 인증 세션 혼합 부하의 인수 기록.

```sh
bun scripts/k8s/validate-production.mjs /path/to/reviewed/site-overlay
```

이 검사는 리소스별 immutable image/개발 placeholder/평문 Secret/HTTPS·TLS/기본 거부 정책을 정적으로 검사한다. 통과가 실제 인증·네트워크·복원·지식 품질을 보장하지는 않는다. 기본 템플릿이 검사에 실패하는 것은 의도된 배포 차단이다.

## STG/PROD 운영 사이트 설정과 단계별 배포 도구 (2026-10-30)

기존 `deploy/overlays/stg`·`prod`는 운영 미설정 템플릿이다. 설정값이 하드코딩된 리소스를 직접 적용하지 않는다. **`deploy/examples/site-*.example.json`을 복사하여 각 사이트의 비밀이 아닌 값만 채운다.** 샘플의 CHANGE-ME·가짜 digest·invalid 호스트로는 생성기가 실패한다. 실제 사이트 파일/생성물은 `/deploy/sites/`에 두고 Git에 올리지 않는다.

| 설정 | 확인할 내용 |
| --- | --- |
| `appHost` · `ingressClass` · `tlsSecretName` | 환경별 서로 다른 FQDN, 실제 ingress class, 인증서 Secret |
| `oidcIssuer` · `oidcClientId` · `oidcGroupRoles` | HTTPS 사내 IdP issuer, 클라이언트 등록, 실제 그룹→reader/editor/reviewer |
| `appImage` · `postgresImage` | 모든 이미지의 검증된 `@sha256` digest; App 이미지의 STG→PROD 동일 digest 승격 |
| `ingressController` | Ingress 컨트롤러의 실제 **네임스페이스와 Pod 라벨**. NetworkPolicy의 namespaceSelector + podSelector 일치 필요 |
| `oidcEgressCidrs` | IdP로 향하는 HTTPS 443의 실제, 필요한 목적지 IP/CIDR만 입력. DNS 반환·로드밸런서 IP가 변할 수 있으므로 운영자와 검토 |
| `modelEgress` | 선택적인 온프레미스/게이트웨이 목적지 IP/CIDR + 명시적 TCP 포트(예: 8000). 미사용이면 빈 배열 |
| `quota` · `dbStorageClass` | 실제 네임스페이스 용량 제한 및 PVC StorageClass. STG와 PROD 개별 계산 |

```bash
cp deploy/examples/site-stg.example.json /secure/path/site-stg.json
cp deploy/examples/site-prod.example.json /secure/path/site-prod.json
# 두 JSON을 수정: 실제 호스트/IDP/이미지 digest/네트워크/자원으로 교체
bun scripts/k8s/prepare-site.mjs /secure/path/site-stg.json
bun scripts/k8s/prepare-site.mjs /secure/path/site-prod.json

# 변경 내용을 사람이 리뷰한 다음, 실제 클러스터 적용 전 정적 검증
bun scripts/k8s/validate-production.mjs deploy/sites/stg
bun scripts/k8s/validate-production.mjs deploy/sites/prod
bun scripts/k8s/deploy-site.mjs CONTEXT_NAME stg deploy/sites/stg
bun scripts/k8s/deploy-site.mjs CONTEXT_NAME prod deploy/sites/prod
```

생성기는 기존 `deploy/sites/stg` 또는 `deploy/sites/prod` 디렉터리를 **덮어쓰지 않는다**. 설정 갱신 시 승인된 원본 JSON을 수정하고 기존 생성 폴더를 보관/이동 후 다시 생성·검토한다. 출력은 Kustomize 설정, 이미지 digest, HTTPS/OIDC 공개 설정, Ingress·IdP/모델 egress NetworkPolicy, ResourceQuota다. DB 비밀번호, OIDC client secret, TLS 개인키 같은 **Secret은 절대 생성하지 않는다.**

운영 대상 네임스페이스는 사전에 생성하고 아래 **서로 다른 Secret**을 승인된 비밀 관리 흐름(External Secrets/Secret 관리 등)으로 주입한다. 환경에 따라 namespace 생성 예: `kubectl --context CONTEXT_NAME apply -f deploy/overlays/stg/namespace.yaml` 및 `deploy/overlays/prod/namespace.yaml` (다른 컨텍스트나 클러스터에 잘못 생성하지 않도록 주의). 비밀번호를 쉘 인자·레포·로그·PR에 기록하지 않는다.

- `knowledge-db-secret.password`는 기존 초기 DBA `knowledge` 전용이다. `knowledge-secrets.DATABASE_URL`은 `knowledge_app`, `knowledge-migration-secret.DATABASE_URL`은 `knowledge_migrator`, `knowledge-backup-secret.DATABASE_URL`은 `knowledge_backup`으로 접속한다. 세 URL은 각자 고유한 URL 인코딩 비밀번호와 대상 `knowledge-db:5432/knowledge`를 사용한다. OIDC와 앱용 키는 `knowledge-secrets`에 둔다.
- 신규 설치 시 DB StatefulSet과 Service, 해당 namespace 격리 정책·볼륨을 먼저 준비한다. 기존 PVC는 검증한 백업을 보관한 뒤 점검 창에서 앱·작업자를 정지하고 기존 관리자 연결을 종료한다. 기존 관리자 비밀번호를 실제 DB와 DB Secret 양쪽에서 회전한 뒤 새 앱 Secret을 공급한다. 기존 PVC의 비밀번호는 StatefulSet 환경 변수 교체만으로 바뀌지 않는다.
- DBA가 대상 DB에 세 개의 LOGIN 역할을 만들고 사이트 Secret 관리 절차로 각 비밀번호를 설정한다. `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, 역할 멤버십 없음이 전제다. 전용 `knowledge` DB의 `public`에 다른 제품 객체가 없는지 확인한다. DBA 연결에서 `psql -X -f deploy/database/provision.sql`을 실행한다. 이 트랜잭션은 기존 앱 테이블·함수·시퀀스의 소유권을 마이그레이션 역할로 이관한다. 시스템 및 확장 객체는 PostgreSQL이 관리한다. 스키마 이관이 실패하면 신규 앱을 기동하지 말고 원인을 확인한다.
- 이어서 배포 도구가 전용 migration Secret으로 스키마와 역할별 권한을 적용한다. 앱은 데이터 CRUD와 발행을 수행한다. 스키마 원장과 백업·복구 메타데이터는 조회 전용이다. 백업 역할은 덤프와 백업 영수증을 기록한다. 복원용 LOGIN `knowledge_restore`와 별도 Secret은 격리된 복구 클러스터에만 두고 해당 클러스터에서만 CREATEDB, 대상 DB 소유권 및 복구 검사에 필요한 `pg_control_system()` 실행을 부여한다. 복구 Job에서 `pg_restore --no-owner --no-acl --exit-on-error`로 복원한다. 원래 DB의 권한을 복사하지 않고 현재 정책에 맞게 다시 부여한다. 로컬 Kind는 합성 단일 DBA 설정을 유지한다.
- `knowledge-tls` 또는 사이트에서 명시한 이름: `kubernetes.io/tls` 형식의 유효한 TLS 인증서와 키. Hostname/SAN/체인은 별도로 실제 TLS 검증이 필요.

```bash
# 별도 승인 후에만 적용한다. 컨텍스트를 명시하며 기본 kubectl context에 의존하지 않는다.
bun scripts/k8s/deploy-site.mjs CONTEXT_NAME stg deploy/sites/stg --apply

# STG의 실사용 SSO 로그인/권한/모델/Ingress/CNI/백업·복원/합성 부하 인수 후
bun scripts/k8s/deploy-site.mjs CONTEXT_NAME prod deploy/sites/prod --apply --approve-prod --stage-evidence="$STG_EVIDENCE" --prod-backup="$PROD_RESTORE_RECEIPT"
```

운영 스크립트는 리소스가 실제 네임스페이스 1곳을 가리키는지, 기본 격리·허용 네트워크 정책·리소스 제한·TLS·이미지 digest/앱 1·DB 1 상태인지 정적으로 확인한다. `--apply` 때 **대상 컨텍스트/네임스페이스의 Secret 존재와 DB URL의 역할·목적지·비밀번호 분리**를 먼저 확인한다. PROD는 같은 컨텍스트의 STG Deployment App 이미지 digest와 다르면 차단한다. 이후 인프라 적용→DB StatefulSet 준비→**별도 migration Job 성공**→App 배포/rollout 순서로 실행한다. Migration Job은 서버와 같은 이미지·네트워크 경계에서 `migrate:server`를 실행하되 DATABASE_URL과 선택적 ACCESS_BOOTSTRAP_JSON만 참조한다. 전체 앱 Secret/envFrom·모델/감사 키·운영 PVC·probe는 상속하지 않는다. 실패하면 새 App 배포를 진행하지 않는다.

주의: 현재 앱의 `Recreate` 배포는 중단이 발생할 수 있다. DB 스키마 변경은 **하위 호환 마이그레이션만** 기존 앱 실행 중 적용한다. 실행기는 정적 검사·요청 순서 도구이지 DB 롤백/무중단 운영·실제 CNI 정책 집행/IdP·TLS 연결/SSO 그룹 권한·모델 엔드포인트/복원을 보장하지 않는다. 단일 클러스터의 STG·PROD는 공유 노드/Ingress/스토리지 장애의 영향권에 있을 수 있다. 승인된 클러스터, DNS, ingress-controller label, Secret 공급, 스토리지 및 실제 사용자 승인/규정은 운영자가 확인해야 한다.

CI에서는 비밀 없이 `deploy/fixtures/site-ci-*.json`만 렌더링하여 테스트한다. 이 주소·이미지 digest·IP 대역은 **합성 fixture**이며 사용 가능한 실제 서비스 값이 아니다. 운영 인수에는 반드시 실제 환경 확인이 추가로 필요하다.

### 현재 운영 서버와의 호환 조건

- `knowledge-secrets`의 필수 `AUDIT_EXPORT_KEY`, `AUDIT_SIGNING_KEY`, `AKH_METRICS_TOKEN`은 서로 다른 32자 이상 키다. 선택적 백업 키는 전용 `knowledge-backup-secret`에 `AGENT_KNOWLEDGE_HUB_BACKUP_KEY`, `BACKUP_KEY_ID`, `BACKUP_KEYS_JSON`을 함께 제공하고 현재 ID의 keyring 값과 일치시킨다. 이전 복원용 keyring 키도 보존한다. 감사·metrics·백업 키를 재사용하지 않는다.
- 추가 allowlist는 `AKH_ALERT_RELAY_TOKEN`, `AGENT_KNOWLEDGE_HUB_EXECUTION_VERIFIER_HMAC_KEY_BASE64`와 기존 LLM 연결/자격증명 키, `NODE_EXTRA_CA_CERTS`뿐이다. NODE_ENV, APP_ORIGIN, issuer/역할, ACCESS_BOOTSTRAP_JSON, 기능 기본값, 목적지 registry 정책은 Secret에서 금지한다. bootstrap은 별도 리뷰한 ConfigMap 설정으로만 전달한다.
- base의 blob·audit·backup PVC는 분리되어 있다. 웹 Pod는 blob·audit만 마운트하고 백업 Job이 승인된 백업 저장소를 사용한다. DB 5Gi + backup staging 5Gi + blob 10Gi + audit 5Gi + backup 20Gi의 총 요청 45Gi/5 PVC를 반영해 synthetic 예제 quota는 60Gi로 둔다. 실제 용량·외부 백업·감사 보호 인수는 별도다.
- `modelEgress`는 네트워크 허용일 뿐 원본 반출 승인이 아니다. 선택적 `modelTransmissionDestinations`는 신뢰된 운영자가 리뷰한 전체 registry 배열(`id`, 정확한 최종 `url`, `purposes`, 명시적 `classifications`, `active`)이며 기본값은 `[]`다. 선택적 `modelDestinationId`는 그중 활성 항목을 선택한다. URL에는 자격증명/query/fragment를 넣지 않는다. 원본별 인간 Admin 승인·현재 권한/원본 상한·정확한 목적지/입력 계보 검사는 별도로 필요하며 업로드나 전역 모델 연결이 이를 승인하지 않는다.
- `bun scripts/k8s/test.mjs`는 native Kind + 전용 DB가 필요한 `operations-backup-db.test.mjs`만 명시적으로 미실행 처리하고 나머지 K8s/operations 단위를 모두 실행한다. 이 CI job은 native Kind 백업/복원 인수 근거가 아니다.

## 승격 근거와 격리 복원

STG의 특정 Deployment UID·세대가 동일 digest에서 관측되고, 단일 replica가 updated·ready·available이어야 한다. 승격 담당자가 생성한 immutable ConfigMap에는 사본으로 시험한 DB·파일 백업, **그 digest를 pull한 최종 이미지**의 신규·업그레이드 기동 검사, 인증된 canary 문서의 실제 버전 읽기 결과가 연결된다. 이 ConfigMap을 생성할 권한은 신뢰한 검증 담당자에게만 부여한다. PROD 승인은 별도 권한으로 수행한다. 승인 전 해당 PVC의 기존 PROD 데이터에 대해서도 최근에 격리 복원한 독립 사본이 필요하다. 최신 데이터 사본과 복원 훈련 사본은 독립적으로 확인한다. 최신 데이터 사본은 백업 게이트 아래 기록한 시각부터 기본 RPO 15분 이내여야 한다. 실제 복원 훈련 사본은 같은 DB 시스템·DB 이름·현재 스키마 지문과 완료된 아카이브 checksum에 연결되며, 캡처·검증 시각은 기본 24시간 이내, 복원 소요 시간은 4시간 이내여야 한다. STG 업무·이미지 smoke는 기본 15분 이내여야 한다. 사이트 JSON의 `promotionPolicy`에 `rpoSeconds`, `recoverySeconds`, `drillAgeSeconds`, `smokeAgeSeconds`를 초 단위로 설정할 수 있다. 이 기본값은 사내 승인 목표를 대신하지 않는다. STG와 PROD 각각의 검토된 정책으로 검증하며 PROD는 STG 영수증에도 자기 정책을 적용한다.

### 백업 생성과 복원 시험

1. 원본 사이트의 백업 역할로 접속할 `DATABASE_URL`, 읽기 전용 blob 저장소 `CONTENT_DIRECTORY`, 독립 쓰기 대상 디렉터리를 준비한다. 대상 경로가 서로 겹치지 않아야 한다. 비밀 저장소에서 `AGENT_KNOWLEDGE_HUB_BACKUP_KEY`와 `BACKUP_KEY_ID`를 공급한다. 모든 변경 경로가 같은 mutation gate를 사용하는지 확인한 뒤 `BACKUP_MUTATION_GATE_CONFIRMED=true`를 설정한다. 충분한 여유 공간을 확인하고 `BACKUP_MAX_PLAINTEXT_BYTES`를 정한다.
2. `bun scripts/k8s/backup.mjs "$CONTEXT" "$NAMESPACE" "$INDEPENDENT_BACKUP_MOUNT"`를 실행한다. 기본 AKH3 아카이브는 DB 덤프와 참조 blob을 함께 암호화한다. 백업 원장에 기록한 ID·완료 시각과 SHA-256을 보관한다.
3. 복원 직전 원본에서 `AUDIT_EXPORT_KEY`, `AUDIT_SIGNING_KEY`를 공급하고 `bun scripts/k8s/operations-recovery-ledger.mts "$RECOVERY_LEDGER_FILE"`를 실행한다. 삭제와 최신 접근 제한이 포함된 서명·암호화 원장은 독립 보관한다.
4. 원본과 PostgreSQL system identifier가 다른 격리 클러스터를 준비한다. 제품 트래픽을 차단한다. 폐기용 DB를 만들 수 있는 전용 `knowledge_restore` 로그인에 maintenance DB `postgres`에서 `pg_control_system()` 실행 권한을 부여한다. 승인된 터널을 루프백 주소에 열어 이 역할의 `DATABASE_URL`을 `127.0.0.1:포트/postgres`로 설정한다. 원본 버전을 지원하는 createdb, dropdb, pg_restore, psql을 PATH에 둔다.
5. 복원 프로세스에 아카이브 키링 `BACKUP_KEYS_JSON`, 두 감사 키, `RECOVERY_LEDGER_FILE`, 전용 사설 임시 디렉터리 `RESTORE_STAGING_DIRECTORY`, 아카이브와 같은 바이트 상한, `RESTORE_TARGET=ISOLATED_RECOVERY_CLUSTER`, 새 `RESTORE_RECEIPT_FILE` 경로를 공급한다. `bun scripts/k8s/verify-restore.mjs "$ARCHIVE"`가 빈 격리 DB를 생성하고 원장·ACL·삭제를 재적용하며 blob 해시·크기와 복원 가능성을 확인한다. 기본 경로는 DB·평문 staging·복원 파일 정리를 끝낸 뒤에만 영수증을 쓴다. 기존 포맷 사본은 여전히 복원할 수 있다. 캡처 시각과 원본 식별자가 없는 사본에는 승격 영수증을 발급하지 않는다.
6. 사이트별로 백업 일관성 시각 `capturedAt`, 장애 발생 시각, 검증 완료 시각, 현재 접근 정책을 대조한 서비스 정상화 시각을 남긴다. 장애 발생부터 일관성 시각까지의 차이가 손실 가능 구간이며 복구 완료까지 걸린 시간이 실측 RTO다. 영수증의 `restoreMs`는 폐기용 복원과 정리에 걸린 부분 시간이다.

### STG 확인과 수동 PROD 승인

STG의 canary는 읽기 권한이 있는 고정 문서다. 운영자는 셸 인자에 넣지 않는 전용 읽기 토큰 `AKH_STAGE_SMOKE_TOKEN`을 설정한다. 스크립트가 STG DB의 훈련 백업 ID·checksum·원본·스키마 지문과 최신 데이터 사본의 캡처 시각을 대조하고 빈 DB 및 이전 스키마에서 이미지를 검사한다. STG HTTPS 경로에서 익명 401과 인증 문서 읽기의 ID·버전을 확인한 뒤 세대를 다시 검사한다.

```sh
bun scripts/k8s/record-stage-evidence.mjs "$CONTEXT" "$STG_RESTORE_RECEIPT" "$CANARY_PAGE_ID"
bun scripts/k8s/deploy-site.mjs "$CONTEXT" prod deploy/sites/prod --apply --approve-prod \
  --stage-evidence="$STG_EVIDENCE" --prod-backup="$PROD_RESTORE_RECEIPT"
```

첫 명령 마지막 줄의 ConfigMap 이름을 `STG_EVIDENCE`로 전달한다. PROD 데이터가 없는 최초 설치에서는 `--prod-backup`을 생략할 수 있다. 실패한 세대·만료한 검증·기존 PROD와 다른 사본은 최초 변경 전에 차단된다.

### 앱 복귀 또는 격리 복구

기존 서버는 전체 마이그레이션 지문이 정확히 일치할 때만 읽기를 허용한다. 변경 전후 차이가 있으면 점검 창에서 기존 앱·작업자를 중지하고 DB를 이관한다. 복귀 후보 digest의 실제 런타임을 DB에 접근할 수 있는 승인된 일회성 컨테이너에서 아래처럼 읽기 전용으로 검사한다. 공급한 DB 역할은 점검 전용 조회 자격이다.

```sh
docker run --rm --network "$APPROVED_DB_NETWORK" -e DATABASE_URL "$PREVIOUS_IMAGE_DIGEST" \
  bun -e 'import { Pool } from "pg"; import { assertSchemaCurrent } from "./server/database.ts"; import { assertOperationalStartup } from "./server/operations/recovery.ts"; const p=new Pool({connectionString:process.env.DATABASE_URL}); try { await assertSchemaCurrent(p); await assertOperationalStartup(p) } finally { await p.end() }'
```

통과하면 변경 승인을 받고 해당 digest로 복귀한 뒤 ready 및 실제 업무 읽기를 재검증한다. 실패 시 현재 DB의 원장 수정·역이관을 중단하고 검증 사본을 별도 클러스터로 복원한다. 실제 복구는 승인 후 `--retain-quarantined`와 `CONFIRM_RETAIN_ISOLATED_RESTORE=KEEP_QUARANTINED_FOR_CURRENT_POLICY`를 함께 공급한다. 남은 격리 DB와 파일의 위치를 운영자가 인계받는다. 새 독립 현재 정책의 소유권·그룹·허용 원본, 삭제·보관 제약을 `scripts/k8s/operations-current-policy.mts`의 seal → preview → import-policy → 검토한 release 순서로 이관한다. 기존 세션을 재사용하지 않는다. 권한별 읽기·거부, 삭제 파일 부재와 새 로그인을 확인한 뒤 트래픽 재개를 승인한다. 보존한 복원 환경의 폐기는 확인된 DB·파일 이름으로 별도 승인한다.

## DB 밖에서 준비 상태와 알림 전달 감시

앱·DB와 다른 장애 영역의 단일 감독 프로세스에서 아래 명령을 실행한다. `APP_ORIGIN`은 사이트의 HTTPS 원점, `AKH_METRICS_TOKEN`은 조회 전용 토큰, `AKH_ALERT_RELAY_URL`·`AKH_ALERT_ALLOWED_ORIGINS`·`AKH_ALERT_RELAY_TOKEN`은 승인된 독립 수신처다. `AKH_EXTERNAL_MONITOR_STATE`는 서비스 계정만 쓸 수 있는 영속 디렉터리의 사이트별 절대 파일 경로로 설정한다.

```sh
bun scripts/k8s/external-monitor.mjs
```

기본 검사 주기는 30초, 통계·알림 허용 지연은 180초다. 사이트 목표에 따라 `AKH_EXTERNAL_MONITOR_INTERVAL_MS`와 `AKH_EXTERNAL_MONITOR_MAX_AGE_SECONDS`를 설정한다. 감시 프로세스는 DB에 연결하지 않고 HTTP 준비 응답과 보호된 지표를 확인한다. 실패 및 복구 전이는 독립 relay가 받으며 같은 이벤트 ID를 중복 제거해야 한다. 감시 프로세스 자체의 종료·전송 실패 로그도 외부 감독 대상이다. 사내 환경에서는 수신 시각·복구 시각과 실제 담당자 수신 기록을 남긴다.

## 제한의 보고

원래 251개 기준별 남은 구현 작업·검증 사례·외부/소프트웨어 차단은 [operational-backlog.json](requirements/operational-backlog.json)에 있다. 각 행의 수용 기준은 원문과 같으며 전체 상태는 open이다. 이 작업표의 존재도 구현·인수 완료가 아니다.

실패/미실행/미수집을0 또는 성공으로 표시하지 않는다. 모델이 실제 호출됐다는 사실은 의미 품질/지식 누적 개선의 증거가 아니다. 기존251개 수용 기준은 유지하며 기능 구현·kind 시험·사내 운영 인수를 별도로 추적한다. 남은 조건이 있으면 민감 자료 운영을 승인하지 않는다.


## 웹 편입 · 조직 접근 관리 구현 (2026-10-30)

[실제 실행 계약·설정·검증과 남은 범위](IMPLEMENTATION_GUIDE.md), [웹 자료 편입 설계](DATA_INGESTION.md), [대화 기록](CONVERSATION_IMPORT.md)를 참조한다. 웹/REST/MCP의 개인 원본 접수·서버 영속 정리·선택 원본 공개 승인·독립 지식 검토/발행을 연결했다. Organization/Team/공간별 역할·초대·Owner·현재 권한 철회를 구현하며 기존 공간의 역할 유지 요구와 현재 소유권 미확인 공간 격리의 차이는 [현재 현황](CURRENT_STATUS.md)의 미충족 조건을 따른다. 원본 제한은 관리자에게도 적용한다. 새 기능의 구현은 전체 251개 요구사항이나 실제 LLM 의미 품질/운영 인수 통과를 뜻하지 않는다.

### 보존 정책과 지속 작업

기본 보존 정책은 비활성이며 기간은 지정되지 않는다. 공간 관리자가 초안·발행 버전·원본 스냅샷의 기간과 선택적 초안 소유자 범위를 명시해 승인해야 한다. `draftOwners`가 `null`이면 해당 공간의 모든 소유자, 배열이면 나열한 소유자만 대상이다. `trashGraceDays`는 휴지통 유예 표시이며 날짜가 지났다는 사실만으로 삭제하지 않는다.

서버의 `AKH_RETENTION_SERVICES_JSON`은 기본 빈 배열이다. 각 허용 항목은 `{ "workspaceId": "...", "principalId": "...", "credentialId": "..." }`이며 사전에 만든 실제 서비스 주체와 제한된 자격 증명 ID를 사용한다. 자격 증명·비밀값 자체를 이 배열에 넣지 않는다. 관리자는 기존 지속 작업 화면에서 승인된 정책 버전에 고정한 보존 일정을 만들 수 있다. 현재 서비스·스폰서·디렉터리·정책 승인자와 정책 버전이 바뀌면 실행을 거부한다. 이 설정은 일반 API의 Admin 권한이나 정책 수정 권한을 부여하지 않는다. 스폰서의 관리 권한은 정책 승인 확인에만 사용하며 원본 열람 상한을 대체하지 않는다. 각 원본/발행 버전에는 서비스 자격 증명의 현재 열람 상한도 적용된다.

참조·법적 보존·미확인 스키마는 정리를 차단한다. 원본 스냅샷 DB 메타데이터가 정리되어도 CAS 물리 파일은 별도 purge 및 공유 참조 검증 전까지 남으므로 영수증은 `physicalPurgePending`을 표시한다. 외부 백업 및 실제 회사 정책·운영 인수는 별도다.

### 계정 및 선택적 identity 기능

계정 화면은 현재 로그인한 사람의 세션만 조회·철회한다. 전체 로그아웃은 제품 세션과 그 실행 grant를 철회하며 외부 IdP 로그아웃 브리지가 구성되지 않았음을 응답한다. 기본 설정은 긴급 접근과 디렉터리 바인딩 관리가 모두 꺼져 있다. 선택적으로 `AKH_EMERGENCY_APPROVER_IDS`에 명시적으로 지정한 플랫폼 승인자 ID의 JSON 배열을 제공할 수 있다. 공간 Owner나 reviewer를 승인자로 추정하지 않는다. `AKH_IDENTITY_DIRECTORY_BINDINGS`에는 사전 승인된 `{key,issuer,externalGroupId,groupId,label}` 객체의 JSON 배열을 제공한다. 외부 그룹 ID는 공급자가 검증한 값과 정확히 일치해야 하며 브라우저에서 임의로 지정할 수 없다. 긴급 접근에는 최신 검증된 사람 증명과 원본 상한이 여전히 필요하다. 실제 IdP, 운영 정책과 TLS 구성은 별도로 검증해야 한다.


### 개인 알림함 설정 (C2)

- `AKH_INBOX_RETENTION_DAYS`: 서버 정수 설정, 기본90일, 범위1~3650. 기존 collaboration worker가 만료된 수신함 메타데이터와 mutation 영수증을 최대500건씩 정리한다. 수신자 순번 상태는 유지한다. 활성 법적 보존 또는 content retention hold가 있는 공간은 보수적으로 정리를 보류한다. 기존 erasure gate 및 retention inventory에 통합되며 원본·버전의 보존/삭제 정책을 바꾸지 않는다.
- `AKH_INBOX_SIGNING_KEY`: 선택적 서버 전용 문자열, 32~4096자. 다중 인스턴스 또는 재시작 이후 동일 boundary/cursor 검증이 필요하면 동일한 비밀값을 안전하게 주입한다. VITE_ 변수나 브라우저에 넣지 않는다. 미설정 로컬 실행은 프로세스 임시 키를 사용한다. 재시작/키 교체 후 이전 cursor/boundary는 명시적 오류로 무효화되며 현재 인가된 목록을 다시 읽어야 한다. 넓은 범위의 read-all로 대체하지 않는다.
- 기존 outbox/dispatcher·collaboration worker 구성이 이벤트 전달과 정리에 필요하다. UI 읽기는 이벤트 발행·메일 전송을 하지 않는다. 별도 이벤트/메일 엔진 또는 필수 외부 인프라를 추가하지 않았다.
- 목록25, bell5, 활성 탭30초 및 재초점 갱신, 숨긴 탭 정지. 조회 후보10,000건 상한은 명시적413이며 대량 공간에서 부하·운영 정책 인수가 필요하다. 설정 키를 사용한 서비스 재생성/영수증 재시도와 임시 키 재시작 거부는 native 시험으로 확인했다. 실제 운영 키 보관/배포·IdP·다중 인스턴스 부하 인수는 별도다.
## Native search index maintenance (2026-11-16)

Migration121 installs the trusted PostgreSQL pg_trgm extension and body GIN index. The migration role needs database CREATE permission for the extension; runtime maintenance needs ownership or appropriate PostgreSQL17 MAINTAIN authority on the versions table, plus namespace CREATE authority to recreate a missing index. Keep these as reviewed site database-role decisions; the API does not grant database privileges. Existing app/DB Pods and maintenance workers are reused.

Set AKH_PLATFORM_OPERATOR_IDS to the explicit JSON array of existing human principal IDs. A listed operator also needs the current space Admin role and a verified login session; PAT/service/legacy agent credentials do not replace that session. The jobs console exposes actual status and durable rebuild. SQL lock/statement timeouts bound blocking; large maintenance may fail safely and requires a separately reviewed capacity/availability decision. [Exact operation, authorization and validation](implementation/2026-11-16-search-index.md).
