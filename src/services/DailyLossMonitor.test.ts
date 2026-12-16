import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AppContainer } from "../container";
import type { DatabaseManager } from "../db/DatabaseManager";
import type { BrokerOrderRequest } from "../types";

// These tests place orders through the real wiring, so pin it to paper and mute
// webhooks before env.ts loads: a local .env may point at a live broker.
Object.assign(process.env, {
  BROKER_PROVIDER: "paper",
  PAPER_TRADING: "true",
  DATA_PROVIDER: "paper",
  DRY_RUN: "false",
  DISCORD_WEBHOOK_URL: "",
  WEBHOOK_URL: "",
});

// Goes through the real container: the limit used to be fully unit-tested and
// wired to nothing.
describe("Daily loss limit, wired up", () => {
  let root: string;
  let db: DatabaseManager;
  let app: AppContainer;
  let userId: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "daily-loss-"));
    const { DatabaseManager } = await import("../db/DatabaseManager");
    const { createContainer } = await import("../container");
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    app = createContainer(db);
    userId = (await app.userRepo.createUser({ username: "alice", passwordHash: "x", role: "ADMIN" })).id;
    await app.settingsRepo.saveRiskLimits(userId, {
      maxDailyLoss: 1000,
      maxDailyLossPercent: 2,
      maxPositionSize: 100_000,
      maxOpenPositions: 5,
      stopLossPercent: 3,
    });
    app.marketDataService.updateTick({ symbol: "INFY", price: 100, volume: 1 });
  });

  afterEach(async () => {
    app.dailyLossMonitor.stop();
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const place = async (order: Pick<BrokerOrderRequest, "side" | "quantity" | "tag">) => {
    const broker = await app.brokerFactory.getBroker(userId);
    assert.equal(broker.name, "paper");
    const signal = { strategyId: "test", description: "", requestedOrders: [{ symbol: "INFY", type: "MARKET" as const, price: 100, ...order }] };
    const { executions, failures } = await app.tradingEngine.executeSignal(userId, broker, signal);
    return executions.length === 1 ? "filled" : failures[0].error;
  };

  it("blocks the next order once today's realized loss passes the limit, but not a stop-loss", async () => {
    assert.equal(await place({ side: "BUY", quantity: 200 }), "filled");
    app.marketDataService.updateTick({ symbol: "INFY", price: 92, volume: 1 });
    assert.equal(await place({ side: "SELL", quantity: 150, tag: "STOP-LOSS-1" }), "filled"); // about -1200
    assert.match(await place({ side: "BUY", quantity: 1 }), /Circuit breaker active/);
    assert.equal(await place({ side: "SELL", quantity: 50, tag: "STOP-LOSS-2" }), "filled");
  });

  it("trips when the live price of an open position falls, without waiting for an order", async () => {
    assert.equal(await place({ side: "BUY", quantity: 200 }), "filled");
    await app.dailyLossMonitor.check();
    assert.equal(app.riskManager.isCircuitBroken(userId), false);

    app.marketDataService.updateTick({ symbol: "INFY", price: 94, volume: 1 });
    await app.dailyLossMonitor.check();
    assert.equal(app.riskManager.isCircuitBroken(userId), true);
  });

  it("keeps checking the other users when one user's P&L can't be read", async () => {
    const updated: string[] = [];
    const monitor = new (await import("./DailyLossMonitor")).DailyLossMonitor({
      userRepo: { listUsers: () => [{ id: "broken" }, { id: "fine" }] as ReturnType<AppContainer["userRepo"]["listUsers"]> },
      portfolioService: {
        getDailyPnl: (id) => {
          if (id === "broken") throw new Error("bad trade record");
          return { realized: 0, unrealized: 0 };
        },
      },
      riskManager: { updatePnL: async (id) => void updated.push(id) },
    });
    await monitor.check();
    assert.deepEqual(updated, ["fine"]);
  });
});
