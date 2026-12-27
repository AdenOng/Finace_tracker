import { randomBytes } from "node:crypto";

import { defineConfig, devices } from "@playwright/test";

/**
 * Browser test of the production build against its own empty database. Needs `bun run build` first
 * and a PostgreSQL server in E2E_DATABASE_URL, whose "…_e2e" database is dropped and recreated.
 */
const databaseUrl = process.env.E2E_DATABASE_URL;
if (!databaseUrl)
  throw new Error(
    "Set E2E_DATABASE_URL, e.g. postgresql://user:password@localhost:5432/finfolio_e2e",
  );
if (!new URL(databaseUrl).pathname.endsWith("_e2e"))
  throw new Error(
    "E2E_DATABASE_URL is wiped on every run: use a database named …_e2e",
  );

const port = Number(process.env.E2E_PORT ?? 3219);
const baseURL = `http://localhost:${port}`;
process.env.E2E_SETUP_TOKEN ??= randomBytes(24).toString("hex");

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL,
    actionTimeout: 10_000,
    locale: "en-SG",
    timezoneId: "Asia/Singapore",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // E2E_CHANNEL=chrome uses the installed Chrome instead of Playwright's own download.
        channel: process.env.E2E_CHANNEL,
      },
    },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    url: `${baseURL}/api/health`,
    timeout: 60_000,
    reuseExistingServer: false,
    stdout: "pipe",
    // Every setting is given here, so nothing from a developer's .env reaches the test server.
    env: {
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      DATABASE_URL: databaseUrl,
      BETTER_AUTH_URL: baseURL,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      SETUP_TOKEN: process.env.E2E_SETUP_TOKEN,
      REQUIRE_TWO_FACTOR: "false",
      APP_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      DATA_PRESET: "sg",
      PRESET_FILE: "",
      // Nothing listens here: the flow must work without an AI provider.
      OPENCODE_URL: "http://127.0.0.1:9",
      OPENCODE_SERVER_USERNAME: "",
      OPENCODE_SERVER_PASSWORD: "",
      SMTP_URL: "",
      SMTP_FROM: "",
      UPLOAD_DIR: `${import.meta.dirname}/test-results/uploads`,
      BACKUP_DIR: `${import.meta.dirname}/test-results/backups`,
    },
  },
});
