import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const pinnedVersion = readFileSync(new URL("../.bun-version", import.meta.url), "utf8").trim();

export function diagnose({ bunVersion, dependenciesInstalled }) {
  const supported = bunVersion === pinnedVersion;
  const messages = [
    supported
      ? `PASS Bun ${bunVersion}`
      : `FAIL Bun ${pinnedVersion} 필요 (현재 ${bunVersion ?? "미설치"}).`,
    dependenciesInstalled
      ? "PASS 개발 의존성 설치됨 (잠금 파일 동기화는 bun install --frozen-lockfile로 확인)"
      : "FAIL 개발 의존성 없음: 저장소 루트에서 bun install --frozen-lockfile를 실행하세요.",
  ];
  return { ok: supported && dependenciesInstalled, messages };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const result = diagnose({
    bunVersion: process.versions.bun,
    dependenciesInstalled: ["react", "jsdom", "typescript"].every((name) =>
      existsSync(resolve("node_modules", name, "package.json")),
    ),
  });
  console.log(result.messages.join("\n"));
  console.log(
    "모델 키·Docker는 기본 개발/검증에 필요하지 않습니다. 전체 검사: bun run check",
  );
  process.exitCode = result.ok ? 0 : 1;
}
