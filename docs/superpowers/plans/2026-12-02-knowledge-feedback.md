# 업무 지식 환류와 첫 행동 구현 계획

**실행** 현재 세션에서 executing-plans로 아래 순서대로 진행한다. 기준은 299c5e470aa33c0fc3580a5338ade38ef063126b이다. 기존 PR #80, #81, #84는 질문·검색 결과와 화면 로딩에 인접해 매 브랜치 시작 시 재확인한다.

|순서|현재 운영 경로와 격차|인수와 검증|상태 / 다음 작업|
|---|---|---|---|
|1|questions/feedback의 고정 버전 신고와 배정 후보 조회|PostgreSQL에서 두 담당자의 인수 경쟁, 사유 기각, 수정 제안 연결, 실제 발행 재전달, 신고자의 권한별 결과 열기. 웹 재검토함 확인|MERGED · [#95](https://github.com/wontaeJeong/agent-knowledge-hub/pull/95) · 15319c47e2527d295b9dbebae9d4e6f8d6bf2dfb · CI 및 PostgreSQL 72건 통과|
|2|convenience/SearchPage의 빈 결과|성공한 0건에만 요청. 공유 문구·팀 명시 확인, 기존 문서 연결·신규 발행으로 답하기. 개인 검색어 비전송, 타 팀 제한, 신청자 결과 시험|MERGED · [#105](https://github.com/wontaeJeong/agent-knowledge-hub/pull/105) · b11ca85c40360409f77d6fc67d83d5ec27cc9bc7 · Bun 표준 검사, PostgreSQL 119건, 운영 UI·CI 통과|
|3|agents/service의 결과 보고와 자격증명|REST 및 MCP에서 기존 호출, 보고 전용, 읽기 전용 거절, 사용 버전 0개 및 선택한 문서 요청의 원자적 재시도 시험|MERGED · [#109](https://github.com/wontaeJeong/agent-knowledge-hub/pull/109) · 07a25c021c0ddebab6b9f0fc1712de0845defe08 · Bun 및 PostgreSQL 147건, 실제 REST·MCP·CI 통과|
|4|imports/parser의 파일 내부 중복과 정리 대상|사용자·출처·이전 처리 이력 기준으로 ID 및 TXT를 비교. 신규·수정·처리됨·중복 의심과 선택 처리, 동일 문장 다른 작성자·누락·재업로드 시험|MERGED · [#111](https://github.com/wontaeJeong/agent-knowledge-hub/pull/111) · 02624daa1659ab2d33b3f190e37ee6c0b9f0d9ba · PostgreSQL·파서 40건, 2만 행, UI·CI 통과|
|5|workflows의 원본 정정, agent_outcomes와 collaboration 알림|중요 정정 발행과 정확한 사용 버전 연결. 단순 열람·다른 버전·권한 철회 제외, 재전달 중복 방지, 확인 대기·완료 조회 시험|MERGED · [#112](https://github.com/wontaeJeong/agent-knowledge-hub/pull/112) · dee8c47c132fba441890b1cbe118ec6e58096394 · PostgreSQL 110건, CI·운영 웹 확인|
|6|convenience/home의 개인 활동과 작업함|온전한 빈 활동 응답과 현재 권한에서 다음 행동 선택. 부분 실패·로딩·권한 부족·기존 활동을 구별하고 1440/390px에서 도착 화면 확인|구현·독립 리뷰 후 검증 / PostgreSQL·운영 홈에서 검색 및 자료 입력 도착 검증|

각 기능의 기존 테스트와 운영 호출 경로를 확인하고 부족한 인수 테스트 실패를 먼저 기록한다. 구현 후 독립 리뷰, 지적 수정, npm run check 및 관련 PostgreSQL 통합 시험, 화면 증거, 최종 HEAD CI 순서로 확인한다. PR과 병합 SHA는 GitHub의 MERGED 상태 및 origin/main 반영을 확인한 뒤 기록한다. 마지막 main에서 2·3의 문서 요청과 1·5의 버전·권한 경계를 함께 확인한다.

Query 결과와 업무 피드백을 검토·발행된 지식으로 다시 연결한다. 신고·보고는 주장으로 보존하고 정정은 독립 검토를 거쳐 발행한다. 검색이나 신고로 원본의 독자 범위를 확대하지 않는다. 업무 성과 개선은 별도 평가 대상이다.
