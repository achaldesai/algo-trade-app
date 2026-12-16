import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import express from "express";
import type { Pool } from "pg";
import type { AppContainer } from "../container";
import type { DatabaseManager } from "../db/DatabaseManager";

// Set before env.ts loads, so a local .env can't point the container at a live
// broker. UTC stands in for a server outside India, whose midnight isn't ours.
Object.assign(process.env, {
  BROKER_PROVIDER: "paper",
  PAPER_TRADING: "true",
  DATA_PROVIDER: "paper",
  DISCORD_WEBHOOK_URL: "",
  WEBHOOK_URL: "",
  ADMIN_API_KEY: "test-key",
  TZ: "UTC",
});

const LAST_NIGHT = new Date("2026-10-05T23:59:59+05:30");
const MIDNIGHT = new Date("2026-10-06T00:00:00+05:30");
const NOW = new Date("2026-10-06T02:00:00+05:30"); // still 5 October in UTC

describe('"Today" is the day in India', () => {
  let root: string;
  let db: DatabaseManager;
  let app: AppContainer;
  let server: Server;

  beforeEach(async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ist-today-"));
    const { DatabaseManager } = await import("../db/DatabaseManager");
    const { createContainer } = await import("../container");
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    app = createContainer(db);

    const http = express();
    http.locals.container = app;
    http.use("/paper", (await import("./paper")).default);
    http.use("/audit", (await import("./auditLogs")).default);
    server = http.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
    mock.timers.reset();
  });

  const get = async (url: string) => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { "X-Admin-API-Key": "test-key" } });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };

  it("in the paper console", async () => {
    const trade = (side: "BUY" | "SELL", quantity: number, price: number, executedAt: Date) =>
      app.portfolioService.recordExternalTrade("SYSTEM_DEFAULT", { id: "", symbol: "INFY", side, quantity, price, executedAt });
    await trade("BUY", 10, 100, new Date("2026-10-01T11:00:00+05:30"));
    await trade("SELL", 4, 90, LAST_NIGHT);
    await trade("SELL", 1, 80, MIDNIGHT);

    const { date, summary, trades } = await get("/paper/pnl");
    assert.equal(date, "2026-10-06");
    assert.deepEqual(trades.map((t: { quantity: number }) => t.quantity), [1]);
    assert.equal(summary.realizedPnL, -20);
  });

  it("in the audit log", async () => {
    const log = async (message: string, at: Date) => {
      mock.timers.setTime(at.getTime());
      await app.auditLogService.log("u", { eventType: "SYSTEM", category: "system", message, severity: "info" });
    };
    await log("last night", LAST_NIGHT);
    await log("today", MIDNIGHT);
    mock.timers.setTime(NOW.getTime());

    const { date, entries } = await get("/audit/today");
    assert.equal(date, "2026-10-06");
    assert.deepEqual(entries.map((e: { message: string }) => e.message), ["today"]);
  });

  it("in the Postgres audit log", async () => {
    const { PgAuditLogRepo } = await import("../db/postgres/PgAuditLogRepo");
    let params: unknown[] = [];
    const pool = { query: async (_sql: string, values: unknown[]) => { params = values; return { rows: [] }; } };
    await new PgAuditLogRepo(pool as unknown as Pool).getToday();
    const from = params.find((p) => typeof p === "string" && p.startsWith("2026") || p instanceof Date) as string | Date;
    assert.equal(new Date(from).toISOString(), MIDNIGHT.toISOString());
  });
});
