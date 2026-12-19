import { defineConfig } from "vitest/config";

// Always a dedicated test database, so an exported DATABASE_URL can never point tests at real data.
const databaseUrl = `${process.env.TEST_DATABASE_SERVER ?? "postgresql://postgres:postgres@127.0.0.1:15432"}/poker_game_test`;
process.env.DATABASE_URL = databaseUrl;

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: databaseUrl,
      GUEST_ACCOUNTS_DEFAULT_MODE: "off",
      LIVEKIT_API_KEY: "devkey",
      LIVEKIT_API_SECRET: "devsecretdevsecretdevsecretdevse",
      ROOM_CREATION_ADMIN_ONLY: "false",
      ROOM_CREATION_ADMIN_USERNAME: "siteadmin",
      ROOM_CREATION_ADMIN_PASSWORD: "site-admin-password",
    },
    globalSetup: "../../packages/db/test/push-schema.ts",
    testTimeout: 20_000,
  },
});
