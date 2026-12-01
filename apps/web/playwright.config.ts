import { defineConfig, devices } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env.DATABASE_URL;

const defaultE2eDataDir = join(tmpdir(), "agentforge-playwright-data");

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 1,
  use: {
    baseURL: "http://127.0.0.1:3000",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm dev",
    url: "http://127.0.0.1:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      ...process.env,
      AGENTFORGE_RUNTIME: "stub",
      AGENTFORGE_DATA_DIR: process.env.AGENTFORGE_DATA_DIR || defaultE2eDataDir,
    },
  },
});
