# 공개 범위별 발행 브라우저 검증

Chrome 158.0.8127.107, Bun 1.4.5, PostgreSQL 16의 전용 테스트 데이터베이스에서 합성 문서를 사용했다. 실제 접근 관리에서 운영 화면으로 이동한 뒤 검토와 발행을 마친 합성 익명 투영을 열었다. 독립 방문자 세션에서 동일한 내용을 읽고 평문 본문에 이미지와 링크 요소가 생기지 않는 것을 확인했다. 두 뷰포트에서 가로 넘침을 검사했다.

| 뷰포트 | 운영 화면 | 방문자 화면 |
| --- | --- | --- |
| 1440×1000 | [화면](operator-1440.png) | [화면](visitor-1440.png) |
| 390×1000 | [화면](operator-390.png) | [화면](visitor-390.png) |

```sh
bun run build
AKH_AUDIENCE_SCREENSHOT_DIR="$PWD/docs/pr-assets/controlled-audiences" \
bun run test:server server/audiences/native.test.ts
```

실행 전 테스트용 PostgreSQL 연결을 설정한다. 같은 시험이 실제 HTTP로 기본 비활성, 회사 독자, 제한된 반환 필드와 폐기를 확인한다.
