# 공동 초안 브라우저 검증

Chrome 158.0.8127.107과 Bun 1.4.5, PostgreSQL 16을 사용했다. 두 격리 브라우저 세션은 합성 팀 문서의 실제 React 앱, OIDC UserInfo 및 HTTP API에 접속했다.

| 뷰포트 | 작성자 | 동시 참여자 |
| --- | --- | --- |
| 1440×1000 | [화면](shared-1440-editor.png) | [화면](shared-1440-peer.png) |
| 390×1000 | [화면](shared-390-editor.png) | [화면](shared-390-peer.png) |

동시 입력의 양방향 반영과 DB 저장 확인, 본문을 빈 값으로 저장한 뒤 재입력, 오프라인 상태에서 본문 숨김과 재연결, 새로고침 이후 복구, 원본 ACL 철회 이후 접근 차단을 확인했다. 두 공동 작성자의 독립 승인 요청은 거부되고 세 번째 사람이 발행했다. 두 크기에서 페이지 가로 넘침을 검사했다.

```sh
bun run build
AKH_REALTIME_SCREENSHOT_DIR="$PWD/docs/pr-assets/realtime-editing" \
AKH_PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
bun run test:server server/workflows/realtime/http.test.ts
```

실행 전에 테스트용 PostgreSQL 연결을 설정한다. 실행기가 파일별 전용 데이터베이스를 만들고 제거한다.
