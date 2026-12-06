# 개별 삭제·이력 정리 화면 증거

## 2026-12-04 · DOMPurify 3.5.0 적용 후 재촬영

Bun 1.4.5로 빌드한 배포 파일을 macOS arm64의 Chrome 158.0.8127.107에서 다시 열었다. 임시 PostgreSQL 17.6 공간의 본인 종료 이력에 대해 키보드로 목록 열기, 체크박스 선택, 미리보기 실행, 별도 검토 요청으로 포커스 이동을 확인했다. 네 조건에서 목록과 미리보기 응답은 모두 HTTP 200이었으며 문서 너비가 뷰포트와 일치했다. 캡처는 요청 버튼을 누르기 전의 상태다. 새로 촬영한 네 PNG가 아래 기존 파일과 동일했다.

| 실제 화면 | 재촬영 PNG의 SHA-256 |
| --- | --- |
| [light 1440×1000](2026-12-04-light-1440.png) | `5e5d1f7ccfbbbacb92b4b3224c598fa77e5707727b6f21039eb8c0ed7cb45263` |
| [dark 1440×1000](2026-12-04-dark-1440.png) | `2b82700e84e8b92c39ab5d6942a395c581289335f12713613923cd6d2a4e9ccb` |
| [light 390×844](2026-12-04-light-390.png) | `d3bcce1959c62939ce9d55bfa99c676fe071a78a5b694e56adedac4a508d6aad` |
| [dark 390×844](2026-12-04-dark-390.png) | `e1e2724d29e114b6105f7b63a70c20cdaffef6cefb25c41bed7bae88416538f6` |

브라우저 소스 Git tree는 `35e6d8a8ec34cdccbaf778bbe918f103ec3abaea`, 서버 Git tree는 `79b154422f5dec8adc2d054f1a7c38508bf5e5e9`다. `package.json` SHA-256은 `c32fc1eb587e64b4fc254c901c49a5003ab145c9699577e04fc6ce1da2185e5e`, `bun.lock` SHA-256은 `868c6eb787194e18f843ca90cff31ccd0887ecc80b5204cc5750eb860fd6c63e`다. 배포 진입 파일 `dist/index.html` SHA-256은 `5bc185930d8f502d4ee7b6a68abd32ae614c0aaab6f0c869f20ccfe04e78cd05`다.

## 2026-12-04 · 최신 main 통합 화면

보존 기능 검토 커밋 `1b7e07c`과 신규 사용자 홈·검색 커밋 `a503024`를 통합한 운영 빌드에서 촬영했다. macOS arm64, Google Chrome 158.0.8127.107, Bun 1.4.5, PostgreSQL 17.6을 사용했다. 로컬 OIDC UserInfo fixture와 서버의 DB 세션·CSRF 검사를 거친 합성 공간 소유자가 본인 소유 종료 작업 한 건을 조회했다. 대상 DB는 이번 실행에서 생성한 UUID DB였으며 촬영 후 삭제했다.

| 화면 | 라이트 | 다크 |
| --- | --- | --- |
| 데스크톱 1440×1000 | [선택과 미리보기](2026-12-04-light-1440.png) | [선택과 미리보기](2026-12-04-dark-1440.png) |
| 모바일 390×844 | [선택과 미리보기](2026-12-04-light-390.png) | [선택과 미리보기](2026-12-04-dark-390.png) |

네 조건 모두 ‘자료 유형별 보존 정책’을 Enter로 열었다. 목록 조회 버튼에서 Tab으로 체크박스에 이동하고 Space로 선택한 뒤 Tab·Enter로 미리보기를 실행했다. 서버 목록 조회와 미리보기는 각각 HTTP 200이었으며 화면에 ‘선택 1건 · 삭제 가능 1건’이 표시됐다. 다음 Tab의 포커스가 ‘별도 검토 요청’에 있는 상태를 캡처했다. 문서 너비는 각 뷰포트와 일치했다. 캡처 과정의 최종 작업은 미리보기이며 검토 요청 전송·삭제는 별도 HTTP·도메인 시험에서 검증한다.

## 2026-11-17 · 이전 기준 브랜치 화면

2026-11-17, 실제 Chromium과 빌드된 운영 App의 `편집 · 협업 → 자료 유형별 보존 정책 → 개별 자료 삭제와 이력 정리` 화면이다. localhost 실제 서버·OIDC UserInfo fixture·DB 세션·CSRF·UUID별 disposable PostgreSQL DB를 사용했다. 합성 `fixture-owner`/`reviewer`/`editor`와 합성 종료 이력만 사용했으며 실제 사용자 자료·토큰은 없다.

- [1440×1100 선택·미리보기](desktop-1440.png)
- [390×1000 선택·미리보기](mobile-390.png)

현재 서버의 개별 ID·작성자, 체크박스 선택, 삭제 가능 미리보기, 독립 검토 요청을 실제 화면에서 확인했다. 모바일 `scrollWidth=390`, viewport 390으로 가로 넘침이 없었다. 앞선 브라우저 실행에서는 별도 reviewer 승인과 Owner 실행 완료까지 확인했으나, 최종 반복의 reviewer App bootstrap은 기준 브랜치의 알려진 인증 동시성 문제로 세션이 폐기됐다. 완료 화면 캡처를 최종 증거로 사용하지 않는다. 이 문제의 수정 PR 54와 조합한 전체 App 재인수는 별도다. 화면 캡처 자체를 전체 기능/운영 수용으로 표시하지 않는다.

브라우저 합성 fixture의 pool만 24로 구성했으며 운영 설정은 변경하지 않았다. pool 6의 순차 실제 OIDC/CSRF HTTP 삭제 흐름과 DB 효과는 `server/retention/granular-http.test.ts`, 서비스/보존/복구/CAS 회귀는 `server/retention/granular.test.ts`로 별도 통과했다. 실행 후 상위 영수증 수를 갱신하는 UI 회귀는 실제 React 상태 변화로 검증했다.
