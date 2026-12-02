# 2차 릴리즈 구현·검증 기록

[기준 커밋의 전반 점검과 우선순위·규모·로드맵](RELEASE_2_REVIEW.md)에서 제안한 22개 항목을 추적한다. 검증 범위는 저장소 합성 환경이다.

| 점검 항목 | 변경과 실제 검증 | PR |
|---|---|---|
| 01 운영 이미지 | 최종 서버 이미지에 필요한 런타임 파일을 포함하고 빈 DB 및 이전 스키마에서 마이그레이션·준비 응답·인증 읽기를 검사한다. | [83](https://github.com/wontaeJeong/agent-knowledge-hub/pull/83) |
| 02 검색 권한 | 마지막 세션 확인 후 현재 원본 계보와 교체 대상 권한으로 검색·페이지 경계를 한 번 산출한다. 철회와 삭제 차단도 검사한다. | [81](https://github.com/wontaeJeong/agent-knowledge-hub/pull/81) · [101](https://github.com/wontaeJeong/agent-knowledge-hub/pull/101) |
| 03 공개 독자 | 검토자 변경과 독자 선택을 분리하고 최종 승인 때 원본 범위와 독자 후보를 재확인한다. | [87](https://github.com/wontaeJeong/agent-knowledge-hub/pull/87) |
| 04 DB 계정 | 실행·마이그레이션·백업 역할과 기존 소유권 이관을 도입했다. 권한이 낮은 런타임의 발행·읽기 및 DDL 거절을 실행했다. | [90](https://github.com/wontaeJeong/agent-knowledge-hub/pull/90) |
| 05 승격·복구 | 배포 세대와 이미지 digest, 인증 canary, 복구 영수증과 최신 백업을 대조한다. 격리 DB에서 첨부·원장을 복구했다. | [100](https://github.com/wontaeJeong/agent-knowledge-hub/pull/100) · [106](https://github.com/wontaeJeong/agent-knowledge-hub/pull/106) |
| 06 인증 장애 | IdP·네트워크의 일시 장애에서 세션과 실행 권한을 보존하고 예약 재시도 순서를 보장한다. | [86](https://github.com/wontaeJeong/agent-knowledge-hub/pull/86) · [107](https://github.com/wontaeJeong/agent-knowledge-hub/pull/107) |
| 07 질문·점검 결과 | 질문의 고정 인용과 Lint 완료 결과를 화면에 보존한다. 결과와 맞지 않는 늦은 응답을 버린다. | [80](https://github.com/wontaeJeong/agent-knowledge-hub/pull/80) |
| 08 준비 상태·알림 | 준비 검사에서 통계 수집을 분리하고 PostgreSQL 중단·재시작 중 DB 외부 수신기에서 장애와 복구를 관찰했다. | [97](https://github.com/wontaeJeong/agent-knowledge-hub/pull/97) |
| 09 운영 의존성 · 14 개발환경 | 초기 Node 22.22.2·24.15.0 검사 후 최신 main의 Bun 1.4.5로 이관했다. Bun 잠금 파일의 전이 모듈 3개를 수정하고 운영 의존성 260개의 감사와 재현 설치를 CI에 연결했다. | [82](https://github.com/wontaeJeong/agent-knowledge-hub/pull/82) · [92](https://github.com/wontaeJeong/agent-knowledge-hub/pull/92) |
| 10 문서 읽기 비용 | 목록 요약과 권한이 있는 고정·현재 본문 조회를 분리했다. 조회별 SQL·p95와 실제 브라우저 요청을 측정했다. | [98](https://github.com/wontaeJeong/agent-knowledge-hub/pull/98) |
| 11 편입 충돌 | 입력 계보·대상 버전·권한 변경을 확인하고 무관한 편입이 완료 결과를 무효화하지 않도록 했다. | [89](https://github.com/wontaeJeong/agent-knowledge-hub/pull/89) |
| 12 업무 평가 | 세 대조 조건의 과제·예산과 판정자를 사전 등록하고 실험 해시·인용·판정 시각·후속 결과를 확인한다. 실패와 미실행은 전체 분모에 남긴다. | [93](https://github.com/wontaeJeong/agent-knowledge-hub/pull/93) |
| 13 화면별 장애 격리 | 문서 읽기와 모델·작업 패널을 독립적으로 불러오고 부가 API 장애 중 문서 접근을 확인했다. | [84](https://github.com/wontaeJeong/agent-knowledge-hub/pull/84) |
| 15 인수 근거 | 동일한 커밋·환경·수용 문구에 대한 승인 기록을 요구하고, 구현·시험·제약을 갖춘 근거만 부분 검증으로 집계한다. | [85](https://github.com/wontaeJeong/agent-knowledge-hub/pull/85) · [104](https://github.com/wontaeJeong/agent-knowledge-hub/pull/104) |
| 16 편집 왕복·중복 통합 | 첨부·표·코드·내부 링크·기여자를 두 번 왕복했다. 옛 문서와 고정 링크에서 권한 있는 통합 대상과 당시 사유를 확인한다. | [96](https://github.com/wontaeJeong/agent-knowledge-hub/pull/96) · [101](https://github.com/wontaeJeong/agent-knowledge-hub/pull/101) |
| 17 대화상자 접근성 | 네이티브 대화상자 열기, Tab, Esc와 호출 요소로의 포커스 복귀를 데스크톱·모바일 Chromium에서 검사했다. | [88](https://github.com/wontaeJeong/agent-knowledge-hub/pull/88) |
| 18 권위 판단 | 도메인 검토자가 규칙과 예외, 원본 판본별 등급을 정한다. 약한 반증과 당시 근거가 불확실한 문서에 대해 사람의 수정 사유·독립 검토를 요구한다. | [102](https://github.com/wontaeJeong/agent-knowledge-hub/pull/102) |
| 19 기준 버전 비교 | 검토 제안이 가리키는 vN의 본문을 현재 권한으로 조회하고 신규·빈 본문·권한 상실을 구분한다. | [91](https://github.com/wontaeJeong/agent-knowledge-hub/pull/91) |
| 20 업로드 입력 | 전송 중 새로 입력한 메모와 파일을 다음 제출까지 보존한다. 브라우저에서 다음 전송의 실제 바이트를 확인했다. | [94](https://github.com/wontaeJeong/agent-knowledge-hub/pull/94) |
| 21 확장 결정 | 기본·동시 피크·지속 부하에서 대기·p95·확정 쓰기를 계측했다. 실제 적체·복구 목표 위반이 확인될 때 worker·저장소 확장을 선택한다. | [99](https://github.com/wontaeJeong/agent-knowledge-hub/pull/99) |
| 22 다른 호스트 재사용 | 세 실제 macOS 개발 CLI의 합성 연결을 확인했다. Codex는 개인 쓰기·동기화·명시 공유 제안까지, Claude Code는 연결·초기 동기화, OpenCode는 도구 발견까지 확인했다. | [93](https://github.com/wontaeJeong/agent-knowledge-hub/pull/93) · [103](https://github.com/wontaeJeong/agent-knowledge-hub/pull/103) |

## 통합 검증에서 확인한 사용자 흐름

| 환경·조건 | 관찰 결과 |
|---|---|
| PostgreSQL, 제어 가능한 HTTP 모델 응답과 실제 Chrome | 작성·임시 저장 복구, 파일 제출과 비공개 자료 범위 안내, 독립 검토·발행, 검색·역링크·댓글 알림까지 순서대로 확인했다. 원본 권한 철회 후 상세는 404였고 검색과 역링크에서 사라졌다. 만료·비활성 세션은 모두 401을 반환했다. |
| 기존 main의 마이그레이션 150이 적용된 PostgreSQL 17.6 | 149·151·152를 추가한 뒤 148과 150의 원래 해시가 유지됐다. 같은 DB에 마이그레이션을 한 번 더 적용하고 전체 스키마 해시, 권한 있는 작성자의 고정 v1 전체 본문, 철회된 독자의 거절을 다시 검사했다. 피드백 이관·라우팅, 예약 발행, 근거 권위와 런타임 관련 회귀 5개 파일 33건도 통과했다. |
| Node 24와 2분 혼합 부하를 실행한 통합 후보 | 기본·피크·지속 실행에서 20·80·6,904건의 쓰기가 각각 DB에 확정됐다. 지속 실행에서 목록 p95는 38.6ms, 현재 문서 p95는 15.9ms였다. 운영 부하와 하드웨어는 별도로 측정해야 한다. |
| 실제 Chrome, 데스크톱 1440px·모바일 390px | 목록과 검색은 본문 없는 요약을 사용했다. 상세를 열 때 현재 본문, 버전 비교를 열 때 고정 판본을 각각 한 번 요청했다. 권위 정책·검토 사유·기존 판본의 근거 상태를 두 뷰포트에서 확인했다. |

브라우저 단계와 응답은 [실행 기록](ui-validation/2026-12-02-release-integration/journey.json)에서 확인할 수 있다. [입력 복구](ui-validation/2026-12-02-release-integration/390-recovery.png) · [댓글 알림 위치](ui-validation/2026-12-02-release-integration/390-comment.png) · [원본 권한 철회](ui-validation/2026-12-02-release-integration/390-source-withdrawn.png)

근거 정책과 검토 화면은 같은 합성 자료를 두 폭에서 열었다. [정책 1440px](ui-validation/2026-12-02-release-integration/policy-1440.png) · [정책 390px](ui-validation/2026-12-02-release-integration/policy-390.png) · [검토 1440px](ui-validation/2026-12-02-release-integration/review-1440.png) · [검토 390px](ui-validation/2026-12-02-release-integration/review-390.png)

혼합 부하의 표본 수, 대기, 응답 크기와 구간별 p95는 실행별 JSON에 남겼다. [기본](ui-validation/2026-12-02-release-integration/combined-capacity-sample.json) · [피크](ui-validation/2026-12-02-release-integration/combined-capacity-peak.json) · [지속](ui-validation/2026-12-02-release-integration/combined-capacity-soak.json)

릴리즈 근거 색인은 요구사항 251개 중 부분 근거가 있는 29개와 실제 운영 승인 0개를 구별한다. 22개 개선 항목과 요구사항 ID는 여러 항목이 서로 같은 수용 기준을 공유할 수 있다. [요구사항별 근거](requirements/operational-evidence.json)

## 최종 Bun 환경에서의 재검증

| 경로 | 실제 관찰 |
|---|---|
| 최종 서버 이미지와 권한 | 비루트·읽기 전용·네트워크 차단 환경에서 격리 파서를 실행했다. 최소 권한 계정을 사용해 신규 DB, v147 DB, 최신 main의 v150 DB를 각각 기동했다. 세 경우 모두 준비 응답 200, 익명 요청 401, 인증 요청 200이었다. |
| 강제 배포 실패와 복구 | 독립된 Ubuntu Kind 클러스터 세 곳에서 정상 배포 후 새 배포를 실패시켰다. 롤백 후 관찰된 세대 4, 준비된 복제본 1개, 기존 이미지 복귀를 확인했다. 세 곳 모두 Keycloak 로그인, 원본 권한, 승인·멱등 발행, 고정 인용, 질문 재편입과 Lint를 통과했다. [Kind 실행](https://github.com/wontaeJeong/agent-knowledge-hub/actions/runs/46879051916) |
| 동시 인증 | 원래 정상 사용자의 세션이 폐기되는 현상을 재현했다. 늦게 도착한 디렉터리 증명은 새 트랜잭션에서 다시 확인한다. 최종 Bun의 클러스터별 10개 세션에서 50건씩 총 150건의 읽기가 성공했다. p95는 446·391·508ms였다. [수정 전 진단](https://github.com/wontaeJeong/agent-knowledge-hub/actions/runs/46875598297) · [수정 후 실행](https://github.com/wontaeJeong/agent-knowledge-hub/actions/runs/46879051916) |
| 브라우저·호스트 | Bun 서버·Chrome·PostgreSQL 17.6에서 작성부터 철회까지의 12단계와 시험 실패 시 정리 회귀 4건이 통과했다. Bun UI 시험 585건, 1440px·390px 네트워크 조회와 세 실제 CLI의 연결 단계를 확인했다. [브라우저 실행](ui-validation/2026-12-02-release-integration/bun-journey.json) · [화면 요청](ui-validation/2026-12-02-release-integration/bun-browser-requests.txt) · [CLI 실행](ui-validation/2026-12-02-release-integration/bun-hosts.json) |
| 혼합 부하 | 로컬 PostgreSQL 16의 2분 동안 5,040건이 확정됐고 목록·현재 문서 p95는 63.5·24.4ms였다. 같은 Mac에서 포트 포워딩한 Docker PostgreSQL 17.6은 1,012건, 316.3·124.9ms였다. 두 환경 모두 단건 SQL 64개와 목록 9,266바이트를 유지했다. 호스트 자원을 공유한 합성 측정이므로 사이트 수용치는 사내 표본에서 정한다. [로컬 DB](ui-validation/2026-12-02-release-integration/bun-native-capacity-soak.json) · [컨테이너 DB](ui-validation/2026-12-02-release-integration/bun-capacity-soak.json) |

최신 main의 팀 문서 요청을 통합한 뒤 Bun UI 시험 590건과 관련 PostgreSQL 회귀 41건이 통과했다. 실제 브라우저에서 검색 결과 0건에서 팀 요청을 작성하고, 요청 목록을 열고, 답변의 고정 판본으로 이동했다. 1440px와 390px 모두 이동 뒤 늦게 도착한 목록을 폐기했다. [1440px](ui-validation/2026-12-02-release-integration/request-form-1440.png) · [390px](ui-validation/2026-12-02-release-integration/request-form-390.png) · [요청 기록](ui-validation/2026-12-02-release-integration/team-request-browser.txt)

Bun 클러스터의 PostgreSQL을 중지했다가 다시 시작했을 때 클러스터 외부 감시기가 HTTPS 수신기에 장애와 복구를 전달했다. 수신 시각 차이 4.24초는 이 실험의 알림 간격이다. [외부 수신 기록](https://github.com/wontaeJeong/agent-knowledge-hub/actions/runs/46879591301/job/143454777092)

## 운영 인수에서 확인할 조건

- 운영 팀은 사내 IdP·역할·네트워크·TLS와 실제 사이트의 배포 세대에서 복원 및 재개 시간, 백업 허용 손실 시간을 확인한다. 합성 훈련의 시간은 해당 작업 크기에 한정된다.
- 도메인 책임자는 승인한 자료·업무·모델·판정자와 예산을 정하고, 실제 후속 업무의 근거 지지·성공률·회귀·비용을 세 대조 조건에서 판정한다. [평가 계약](EVALUATION.md)
- 제품과 플랫폼 담당자는 실제 업무 분포의 피크·지속 부하, 물리 IME·스크린리더와 업무 호스트 버전별 재사용을 확인한다. [부하 결과](ui-validation/2026-12-02-capacity/README.md) · [호스트 결과](ui-validation/2026-12-02-agent-hosts/README.md)
