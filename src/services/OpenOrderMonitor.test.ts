import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrokerClient, BrokerOrderStatus } from "../brokers/BrokerClient";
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

const HOUR = 3600_000;

describe("Orders that fill after placeOrder() returned", () => {
  let root: string;
  let db: DatabaseManager;
  let app: AppContainer;
  let userId: string;
  let clock: number;
  /** Shares the scripted broker fills before placeOrder() returns. */
  let filledAtOnce: number;
  /** Its answers to getOrderStatus(), in order; null when they run out. */
  let statuses: Array<BrokerOrderStatus | null>;
  let statusCalls: number;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "open-orders-"));
    const { DatabaseManager } = await import("../db/DatabaseManager");
    const { createContainer } = await import("../container");
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    app = createContainer(db);
    userId = (await app.userRepo.createUser({ username: "alice", passwordHash: "x", role: "ADMIN" })).id;
    app.marketDataService.updateTick({ symbol: "INFY", price: 100, volume: 1 });

    clock = Date.parse("2026-12-16T10:00:00+05:30");
    Object.assign(app.openOrderMonitor, { now: () => new Date(clock) });
    statuses = [];
    statusCalls = 0;

    const broker = {
      name: "scripted",
      connect: async () => undefined,
      isConnected: () => true,
      placeOrder: async (request: BrokerOrderRequest) => ({
        id: "order-1",
        request,
        status: filledAtOnce < request.quantity ? "PARTIALLY_FILLED" : "FILLED",
        filledQuantity: filledAtOnce,
        averagePrice: 100,
        executedAt: new Date(),
      }),
      getOrderStatus: async () => {
        statusCalls += 1;
        return statuses.shift() ?? null;
      },
    } as unknown as BrokerClient;
    app.brokerFactory.getBroker = async () => broker;
    app.stopLossMonitor.start(); // as START does
  });

  afterEach(async () => {
    app.stopLossMonitor.stop();
    await sleep(20); // let the stop-loss updates reach the store
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const place = async (order: Pick<BrokerOrderRequest, "side" | "quantity"> & { tag?: string }, filled: number) => {
    filledAtOnce = filled;
    const broker = await app.brokerFactory.getBroker(userId);
    const signal = { strategyId: "test", description: "", requestedOrders: [{ symbol: "INFY", type: "MARKET" as const, price: 100, ...order }] };
    const { failures } = await app.tradingEngine.executeSignal(userId, broker, signal);
    assert.deepEqual(failures, []);
  };
  const position = () => {
    const held = app.portfolioService.getSnapshot(userId).positions.find((p) => p.symbol === "INFY");
    return [held?.netQuantity ?? 0, held?.averageEntryPrice ?? 0];
  };
  const stopCovers = async () => {
    await sleep(20); // the monitor updates stops from the engine's trade events
    return app.stopLossMonitor.get(userId, "INFY")?.quantity;
  };

  it("books the rest of a buy, at its own price, and covers it with the stop-loss", async () => {
    await place({ side: "BUY", quantity: 10 }, 3);
    assert.deepEqual(position(), [3, 100]);
    assert.equal(await stopCovers(), 3);

    statuses = [
      { open: true, filledQuantity: 3, averagePrice: 100 },
      { open: false, filledQuantity: 10, averagePrice: 107 },
    ];
    await app.openOrderMonitor.check();
    assert.deepEqual(position(), [3, 100], "nothing new yet");
    await app.openOrderMonitor.check();
    assert.deepEqual(position(), [10, 107]);
    assert.equal(await stopCovers(), 10);

    await app.openOrderMonitor.check();
    assert.equal(statusCalls, 2, "a finished order isn't asked about again");
  });

  it("books a strategy sell that fills late", async () => {
    await place({ side: "BUY", quantity: 10 }, 10);
    await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
    statuses = [{ open: false, filledQuantity: 10, averagePrice: 101 }];
    await app.openOrderMonitor.check();
    assert.equal(position()[0], 0);
    assert.equal(await stopCovers(), undefined);
  });

  it("books a panic sell that fills late, and leaves no stop-loss for shares already sold", async () => {
    await place({ side: "BUY", quantity: 10 }, 10);
    assert.equal(await stopCovers(), 10);

    app.stopLossMonitor.stop(); // as the panic-sell route does
    filledAtOnce = 6;
    const { closed } = await app.tradingEngine.sellAllPositions(userId);
    assert.deepEqual(closed, []);
    statuses = [{ open: false, filledQuantity: 10, averagePrice: 99 }];
    await app.openOrderMonitor.check();
    assert.equal(position()[0], 0);
    assert.equal(await stopCovers(), undefined);
  });

  it("leaves stop-loss sells to StopLossMonitor, so a fill isn't booked twice", async () => {
    await place({ side: "BUY", quantity: 10 }, 10);
    await place({ side: "SELL", quantity: 10, tag: "STOP-LOSS-1" }, 4);
    statuses = [{ open: false, filledQuantity: 10, averagePrice: 96 }];
    await app.openOrderMonitor.check();
    assert.equal(statusCalls, 0);
    assert.equal(position()[0], 6);
  });

  it("keeps asking while the broker can't say, until the order's day is over", async () => {
    await place({ side: "BUY", quantity: 10 }, 0);
    await app.openOrderMonitor.check();
    clock += 5 * HOUR;
    statuses = [null, { open: true, filledQuantity: 2, averagePrice: 100 }];
    await app.openOrderMonitor.check();
    await app.openOrderMonitor.check();
    assert.deepEqual(position(), [2, 100]);

    clock += 24 * HOUR; // orders are valid for the day: nothing more can fill
    await app.openOrderMonitor.check();
    await app.openOrderMonitor.check();
    assert.equal(statusCalls, 4);
  });
});
