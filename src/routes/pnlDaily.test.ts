import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import type { AppContainer } from "../container";
import type { DatabaseManager } from "../db/DatabaseManager";
import type { TradeSide } from "../types";

// Set before env.ts loads, so a local .env can't point the container at a live
// broker. UTC stands in for a server outside India, whose midnight isn't ours.
Object.assign(process.env, {
  BROKER_PROVIDER: "paper",
  PAPER_TRADING: "true",
  DATA_PROVIDER: "paper",
  DISCORD_WEBHOOK_URL: "",
  WEBHOOK_URL: "",
  TZ: "UTC",
});

const at = (istTime: string) => new Date(`${istTime}+05:30`);
const LAST_WEEK = at("2026-09-29T11:00:00");
const NOW = at("2026-10-06T11:00:00"); // a Tuesday

// Real container and real JWTs: the bugs were in what the route does with them.
describe("GET /api/pnl/daily", () => {
  let root: string;
  let db: DatabaseManager;
  let app: AppContainer;
  let server: Server;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pnl-daily-"));
    const { DatabaseManager } = await import("../db/DatabaseManager");
    const { createContainer } = await import("../container");
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    app = createContainer(db);
    alice = (await app.userRepo.createUser({ username: "alice", passwordHash: "x", role: "ADMIN" })).id;
    bob = (await app.userRepo.createUser({ username: "bob", passwordHash: "x", role: "USER" })).id;

    const http = express();
    http.locals.container = app;
    http.use("/api/pnl", (await import("./pnl")).default);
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

  const trade = (userId: string, side: TradeSide, quantity: number, price: number, executedAt: Date) =>
    app.portfolioService.recordExternalTrade(userId, { id: "", symbol: "INFY", side, quantity, price, executedAt });

  const daily = async (userId: string) => {
    const { getJwtSecret } = await import("../utils/jwtSecret");
    const token = jwt.sign({ userId, role: "USER" }, getJwtSecret());
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/pnl/daily`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };

  it("gives each user their own P&L, however close together they ask", async () => {
    await trade(alice, "BUY", 10, 100, NOW);
    await trade(bob, "BUY", 3, 100, NOW);
    app.marketDataService.updateTick({ symbol: "INFY", price: 90, volume: 1 });

    const [forAlice, forBob] = [await daily(alice), await daily(bob)];

    assert.equal(forAlice.summary.unrealizedPnL, -100);
    assert.equal(forBob.summary.unrealizedPnL, -30);
    assert.deepEqual(forBob.positions.map((p: { quantity: number }) => p.quantity), [3]);
    assert.deepEqual(forBob.trades.map((t: { quantity: number }) => t.quantity), [3]);
  });

  it("starts the day at midnight IST, like the loss limit, not at the server's midnight", async () => {
    mock.timers.setTime(at("2026-10-06T02:00:00").getTime()); // still the 5th in UTC
    await trade(alice, "BUY", 10, 100, at("2026-10-05T11:00:00"));
    await trade(alice, "SELL", 10, 90, at("2026-10-05T23:59:59"));
    await trade(alice, "BUY", 5, 90, at("2026-10-06T00:00:00"));

    const { date, summary, trades } = await daily(alice);

    assert.equal(date, "2026-10-06");
    assert.equal(summary.realizedPnL, 0);
    assert.equal(summary.tradeCount, 1);
    assert.deepEqual(trades.map((t: { quantity: number }) => t.quantity), [5]);
  });

  it("reports the loss that tripped the breaker, even on a position that is up since entry", async () => {
    await app.settingsRepo.saveRiskLimits(alice, { ...app.settingsRepo.getRiskLimits(alice), maxDailyLoss: 1000 });
    await trade(alice, "BUY", 100, 50, LAST_WEEK);
    app.marketDataService.updateTick({ symbol: "INFY", price: 99, previousClose: 110, volume: 1 });
    await app.dailyLossMonitor.check();

    const { summary } = await daily(alice);

    assert.equal(summary.circuitBroken, true);
    assert.equal(summary.dailyPnL, -1100);
    assert.equal(summary.maxDailyLoss, 1000);
    // Unchanged: realized today plus unrealized since entry.
    assert.equal(summary.unrealizedPnL, 4900);
    assert.equal(summary.totalPnL, 4900);
  });
});
