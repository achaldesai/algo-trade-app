import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

// env.ts reads process.env once, on import, so set it first. Empty (not
// deleted) values also stop a local .env from supplying real credentials.
const storeRoot = mkdtempSync(path.join(os.tmpdir(), "lifecycle-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  PORT: "0",
  PORTFOLIO_BACKEND: "lmdb",
  PORTFOLIO_STORE: path.join(storeRoot, "store"),
  BROKER_PROVIDER: "zerodha",
  DATA_PROVIDER: "paper",
  PAPER_TRADING: "false",
  BROKER_API_KEY: "test-key",
  BROKER_API_SECRET: "",
  BROKER_ACCESS_TOKEN: "",
  BROKER_REQUEST_TOKEN: "",
  ZERODHA_ACCESS_TOKEN: "",
  ZERODHA_USER_ID: "",
  ZERODHA_PASSWORD: "",
  ZERODHA_TOTP_SECRET: "",
  DATABASE_URL: "",
  REDIS_URL: "",
  DISCORD_BOT_TOKEN: "",
  DISCORD_WEBHOOK_URL: "",
  WEBHOOK_URL: "",
  WATCHLIST: "",
});

describe("startApplication", () => {
  after(async () => {
    const { stopApplication } = await import("./lifecycle");
    await stopApplication();
    rmSync(storeRoot, { recursive: true, force: true });
  });

  it("refuses to start with an unauthenticated live broker", async () => {
    const { startApplication } = await import("./lifecycle");
    await assert.rejects(() => startApplication(), /Broker not authenticated for provider: zerodha/);
  });
});
