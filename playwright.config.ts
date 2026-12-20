import { defineConfig, devices } from "@playwright/test";

import { ADMIN, API_URL, GAME_URL, WEB_URL } from "./e2e/env";

const LIVEKIT_KEY = "devkey";
const LIVEKIT_SECRET = "devsecretdevsecretdevsecretdevse";

const env = {
  // Always a dedicated test database, so an exported DATABASE_URL can never point tests at real data.
  DATABASE_URL: `${process.env.TEST_DATABASE_SERVER ?? "postgresql://postgres:postgres@127.0.0.1:15432"}/poker_e2e`,
  API_INTERNAL_BASE_URL: API_URL,
  GAME_INTERNAL_BASE_URL: GAME_URL,
  API_PORT: new URL(API_URL).port,
  GAME_PORT: new URL(GAME_URL).port,
  GUEST_ACCOUNTS_DEFAULT_MODE: "all",
  ROOM_CREATION_ADMIN_ONLY: "false",
  ROOM_CREATION_ADMIN_USERNAME: ADMIN.username,
  ROOM_CREATION_ADMIN_PASSWORD: ADMIN.password,
  HOUSE_RULES_CONFIG_PATH: `${process.cwd()}/e2e/house-rules.json`,
  LIVEKIT_INTERNAL_BASE_URL: "http://127.0.0.1:17890",
  LIVEKIT_API_KEY: LIVEKIT_KEY,
  LIVEKIT_API_SECRET: LIVEKIT_SECRET,
  NODE_ENV: "production",
};

const server = (command: string, url: string, timeout = 60_000) => ({
  command,
  url,
  env,
  timeout,
  reuseExistingServer: !process.env.CI,
  stdout: "ignore" as const,
});

const chromium = {
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
};

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 4,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  // Far from the server's time zone, so a page that shows server time fails with a React mismatch error.
  use: { timezoneId: "Asia/Tokyo", baseURL: WEB_URL, actionTimeout: 10_000, trace: "on-first-retry", screenshot: "only-on-failure" },
  projects: [
    { name: "desktop-chrome", use: { ...devices["Desktop Chrome"], ...chromium } },
    { name: "android-chrome", use: { ...devices["Pixel 7"], ...chromium } },
    // Test machines draw Safari's pages without a graphics card, which takes seconds at the phone's full resolution and motion.
    // The first page after a cold start can still take over 10 seconds.
    { name: "iphone-safari", use: { ...devices["iPhone 15"], deviceScaleFactor: 1, actionTimeout: 25_000, contextOptions: { reducedMotion: "reduce" } } },
  ],
  webServer: [
    server("(cd packages/db && node_modules/.bin/prisma db push --skip-generate) && cd apps/api && node_modules/.bin/tsx src/index.ts", `${API_URL}/health`),
    // Waits for the API, which creates the tables both services use.
    server(`until curl -sf ${API_URL}/health; do sleep 0.5; done; cd apps/game && node_modules/.bin/tsx src/index.ts`, `${GAME_URL}/health`),
    server(`cd apps/web && node_modules/.bin/next build && node_modules/.bin/next start -p ${new URL(WEB_URL).port}`, `${WEB_URL}/poker.svg`, 240_000),
  ],
});
