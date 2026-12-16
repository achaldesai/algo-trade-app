import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrokerClient, BrokerOrderStatus } from "../brokers/BrokerClient";
import type { AppContainer } from "../container";
import type { DatabaseManager } from "../db/DatabaseManager";
import type { BrokerOrderRequest, Trade } from "../types";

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
  /** Quantities ordered, and ids called off, at the scripted broker. */
  let ordered: number[];
  let calledOff: string[];
  /** What the broker lists as today's trades, for reconciliation. */
  let brokerTrades: Trade[];
  /** A new process on the same store. */
  let restart: () => Promise<void>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "open-orders-"));
    const { DatabaseManager } = await import("../db/DatabaseManager");
    const { createContainer } = await import("../container");
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    const { env } = await import("../config/env");
    assert.equal(env.paperTrading, true);
    app = createContainer(db);
    restart = async () => {
      await sleep(20); // let the last writes land
      app.stopLossMonitor.stop();
      app = createContainer(db);
      wireUp();
    };
    userId = (await app.userRepo.createUser({ username: "alice", passwordHash: "x", role: "ADMIN" })).id;
    clock = Date.parse("2026-12-16T10:00:00+05:30");
    statuses = [];
    statusCalls = 0;
    ordered = [];
    calledOff = [];
    brokerTrades = [];

    const broker = {
      name: "scripted",
      connect: async () => undefined,
      isConnected: () => true,
      placeOrder: async (request: BrokerOrderRequest) => {
        ordered.push(request.quantity);
        return {
          id: `order-${ordered.length}`,
          request,
          status: filledAtOnce < request.quantity ? "PARTIALLY_FILLED" : "FILLED",
          filledQuantity: filledAtOnce,
          averagePrice: 100,
          executedAt: new Date(),
        };
      },
      cancelOrder: async (orderId: string) => void calledOff.push(orderId),
      getPositions: async () => brokerTrades,
      getOrderStatus: async () => {
        statusCalls += 1;
        return statuses.shift() ?? null;
      },
    } as unknown as BrokerClient;
    const wireUp = () => {
      app.marketDataService.updateTick({ symbol: "INFY", price: 100, volume: 1 });
      Object.assign(app.openOrderMonitor, { now: () => new Date(clock) });
      Object.assign(app.stopLossMonitor, { now: () => clock });
      app.brokerFactory.getBroker = async () => broker;
      app.stopLossMonitor.start(); // as START does
    };
    wireUp();
  });

  afterEach(async () => {
    app.stopLossMonitor.stop();
    await sleep(20); // let the stop-loss updates reach the store
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  type Order = Pick<BrokerOrderRequest, "side" | "quantity"> & { tag?: string };
  const tryToPlace = async (order: Order, filled: number) => {
    filledAtOnce = filled;
    const broker = await app.brokerFactory.getBroker(userId);
    const signal = { strategyId: "test", description: "", requestedOrders: [{ symbol: "INFY", type: "MARKET" as const, price: 100, ...order }] };
    const { failures } = await app.tradingEngine.executeSignal(userId, broker, signal);
    return failures.map((f) => f.error);
  };
  const place = async (order: Order, filled: number) => assert.deepEqual(await tryToPlace(order, filled), []);
  const priceFallsTo = async (price: number) => {
    app.marketDataService.updateTick({ symbol: "INFY", price, volume: 1 });
    await sleep(50); // the stop-loss monitor works through its queue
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

  describe("one sell of a stock at a time", () => {
    const open = (filledQuantity: number): BrokerOrderStatus => ({ open: true, filledQuantity, averagePrice: 95 });
    const finished = (filledQuantity: number): BrokerOrderStatus => ({ open: false, filledQuantity, averagePrice: 95 });

    beforeEach(async () => {
      await place({ side: "BUY", quantity: 10 }, 10);
      assert.equal(await stopCovers(), 10);
    });

    it("calls off a strategy's open sell before the stop-loss sells, and sells only what is left", async () => {
      await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
      statuses = [finished(4)]; // 4 filled before it was called off
      filledAtOnce = 6;
      await priceFallsTo(90);
      assert.deepEqual(calledOff, ["order-2"]);
      assert.deepEqual(ordered, [10, 10, 6]);
      assert.equal(position()[0], 0);
      assert.equal(await stopCovers(), undefined);
    });

    it("holds the stop-loss back while the strategy's sell may still fill", async () => {
      await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
      statuses = [open(0)]; // couldn't be called off
      await priceFallsTo(90);
      assert.deepEqual(ordered, [10, 10]);
      assert.equal(await stopCovers(), 10, "still armed");

      clock += 1_000;
      statuses = [finished(10)]; // it filled after all
      await priceFallsTo(89);
      assert.deepEqual(ordered, [10, 10]);
      assert.equal(position()[0], 0);
      assert.equal(await stopCovers(), undefined);
    });

    it("doesn't let a strategy sell shares that already have a sell out", async () => {
      await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
      assert.match((await tryToPlace({ side: "SELL", quantity: 10, tag: "VWAP-2" }, 10))[0], /still open/);

      statuses = [finished(4)];
      await app.openOrderMonitor.check();
      await place({ side: "SELL", quantity: 6, tag: "VWAP-3" }, 6);
      assert.deepEqual(ordered, [10, 10, 6]);
    });

    it("doesn't let a strategy sell shares the stop-loss is selling", async () => {
      filledAtOnce = 4;
      await priceFallsTo(90);
      assert.match((await tryToPlace({ side: "SELL", quantity: 6 }, 6))[0], /still open/);

      clock += 10_000;
      statuses = [finished(4)];
      await priceFallsTo(99); // settled, and no longer below the stop
      await place({ side: "SELL", quantity: 6 }, 6);
      assert.equal(position()[0], 0);
    });

    it("counts a panic sell that is still open, until every open sell of the stock is done", async () => {
      await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
      filledAtOnce = 0;
      await app.tradingEngine.sellAllPositions(userId); // pressed while the first is out
      const isOpen = () => app.tradingEngine.hasOpenSell(userId, "INFY");
      statuses = [finished(0), open(0)];
      await app.openOrderMonitor.check();
      assert.equal(isOpen(), true, "the panic sell may still fill");
      statuses = [finished(10)];
      await app.openOrderMonitor.check();
      assert.equal(isOpen(), false);
      assert.equal(position()[0], 0);
    });

    it("lets go of a sell the broker refused", async () => {
      const broker = await app.brokerFactory.getBroker(userId);
      const { placeOrder } = broker;
      broker.placeOrder = async () => {
        throw new Error("RMS: order rejected");
      };
      assert.match((await tryToPlace({ side: "SELL", quantity: 10 }, 10))[0], /RMS/);
      broker.placeOrder = placeOrder;
      await place({ side: "SELL", quantity: 10 }, 10);
    });

    it("calls off every open sell for a panic sell, books what filled, and survives a broker error", async () => {
      await place({ side: "SELL", quantity: 10, tag: "VWAP-1" }, 0);
      const broker = await app.brokerFactory.getBroker(userId);
      broker.cancelOrder = async () => {
        throw new Error("already finished");
      };
      statuses = [finished(7)];
      await app.openOrderMonitor.cancelSells(userId);
      assert.equal(position()[0], 3);
      assert.equal(app.tradingEngine.hasOpenSell(userId, "INFY"), false);
    });
  });

  describe("after a restart", () => {
    const done = (filledQuantity: number, averagePrice = 100): BrokerOrderStatus => ({ open: false, filledQuantity, averagePrice });

    it("books what filled while the server was down, once, and stops asking when the order is done", async () => {
      await place({ side: "BUY", quantity: 10 }, 3);
      await restart();
      statuses = [done(10, 107)];
      await app.openOrderMonitor.restore();
      assert.deepEqual(position(), [10, 107]);
      assert.equal(await stopCovers(), 10);

      await restart();
      await app.openOrderMonitor.restore();
      assert.equal(statusCalls, 1);
      assert.deepEqual(position(), [10, 107]);
    });

    it("remembers how much of the order was already booked", async () => {
      await place({ side: "BUY", quantity: 10 }, 0);
      statuses = [{ open: true, filledQuantity: 6, averagePrice: 100 }];
      await app.openOrderMonitor.check();
      await restart();
      statuses = [done(10)];
      await app.openOrderMonitor.restore();
      assert.equal(position()[0], 10);
    });

    it("doesn't let reconciliation book a followed order's trades as well", async () => {
      await place({ side: "BUY", quantity: 10 }, 0);
      await restart();
      brokerTrades = [{ id: "t1", symbol: "INFY", side: "BUY", quantity: 10, price: 100, executedAt: new Date() }];
      statuses = [null]; // the order can't be read yet, but the trades can
      await app.openOrderMonitor.restore();
      await app.reconciliationService.reconcileOnStartup();
      assert.equal(position()[0], 0);

      statuses = [done(10)];
      await app.openOrderMonitor.check();
      assert.equal(position()[0], 10);
    });

    it("takes a stop-loss's late fill off the stop, and won't sell the same shares again meanwhile", async () => {
      await place({ side: "BUY", quantity: 10 }, 10);
      await stopCovers();
      filledAtOnce = 4;
      await priceFallsTo(90);
      assert.equal(await stopCovers(), 6);

      await restart();
      statuses = [{ open: true, filledQuantity: 4, averagePrice: 100 }];
      await app.openOrderMonitor.restore();
      assert.equal(app.tradingEngine.hasOpenSell(userId, "INFY"), true);

      statuses = [done(10)];
      await app.openOrderMonitor.check();
      assert.equal(position()[0], 0);
      assert.equal(await stopCovers(), undefined);
      assert.deepEqual(ordered, [10, 10]);
    });

    it("forgets a stop-loss order that was settled before the restart", async () => {
      await place({ side: "BUY", quantity: 10 }, 10);
      await stopCovers();
      filledAtOnce = 4;
      await priceFallsTo(90);
      clock += 10_000;
      statuses = [done(10)];
      await priceFallsTo(99);
      assert.equal(position()[0], 0);

      await restart();
      await app.openOrderMonitor.restore();
      assert.equal(statusCalls, 1);
      assert.equal(app.tradingEngine.hasOpenSell(userId, "INFY"), false);
    });
  });
});
