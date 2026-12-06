# 선택 공개 범위 — SHR-010/011/012

2026-12-07. 별도 공개 범위의 기본값은 비활성이다. Migration 159–161이 투영과 격리 게스트 자격증명을 추가한다.

## 판단과 경계

North Star의 검토 가능한 발전·현재 권한·근거 계보를 유지하면서 이미 발행한 지식의 명시적인 독자를 추가한다. 기존 정본, 원본 ACL, 수신자 지정 공유를 수정하지 않는 별도 발행이다. Ingest/Query/Lint·질문 환류의 완료를 대신하지 않는다. 모델 종합이나 자동 비밀 탐지를 제공하지 않는다. 정제본은 사람이 직접 쓴 제목·평문 본문이며 독립 검토를 거친다. HTML/Markdown, 이미지, 첨부, 검색, 원본 링크·도구 메타데이터를 방문자 DTO/렌더러에 전달하지 않는다. 민감한 산문 제거를 정규식으로 보장한다고 주장하지 않는다.

대안: 기존 고정 수신자 공유는 현재 공간 멤버를 전제로 하므로 외부 신원·전사 독자·익명 공개를 충족하지 않는다. 정본 ACL 확대는 원본 상한을 변경하므로 제외했다. 선택한 별도 투영은 추가 검토·보존 비용이 있지만 기존 지식과 권한을 보존한다. 업무 효과·성능 향상은 평가 전 목표다.

원본 등록 감사는 책임 확인을 요청할 등록자를 식별할 뿐 소유권·공개 권한을 자동 부여하지 않는다. 정확한 원본 해시·투영 해시·독자 유형/대상·기한·현재 원본 정책에 대한 등록자의 **명시적인 책임 확인**과 독립된 현재 소유 조직 Owner의 **공개 권한 승인**을 별개 해시로 영속화한다. 이는 해당 제품의 공개 결정 책임 지정이며 법적 소유권이나 사실 정확성의 독립 증거가 아니다. Admin 역할만으로 승인할 수 없다. Owner는 등록자나 투영 작성자일 수 없으며, 자격을 갖춘 경우 별도 지식 검토도 할 수 있다. 조직 최소 승인 수·문서 유형 규칙·지정 검토자 조건을 유지한다.

지원 원본은 현재 team/company 등급, 등록자가 정확히 확인되는 직접 등록본, 현재 `export_allowed=true`, 전체 계보를 검토할 수 있는 인간으로 제한한다. private·미확인 등급·등록 감사 누락/중복·비공개 staging/import 원본은 거부한다. 과거 자료에 소유권을 추정해 채우지 않는다. 편입 원본의 별도 소유권 검증 지원은 후속이며 이 경계를 수용 기준 삭제로 해석하지 않는다.

## 독자 유형

| 유형 | 실제 접근 조건 |
| --- | --- |
| company | 현재 OIDC 세션에서 게시자와 같은 검증된 issuer를 쓰고, 기존 사내 독자 권한(company_reader)이 부여되었으며 퇴사·비활성 상태가 아닌 사람. 발행 팀 멤버십과 별도 원본 ACL이 없어도 허용된 투영을 읽는다. 사내 독자 권한은 승인된 현재 정책으로 관리한다. 운영자는 이 기능에 한정해 `AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON`에 허용할 기존 정규 principal ID 목록을 설정할 수 있다. 빈 배열이 기본값이며 회사 기능 스위치 및 활성 인간 OIDC 검증은 동일하게 적용한다. |
| guest | 발행 승인 때 고정한 설정된 issuer와 정확한 OIDC subject. 기존 제품 계정·공간·조직 멤버십이 필요하지 않다. 별도 OIDC 코드 교환/JWKS 서명/state/nonce/PKCE와 live UserInfo 후 초대를 한 번 소비하고 해당 발행 ID에만 유효한 별도 세션을 만든다. |
| anonymous | 별도 검토·발행된 평문 투영만 인증 없이 조회한다. 정본·미발행안·원본·검색·하위 페이지·첨부를 제공하지 않는다. |

세 유형의 사이트 허용 값은 모두 false다. `AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS`에 선택 유형을 true로 지정하고, 해당 공간의 기존 `POST /api/v1/policy/features/{company|guest|anonymous}` 정책도 명시적으로 true로 설정해야 한다. 기본 상속으로 켜지지 않는다. `sharing=false`도 차단한다. 이 작업에서 배포 설정이나 실제 운영 정책은 활성화하지 않았다.

## 운영자 흐름

접근 관리의 **공개 범위별 발행** 또는 `/?audiences=1&space=<space>`에서 실행한다. 일반 인간 OIDC/CSRF가 필요하다. UI 버튼은 권한을 부여하지 않는다.

1. 현재 정본 문서 ID/버전, 독자 유형, 최대 7일의 기한, 공개 제목·본문을 입력해 미리보기 저장. 게스트는 email이 아닌 설정된 IdP의 정확한 subject를 지정한다.
2. 문구·대상 조직/issuer/subject·기한·원본 ID/해시·투영 해시를 확인한다. 입력/정책/현재 정본이 바뀌면 새 미리보기가 필요하다.
3. 각 원본 등록자가 **원본 책임 확인**, 독립된 소유 조직 Owner가 **Owner 공개 권한 승인**을 한다. 등록 기록과 실제 공개 권한 승인은 별개다.
4. 현재 지정된 독립 검토자가 **독립 검토 승인**, 현재 발행 권한자가 **별도 발행**한다. 최소 승인 수와 유형별 제한을 적용한다.
5. 게스트만 **초대 링크 발급**에서 256비트 난수 링크를 한 번 받는다. 평문 토큰은 DB·일반 운영자 DTO·로그에 저장하지 않는다. URL fragment를 브라우저가 초기 렌더 시 제거한다. 이메일/외부 메시지는 보내지 않는다.
6. **폐기** 또는 **ID로 폐기**는 원본 철회·만료·기능 비활성 후에도 가능하다. 재시도 발행은 같은 레코드에서 멱등이며 새 정본 버전을 만들지 않는다.

## API와 신원

- `POST /api/v1/audiences`: `{pageId,version,mode,title,text,expiresAt,guestSubject?}`. 엄격한 입력 스키마, 최대 제목 200자/본문 20,000자/계보 페이지·원본 각각 100개.
- `GET /api/v1/audiences`, `GET /api/v1/audiences/:id`: 현재 접근 가능한 운영 미리보기와 상태. 작성자·원본 등록자·현재 공유 관리자·자격 있는 검토자 중 전체 계보 열람이 허용된 사람만 운영 DTO를 볼 수 있다.
- `POST /api/v1/audiences/:id/{disclose|authorize-disclosure|review|publish}`: `{hash}`.
- `POST /api/v1/audiences/:id/revoke`: `{}`. `POST .../invitation`: `{}`; 비밀 토큰은 발급 응답에서만 제공한다.
- `GET /api/v1/audience-view/:workspace/:id`: `{title,text,mode,expiresAt}`. query/raw/attachment/export/redirect/descendants 우회 경로는 없다. `private, no-store`, `no-referrer` 응답이다.
- `POST /api/v1/audience-login/:workspace/:id`: `{token}`, 정확한 APP_ORIGIN Origin 및 JSON이 필요하다. 승인된 IdP authorization URL과 별도 HttpOnly login cookie를 반환한다. 초대는 아직 소비하지 않는다. OIDC 교환 중에도 서버가 교환 기록을 철회할 수 있으며, 최종 트랜잭션에서 이 기록이 남아 있어야 세션을 만든다.
- `GET /auth/audience/callback`: IdP 등록이 필요한 고정 APP_ORIGIN callback. 정확한 subject·서명·nonce/state/PKCE·UserInfo·현재 소스/Owner/검토/정책을 재검사한 뒤 초대 소비와 게스트 세션 생성을 한 트랜잭션으로 수행한다.
- `POST /api/v1/audience-logout/:workspace/:id`: 정확한 Origin에서 해당 게스트 세션만 종료한다. 일반 앱 세션은 변경하지 않는다.

일반 `/auth/login`은 회사 앱용이며 외부 게스트 진입점이 아니다. 게스트의 `akh_audience_session`은 일반 `/me`, 검색, 사용자·공간·원본 API 및 일반 logout에서 인식하지 않는다. 반대로 같은 인간의 일반 인증 Context도 정확한 발행 ID에 묶인 게스트 세션을 대신할 수 없다. Guest OIDC는 generic group-role/personal-space bootstrap을 호출하지 않는다. 설정된 단일 issuer의 외부 subject만 지원하며 임의 issuer는 받지 않는다. IdP는 전용 callback을 승인해야 한다. 미설정 provider endpoint·서명/신원 실패를 성공으로 바꾸거나 seed membership으로 대체하지 않는다.

한 발행본의 동시 로그인 시도는 최대 4건이며 저장된 활성 게스트 자격증명은 공간당 1,000건으로 제한한다. 만료된 자격증명은 예약 작업이 1분마다 최대 500건씩 정리한다. 개인과 분리된 로그인 state는 최대 5분, 게스트 세션은 최대 15분이며 IdP 토큰·발행 기한보다 길지 않다. 현재 UserInfo 실패·비활성 principal·DB 세션 만료·초대 회전·발행 폐기는 다음 읽기를 차단한다. 세션 종료/만료 후 운영자의 새 초대 발급이 필요하다. 이미 반출된 평문·스크린샷의 완전 회수는 불가능하다.

## 현재 권한과 수명주기

모든 투영 출력과 발행은 원본·이전 입력 계보·관련 페이지·부모 계보·현재 ACL·source export revision·공간/기능 정책·작성자/책임 확인자/Owner/검토자의 현재 자격·현재 정본 버전을 다시 확인한다. 익명 공개 상태 작성은 최종 OIDC 인증 검증이 성공한 뒤 세션과 전체 공개 상한을 확인하는 최종 트랜잭션에서 이뤄진다. 읽기도 네트워크 재검사 뒤 마지막 트랜잭션에서 현재 세션과 계보를 확인한다. 네트워크 대기 중 원본 철회가 커밋돼도 이전 투영을 출력하지 않는다. 원본 철회와 경쟁하는 읽기는 마지막 트랜잭션에서 선형화된다.

migration 159 `workflow_audience_publications`와 160 `workflow_audience_sessions`는 내용/계보 그래프에 포함되는 정확한 frozen-schema 레코드다. metadata-only 면제나 공간 전체 삭제 금지는 만들지 않는다. 보존 미리보기는 본문·subject·토큰·provider credential을 가져오지 않고 계보와 private payload 해시만 사용한다. 공개 기록은 원본/발행 버전의 참조를 보존하며 기한 만료가 내용 삭제를 뜻하지 않는다. 별도 기간 기반 투영 자동 purge 정책은 없다. 원본/공간의 승인된 삭제·법적 보존·서명 복구 replay 경로가 이 기록에도 적용되고 credential JSON을 정제한다. 새 미분류 열은 보존 및 삭제 검사를 실패시킨다. 복구는 과거 게스트 자격증명과 미소비 초대 해시를 제거한다. 161번 migration과 디렉터리 이벤트 경로가 사용 중 자격증명 철회를 연결한다. 삭제된 계보의 재발행/게스트 생성은 현재 상한/fence에서 차단한다.

기존 source-sync·실시간 편집·예약 발행과 별도 정본 writer를 만들지 않는다. Task 13/14의 통합에서는 공통 transaction/mutation gate/authority를 우회하지 않는 것과 정본 정책 변경 시 stale 처리를 회귀 확인해야 한다. 추가 Pod/queue/DB는 없다. 현재 구현은 보수적인 전체 상태/계보 검사이므로 대규모 읽기 부하의 운영 성능은 미검증이다.

## 실제 검증과 남은 조건

PostgreSQL UUID 격리 runner, native Node HTTP, 합성 OIDC issuer/JWKS와 실제 openid-client 코드 교환, 실제 React 및 브라우저를 사용한다. 사내 IdP·운영 DNS/TLS·법무/보안 검토·실제 사용자 정책·부하/장애 운영 인수는 미실행이며 feature 활성화 승인은 포함하지 않는다. 원본 소유권 범위 확장이나 자동 정제 의미 품질을 완료로 표시하지 않는다. 명령·결과는 인계와 PR 화면 기록을 따른다.

최종 코드의 Bun 표준 및 격리 PostgreSQL 시험, Chrome 데스크톱과 모바일의 실제 안내 화면을 확인했다. [화면과 실행 명령](pr-assets/controlled-audiences/README.md)
