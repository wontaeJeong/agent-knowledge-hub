"""Package committed source, an offline runnable build, icon pack and Git history."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import zipfile

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / "release"
out.mkdir(parents=True, exist_ok=True)

def git(*args):
    return subprocess.check_output(["git", "-C", str(root), *args]).decode().strip()

if git("status", "--porcelain"):
    raise SystemExit("Commit the reviewed source before packaging.")
if not (root / "dist/index.html").is_file():
    raise SystemExit("Run bun run build first.")
bundle = out / "agent-knowledge-hub.bundle"
available_main_refs = git("for-each-ref", "--format=%(refname)", "refs/heads/main", "refs/remotes/origin/main").splitlines()
main_refs = [ref for ref in ("refs/heads/main", "refs/remotes/origin/main") if ref in available_main_refs]
bundle_refs = ["HEAD", *main_refs[:1]]
subprocess.run(["git", "-C", str(root), "bundle", "create", str(bundle), *bundle_refs], check=True)
subprocess.run(["git", "-C", str(root), "bundle", "verify", str(bundle)], check=True)
icons = out / "agent-knowledge-hub-brand-kit.zip"
with zipfile.ZipFile(icons, "w", zipfile.ZIP_DEFLATED) as z:
    for p in sorted((root / "brand-kit").rglob("*")):
        if p.is_file():
            z.write(p, str(p.relative_to(root)))
entries = {}
for name in git("ls-files").splitlines():
    entries[f"agent-knowledge-hub/{name}"] = (root / name).read_bytes()
for p in sorted((root / "dist").rglob("*")):
    if p.is_file():
        entries[f"agent-knowledge-hub/demo-dist/{p.relative_to(root / 'dist')}"] = p.read_bytes()
entries[bundle.name] = bundle.read_bytes()
entries["START_HERE.md"] = """# agent-knowledge-hub 0.2 실행 데모

소스·빌드본·Git 이력·아이콘 팩·기준 239개와 핵심 순환 12개 요구사항을 포함합니다.

## 바로 실행

Bun 1.4.5에서:

```bash
cd agent-knowledge-hub
bun run demo
```

http://127.0.0.1:8080/#/compile 을 엽니다. 패키지는 의존성 설치 없이 실행됩니다.

원본 등록 → 선택 자료 편입 → 변경 집합 승인 → 전체 발행 → 질문 → 답변 재편입 → Weekly 점검을 시연하세요. 오프라인 모드는 구조 기반 편입·발행본 발췌·명시 사실 검사입니다. 실제 모델 연결은 .env.example과 docs/MODEL_SETUP.md를 따릅니다. 모델을 설정하지 않으면 호출하지 않습니다.

## Git 소스에서 개발

```bash
git clone agent-knowledge-hub.bundle agent-knowledge-hub-from-git
cd agent-knowledge-hub-from-git
bun install --frozen-lockfile
bun run dev
```

Git 번들은 패키지를 생성한 커밋과 접근 가능한 main 이력을 보존합니다. 원격 푸시 상태와는 별개입니다. 소스에서 모델 연결로 실행하려면 bun run build 후 bun run demo를 사용하세요.

## 지침과 요구사항

- README.md, docs/DEMO.md: 실행과 시연
- docs/LLM_WIKI_CORE.md: 카파시 원전과의 관계 및 구현 범위
- AGENTS.md, CLAUDE.md: 앱 개발 에이전트 지침
- wiki/SCHEMA.md: 업무 지식 유지관리 에이전트 규칙
- docs/AGENT_INTERFACE.md: 향후 MCP 도구와 호출 정책
- docs/ROADMAP.md, docs/requirements/: 전체 기준과 이행표
- docs/UI_INTEGRATION.md: agent-admission-gate 재사용 경계
- brand-kit/: 원본·PNG·가이드·파일 해시를 포함한 전체 에셋 팩 (중첩 ZIP 없음)

현재는 합성 데이터와 로컬 저장소 데모입니다. 실제 사내 모델 품질·SSO·서버 ACL·지속 DB·MCP·무인 일정·운영 복구는 미검증 또는 미구현이며 로드맵에 남겨두었습니다. Gate 소스 자체를 복사한 것은 아니며 UI 교체 경계를 제공합니다.
""".encode()
manifest = {
    "name": "agent-knowledge-hub", "version": "0.2.0-demo", "date": "2026-10-29",
    "commit": git("rev-parse", "HEAD"), "branch": git("branch", "--show-current"),
    "requirements": 251, "domain_tests": 28, "model_contract_tests": 5,
    "demo_only": True,
    "files": [{"path": name, "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
              for name, content in sorted(entries.items())],
}
entries["MANIFEST.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
archive = out / "agent-knowledge-hub-demo-kit.zip"
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
    for name, content in sorted(entries.items()):
        z.writestr(name, content)
with zipfile.ZipFile(archive) as z:
    assert z.testzip() is None
    for item in manifest["files"]:
        assert hashlib.sha256(z.read(item["path"])).hexdigest() == item["sha256"]
print(json.dumps({"archive": str(archive), "bytes": archive.stat().st_size, "commit": manifest["commit"], "files": len(entries)}))
