import { randomUUID } from "node:crypto";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/browser",
  outputDir: "test-results/browser-" + randomUUID(),
  reporter: "list",
  forbidOnly: Boolean(process.env.CI),
  use: { channel: "chromium", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    {
      name: "mobile",
      use: {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: "bun scripts/serve-web.mjs --host 127.0.0.1 --port 0 --strictPort",
    wait: {
      stdout:
        /agent-knowledge-hub static: http:\/\/127\.0\.0\.1:(?<akh_browser_port>\d+)\//,
    },
    reuseExistingServer: false,
  },
});
