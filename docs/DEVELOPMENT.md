# 개발환경과 PR 검증

앱은 합성 자료와 브라우저 localStorage를 사용하는 로컬 데모다. 기본 개발·테스트에는 모델 키, Docker, Python, DB가 필요 없다. 아래 절차는 제품 기능의 운영 수용 기준 통과를 뜻하지 않는다.

## 처음 시작하기

Bun 1.4.5를 사용한다. 버전은 `.bun-version`, 의존성은 `bun.lock`에 고정한다.

```bash
git clone https://github.com/wontaeJeong/agent-knowledge-hub.git
cd agent-knowledge-hub
bun --version
bun install --frozen-lockfile
bun run doctor
bun run check
bun run dev
```

macOS, Linux, Windows에서 같은 명령을 사용한다. 의존성을 바꾸면 `package.json`과 `bun.lock`을 함께 검토한다. 개발 서버의 기본 포트는 5173이다. 로컬 접속만 허용하려면 `bun run dev --host 127.0.0.1`, 사용할 포트를 지정하려면 `bun run dev --port 5174 --strictPort`를 사용한다.

## 병렬 워크트리

Codex·OpenCode에서 기본 `main`을 기준으로 격리 워크트리를 만든 뒤 해당 디렉터리에서 작업한다. [mise](https://mise.jdx.dev/lang/bun.html#version-files)를 사용하는 경우 저장소의 설정을 검토한 뒤 `mise trust`, `mise install`, `mise run bootstrap`을 실행한다. `mise exec -- bun run check`처럼 실행하면 에이전트 셸에서도 같은 Bun을 선택한다. 위의 직접 Bun 설치 절차도 사용할 수 있다.

각 워크트리에서 잠금 파일로 `node_modules`를 설치한다. Bun 다운로드 캐시는 공유할 수 있다. 개발 서버는 `bun run dev --host 127.0.0.1 --port 0`으로 빈 포트를 할당받고 출력된 주소로 접속한다. 여러 에이전트의 워크트리를 터미널에서 조회할 때는 [Worktrunk](https://worktrunk.dev/)의 `wt list` 또는 `git worktree list`를 쓸 수 있다. 경로가 사라진 등록은 `git worktree prune --dry-run --verbose`로 확인한다.

Python은 [요구사항 생성](requirements/README.md)과 데모 포장에만 쓰인다. `.python-version`은 이 작업의 실행 버전을 고정한다. 빌드와 커밋 뒤 `uv run --no-project scripts/package-release.py`를 실행하면 워크트리의 `release/`에 저장한다. 인자로 별도 출력 경로를 지정할 수 있다.

## 자주 쓰는 명령

| 명령 | 용도 |
| --- | --- |
| `bun run doctor` | 고정 Bun 버전와 개발 의존성 존재 확인. 비밀값을 출력하지 않으며 잠금 파일 동기화 검사를 대신하지 않음 |
| `bun run check` | 진단 → 도메인/도구 테스트 → 251개 요구사항 연결 → 서버 타입검사 → 타입검사/빌드 → HTTP smoke. PR 매트릭스와 동일 |
| `bun run test:server` | 폐기 가능한 PostgreSQL 시험 DB로 서버 회귀 실행. 전체 회귀용 PostgreSQL 17 클라이언트를 포함한 Compose 실행법과 호스트 편입 시험 명령은 [서버 가이드](SERVER_FOUNDATION.md) 참조 |
| `bun run test` | 전체 도메인 및 HTTP/개발 도구 회귀. 모델 호출은 로컬 가짜 공급자로 검사 |
| `bun run test:watch` | src 테스트 변경 감시 |
| `bun test ./src/domain/wiki.test.ts` | 특정 도메인 테스트만 실행 |
| `bun test ./scripts/model-api.test.mjs` | 특정 HTTP 계약만 실행 |
| `bun run typecheck` | TypeScript 프로젝트 검사만 실행 |
| `bun run build` | 타입검사와 프로덕션 형식의 정적 빌드 (`dist/`) |
| `bun run test:browser` | Playwright로 실제 Chromium에서 공개 화면에서 합성 데모·조직 로그인 진입 확인 |
| `bun run test:smoke` | 기존 빌드를 로컬 데모 서버로 띄워 검사 후 성공/실패 모두 서버 종료 |
| `bun run test:smoke http://127.0.0.1:8080` | 이미 떠 있는 정적 서버 검사. 서버를 종료하지 않음 |
| `bun run preview` | 빌드된 정적 파일 확인 (모델 중계 없음) |
| `bun run demo` | 빌드된 데모와 선택적 모델 중계. 소스 체크아웃에서는 먼저 build 필요 |

Smoke는 HTML 앱 루트, 연결된 JS/CSS/브랜드 파일의 상태·MIME·비어 있지 않은 본문, 없는 파일의 404를 검사한다. 기본은 빈 포트를 선택한다. `AGENT_KNOWLEDGE_HUB_DEMO_PORT`를 지정하면 해당 포트를 사용하며 다른 서버가 점유하면 실패한다. 브라우저에서 JavaScript를 실행하거나 화면·접근성·실제 모델 의미 품질을 검사하지는 않는다. 도구 테스트 파일을 추가하면 `package.json`의 `test` 명령에도 등록한다.

모델 없이 개발할 때 `.env`를 만들 필요 없다. 실제 모델 설정은 [.env.example](../.env.example)과 [MODEL_SETUP.md](MODEL_SETUP.md)를 따른다. 모델은 `bun run build` 후 `bun run demo`에서 연결한다. 키는 서버 환경에만 두고 `VITE_`에 넣지 않는다. `.env`와 로컬 에이전트 상태는 Git 및 Docker 빌드 컨텍스트에서 제외한다.

## Chromium 회귀

`bun run build` 후 `bunx --bun --no-install playwright install chromium`, `bun run test:browser`를 실행한다. 테스트는 1440×900과 390×844에서 실행한다. 테스트마다 새 브라우저 컨텍스트를 사용하며, 실행마다 서버 포트와 `test-results/` 하위 결과 경로를 따로 할당한다. 빌드는 워크트리별 `dist/`에 한 번 생성한 뒤 같은 워크트리에서 두 브라우저 실행이 읽을 수 있다.

## Docker로 동일 정적 데모 확인

Docker Engine/Desktop와 Compose v2 이상이 별도로 필요하다. 기본 포트는 loopback의 8080이다.

```bash
docker compose up --build --wait --wait-timeout 90
bun run test:smoke http://127.0.0.1:8080
docker compose down
```

병렬 실행에는 각각 다른 `docker compose -p <프로젝트명>`을 선택한다. 포트 변경은 `AGENT_KNOWLEDGE_HUB_HTTP_PORT` 환경변수로 한다 (예: Bash `AGENT_KNOWLEDGE_HUB_HTTP_PORT=18080 docker compose up --build --wait`; PowerShell `$env:AGENT_KNOWLEDGE_HUB_HTTP_PORT='18080'`). 로컬 데모 포트 변수와 별개다. CI는 고유 Compose 프로젝트와 자동 할당 포트(`0`)로 다른 실행과 격리하며 항상 정리한다. 컨테이너는 Bun 정적 서버이며 모델 중계/DB/인증을 포함하지 않는다.

## PR CI와 CD의 경계

작은 기능 단위 PR, 머지 조건, 발견한 실수의 기록과 후속 조치는 [PR 운영과 실수 기록](PR_WORKFLOW.md)을 따른다. 작업 중에도 독립적으로 검토 가능한 단위가 준비되면 PR을 올린다.

`.github/workflows/ci.yml`은 PR, main push, merge queue, 수동 실행에서 다음을 수행한다.

1. Ubuntu, macOS, Windows의 Bun 1.4.5에서 `bun install --frozen-lockfile`와 `bun run check`. macOS와 Windows에서는 네이티브 PostgreSQL 17과 Bun 워커로 자료 편입 서비스도 검사한다.
2. Ubuntu에서 실제 Docker 이미지 빌드 → health 대기 → 같은 HTTP smoke → 컨테이너 정리.
3. Ubuntu의 Playwright에서 데스크톱·모바일 브라우저 회귀를 통과한 다음 검증된 `dist/`를 7일 보관하는 `static-demo-<commit>` artifact로 제공. Actions 실행 화면에서 다운로드하고 압축을 푼 뒤 `bun run test:smoke <정적 서버 주소>`로 재확인할 수 있다. 모델 중계를 포함한 배포 패키지는 아니다.
4. 별도 PostgreSQL 17.6 합성 시험 서비스에서 서버 타입검사/통합 회귀. 모든 매트릭스·Docker·서버 회귀가 성공해야 마지막 `check`가 성공. 실패·취소·건너뜀은 통과로 처리하지 않는다. 기본 `bun run check`는 DB가 필요 없으며 DB 통합 시험은 별도 명령이다.

같은 PR의 새 실행은 이전 실행을 취소하며 PR 브랜치 push와 PR 이벤트의 중복 실행을 피한다. GitHub 토큰은 `contents: read`만 부여하고 checkout 자격증명은 남기지 않는다. 외부 PR에도 모델 키·배포 자격증명이 필요 없다. Actions는 검토 가능한 commit SHA로 고정한다. 이 설정은 GitHub.com hosted runner 기준이며 다른 서버/runner로 이식 시 Actions 버전과 artifact 호환성을 따로 확인한다.

**자동 운영 배포는 없다.** 운영 백엔드·배포 환경·승인/자격증명이 아직 없으므로 정적 artifact와 컨테이너 검증을 운영 CD 완료로 표현하지 않는다. 저장소 관리자는 main 보호 규칙/ruleset에서 `check`를 필수 검사로 지정해야 한다. 워크플로 파일만으로 머지를 강제로 차단하지 못한다. 이 작업은 저장소 보호 설정이나 자동 머지를 임의 변경하지 않는다. 운영 전 요구사항은 [K8S_RELEASE.md](K8S_RELEASE.md)를 따른다.

## 문제 해결

- 버전 불일치 시 `bun --version`과 `.bun-version`을 확인한다.
- 잠금 파일 불일치: PR의 `package.json`/lock 변경을 대조한다. 단순 설치 실패를 숨기려고 lock을 삭제하지 않는다.
- 네트워크/CA 오류: 승인 npm 미러·프록시·회사 CA를 Bun 레지스트리 설정으로 적용한다. TLS 검증을 끄거나 토큰을 저장소에 쓰지 않는다.
- `Packaged build not found`: Git 체크아웃에는 `demo-dist`가 없으므로 `bun run build`부터 실행한다.
- 포트 충돌: demo는 `AGENT_KNOWLEDGE_HUB_DEMO_PORT`, Compose는 `AGENT_KNOWLEDGE_HUB_HTTP_PORT`, 개발 서버는 `--port`를 사용한다.
- Docker health 실패: `docker compose logs`, `docker compose ps`로 조사하고 작업 후 `docker compose down`. 다른 작업의 프로젝트를 삭제하지 않는다.
- `bun run format`은 파일을 실제 변경한다. 기존 앱 파일 네 곳에 Prettier 부채가 있어 전체 포맷을 CI 게이트로 추가하지 않았다. 기능 작업과 무관한 대량 포맷은 별도 PR로 분리한다.
