import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { BrokerOrderRequest } from "../types";
import ZerodhaBroker, { type ZerodhaBrokerConfig } from "./ZerodhaBroker";
import fixtures from "../data/fixtures.json";
import type { Connect, Trade as KiteTrade } from "kiteconnect/types/connect";

const baseConfig: ZerodhaBrokerConfig = {
  apiKey: "",
  defaultExchange: "NSE",
  product: "CNC",
};

const baseOrder: BrokerOrderRequest = {
  symbol: "MSFT",
  side: "BUY",
  quantity: 5,
  type: "MARKET",
};

const now = new Date("2024-01-01T00:00:00.000Z");

const trade: KiteTrade = {
  ...fixtures.kiteTrade,
  fill_timestamp: now,
  order_timestamp: now,
  exchange_timestamp: now,
} as unknown as KiteTrade;

type QuoteStubEntry = {
  instrument_token: number;
  last_price: number;
  volume: number;
  average_price: number;
  buy_quantity: number;
  sell_quantity: number;
  last_quantity: number;
  ohlc: { open: number; high: number; low: number; close: number };
  net_change: number;
  lower_circuit_limit: number;
  upper_circuit_limit: number;
  oi: number;
  oi_day_high: number;
  oi_day_low: number;
  depth: {
    buy: Array<{ price: number; orders: number; quantity: number }>;
    sell: Array<{ price: number; orders: number; quantity: number }>;
  };
};

const buildKiteStub = () => {
  const stats = {
    setAccessToken: 0,
    placeOrder: 0,
    getOrderTrades: 0,
    getOrderHistory: 0,
    getTrades: 0,
    cancelOrder: 0,
    getQuote: 0,
  };

  const stub = {
    VARIETY_REGULAR: "regular",
    ORDER_TYPE_MARKET: "MARKET",
    ORDER_TYPE_LIMIT: "LIMIT",
    VALIDITY_DAY: "DAY",
    setAccessToken: () => {
      stats.setAccessToken += 1;
    },
    getProfile: async () => ({ user_id: "AB1234" }),
    setSessionExpiryHook: () => {},
    placeOrder: async () => {
      stats.placeOrder += 1;
      return { order_id: "order-1" };
    },
    getOrderTrades: async () => {
      stats.getOrderTrades += 1;
      return [trade];
    },
    getOrderHistory: async () => {
      stats.getOrderHistory += 1;
      return [];
    },
    getTrades: async () => {
      stats.getTrades += 1;
      return [trade];
    },
    cancelOrder: async () => {
      stats.cancelOrder += 1;
    },
    getQuote: async () => {
      stats.getQuote += 1;
      return fixtures.kiteQuote as unknown as Record<string, QuoteStubEntry>;
    },
  } as unknown as Connect;

  return { stub, stats };
};

afterEach(() => {
  mock.restoreAll();
});

describe("ZerodhaBroker.connect", () => {
  const brokerWith = (config: Partial<ZerodhaBrokerConfig>, overrides: Record<string, unknown> = {}) =>
    new ZerodhaBroker(
      { ...baseConfig, apiKey: "key", ...config },
      { dependencies: { createClient: () => ({ ...buildKiteStub().stub, ...overrides }) as unknown as Connect, now: () => now } },
    );
  const tokenException = async () => {
    throw new Error("TokenException: Incorrect `api_key` or `access_token`.");
  };

  it("connects when Kite accepts the access token", async () => {
    const broker = brokerWith({ accessToken: "access" });
    await broker.connect();
    assert.equal(broker.isConnected(), true);
  });

  const failures: Array<[string, ZerodhaBroker, RegExp]> = [
    ["there is no API key", new ZerodhaBroker(baseConfig), /missing API key/],
    ["there is no way to log in", brokerWith({}), /No valid authentication method/],
    ["the access token has expired", brokerWith({ accessToken: "stale" }, { getProfile: tokenException }), /TokenException/],
    ["the request token is rejected", brokerWith({ requestToken: "used", apiSecret: "secret" }, { generateSession: tokenException }), /TokenException/],
  ];
  for (const [reason, broker, message] of failures) {
    it(`rejects and stays disconnected when ${reason}`, async () => {
      await assert.rejects(() => broker.connect(), message);
      assert.equal(broker.isConnected(), false);
    });
  }

  it("is no longer connected once Kite says the session has ended", async () => {
    let sessionEnded = () => {};
    const broker = brokerWith({ accessToken: "access" }, { setSessionExpiryHook: (hook: () => void) => { sessionEnded = hook; } });
    await broker.connect();
    sessionEnded(); // the SDK calls this on any TokenException
    assert.equal(broker.isConnected(), false);
    await assert.rejects(() => broker.placeOrder(baseOrder), /Zerodha session not active/);
  });

  it("can connect on a later attempt", async () => {
    let up = false;
    const broker = brokerWith({ accessToken: "access" }, { getProfile: async () => (up ? {} : tokenException()) });
    await assert.rejects(() => broker.connect());
    up = true;
    await broker.connect();
    assert.equal(broker.isConnected(), true);
  });
});

describe("ZerodhaBroker fallback behaviour", () => {
  it("rejects orders when no API key is provided (no paper fallback)", async () => {
    const broker = new ZerodhaBroker(baseConfig);

    await assert.rejects(() => broker.connect());

    await assert.rejects(
      () => broker.placeOrder(baseOrder),
      /Zerodha session not active/,
    );
  });

  it("rejects orders when client creation fails (no paper fallback)", async () => {
    const broker = new ZerodhaBroker(
      { ...baseConfig, apiKey: "dummy" },
      {
        dependencies: {
          createClient: () => {
            throw new Error("boom");
          },
          now: () => now,
        },
      },
    );

    await assert.rejects(() => broker.connect(), /boom/);

    await assert.rejects(
      () => broker.placeOrder(baseOrder),
      /Zerodha session not active/,
    );
  });

  it("rejects when the live kite client rejects placeOrder (no paper fill)", async () => {
    const { stub } = buildKiteStub();
    const rejectingStub = {
      ...stub,
      placeOrder: async () => {
        throw new Error("kite placeOrder failed");
      },
    } as unknown as Connect;

    const broker = new ZerodhaBroker(
      {
        apiKey: "key",
        accessToken: "access",
        defaultExchange: "NSE",
        product: "CNC",
      },
      {
        dependencies: {
          createClient: () => rejectingStub,
          now: () => now,
        },
      },
    );

    await broker.connect();

    await assert.rejects(
      () => broker.placeOrder(baseOrder),
      /kite placeOrder failed/,
    );
  });
});

describe("ZerodhaBroker kiteconnect integration", () => {
  it("places orders and maps trades using kiteconnect", async () => {
    const kite = buildKiteStub();

    const broker = new ZerodhaBroker(
      {
        apiKey: "key",
        accessToken: "access",
        defaultExchange: "NSE",
        product: "CNC",
      },
      {
        dependencies: {
          createClient: () => kite.stub,
          now: () => now,
        },
      },
    );

    await broker.connect();
    assert.equal(kite.stats.setAccessToken, 1);

    const execution = await broker.placeOrder({ symbol: "AAPL", side: "BUY", quantity: 5, type: "MARKET" });
    assert.equal(kite.stats.placeOrder, 1);
    assert.equal(kite.stats.getOrderTrades, 1);
    assert.equal(execution.id, "order-1");
    assert.equal(execution.status, "FILLED");
    assert.equal(execution.filledQuantity, 5);
    assert.equal(Number(execution.averagePrice.toFixed(2)), 101.25);

    const positions = await broker.getPositions();
    assert.equal(kite.stats.getTrades, 1);
    assert.equal(positions[0]?.symbol, "AAPL");

    const quote = await broker.getQuote("AAPL", "BUY");
    assert.equal(kite.stats.getQuote, 1);
    assert(quote);
    assert.equal(quote?.symbol, "AAPL");

    await broker.cancelOrder("order-1");
    assert.equal(kite.stats.cancelOrder, 1);
  });
});

describe("ZerodhaBroker order tags", () => {
  const sentTag = async (tag?: string) => {
    const sent: Array<{ tag?: string }> = [];
    const stub = {
      ...buildKiteStub().stub,
      placeOrder: async (_variety: string, params: { tag?: string }) => {
        sent.push(params);
        return { order_id: "order-1" };
      },
    } as unknown as Connect;
    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => stub, now: () => now } },
    );
    await broker.connect();
    const execution = await broker.placeOrder({ ...baseOrder, tag });
    assert.equal(execution.request.tag, tag, "the app's own tag is kept: RiskManager and StopLossMonitor match its prefix");
    return sent[0].tag;
  };

  // Kite documents `tag` as alphanumeric, 20 characters at most.
  const tags: Array<[string, string]> = [
    ["STOP-LOSS-1765891200123", "STOPLOSS176589120012"],
    ["PANIC-SELL-1765891200123", "PANICSELL17658912001"],
    ["VWAP-1765891200123", "VWAP1765891200123"],
    ["TWAP-1/6", "TWAP16"],
  ];
  for (const [tag, expected] of tags) {
    it(`sends ${tag} as ${expected}`, async () => {
      assert.equal(await sentTag(tag), expected);
    });
  }

  it("sends no tag when the order has none", async () => {
    assert.equal(await sentTag(undefined), undefined);
    assert.equal(await sentTag("--"), undefined);
  });
});

describe("ZerodhaBroker MARKET order fill resolution", () => {
  it("polls getOrderTrades until the fill settles", async () => {
    const { stub } = buildKiteStub();
    let tradesCalls = 0;
    const pollingStub = {
      ...stub,
      getOrderTrades: async () => {
        tradesCalls += 1;
        return tradesCalls === 1 ? [] : [trade];
      },
    } as unknown as Connect;

    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => pollingStub, now: () => now } },
    );

    await broker.connect();

    const execution = await broker.placeOrder({ symbol: "AAPL", side: "BUY", quantity: 5, type: "MARKET" });

    assert.equal(tradesCalls, 2);
    assert.equal(execution.id, "order-1");
    assert.equal(execution.status, "FILLED");
    assert.equal(execution.filledQuantity, 5);
    assert.equal(Number(execution.averagePrice.toFixed(2)), 101.25);
  });

  it("falls back to order history when trades never settle", async () => {
    const { stub } = buildKiteStub();
    const fallbackStub = {
      ...stub,
      getOrderTrades: async () => [],
      getOrderHistory: async () => [
        {
          order_id: "order-1",
          status: "COMPLETE",
          quantity: 5,
          filled_quantity: 5,
          average_price: 101.5,
          order_timestamp: now,
          exchange_timestamp: null,
          exchange_update_timestamp: null,
        },
      ],
    } as unknown as Connect;

    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => fallbackStub, now: () => now } },
    );

    await broker.connect();

    const execution = await broker.placeOrder({ symbol: "AAPL", side: "BUY", quantity: 5, type: "MARKET" });

    assert.equal(execution.id, "order-1");
    assert.equal(execution.status, "FILLED");
    assert.equal(execution.filledQuantity, 5);
    assert.equal(execution.averagePrice, 101.5);
    assert.equal(execution.executedAt.getTime(), now.getTime());
  });

  it("returns PARTIALLY_FILLED with zero quantity when no fill info is available", async () => {
    const { stub } = buildKiteStub();
    const noFillStub = {
      ...stub,
      getOrderTrades: async () => [],
      getOrderHistory: async () => [],
    } as unknown as Connect;

    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => noFillStub, now: () => now } },
    );

    await broker.connect();

    const execution = await broker.placeOrder({ symbol: "AAPL", side: "BUY", quantity: 5, type: "MARKET" });

    assert.equal(execution.id, "order-1");
    assert.equal(execution.status, "PARTIALLY_FILLED");
    assert.equal(execution.filledQuantity, 0);
    assert.equal(execution.averagePrice, 0);
  });
});

describe("ZerodhaBroker orders filled in several trades", () => {
  const fill = (quantity: number, average_price: number) => ({ ...trade, quantity, filled: quantity, average_price }) as KiteTrade;
  const brokerWith = async (tradesPerPoll: KiteTrade[][], history: unknown[] = []) => {
    let poll = 0;
    const stub = {
      ...buildKiteStub().stub,
      getOrderTrades: async () => tradesPerPoll[Math.min(poll++, tradesPerPoll.length - 1)],
      getOrderHistory: async () => history,
    } as unknown as Connect;
    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => stub, now: () => now } },
    );
    await broker.connect();
    return broker;
  };
  const record = (status: string, filled_quantity: number, average_price: number) => ({ status, filled_quantity, average_price, order_timestamp: now });

  it("waits for the remaining trades instead of returning the first", async () => {
    const broker = await brokerWith([[fill(2, 100)], [fill(2, 100), fill(3, 110)]]);
    const execution = await broker.placeOrder(baseOrder);
    assert.deepEqual([execution.status, execution.filledQuantity, execution.averagePrice], ["FILLED", 5, 106]);
  });

  it("reports what filled when the rest doesn't follow in time", async () => {
    const broker = await brokerWith([[fill(2, 100)]]);
    const execution = await broker.placeOrder(baseOrder);
    assert.deepEqual([execution.status, execution.filledQuantity, execution.averagePrice], ["PARTIALLY_FILLED", 2, 100]);
  });

  // Kite documents an order's own average_price for COMPLETE orders only.
  it("prices a part-filled open order from its trades", async () => {
    const broker = await brokerWith([[fill(1, 100), fill(3, 104)]], [record("OPEN", 4, 0)]);
    assert.deepEqual(await broker.getOrderStatus("o1"), { open: true, filledQuantity: 4, averagePrice: 103 });
  });

  it("leaves out shares it has no price for, and says there is more to come", async () => {
    const broker = await brokerWith([[fill(1, 100)]], [record("CANCELLED", 4, 0)]);
    assert.deepEqual(await broker.getOrderStatus("o1"), { open: true, filledQuantity: 1, averagePrice: 100 });

    const unpriced = await (await brokerWith([[]], [record("OPEN", 4, 0)])).placeOrder(baseOrder);
    assert.deepEqual([unpriced.status, unpriced.filledQuantity], ["PARTIALLY_FILLED", 0]);
  });
});

describe("ZerodhaBroker order status", () => {
  const brokerWith = async (orderHistory: unknown[] | Error) => {
    const stub = {
      ...buildKiteStub().stub,
      getOrderTrades: async () => [],
      getOrderHistory: async () => {
        if (orderHistory instanceof Error) throw orderHistory;
        return orderHistory;
      },
    } as unknown as Connect;
    const broker = new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => stub, now: () => now } },
    );
    await broker.connect();
    return broker;
  };
  const order = (status: string, filled_quantity: number) => ({ order_id: "o1", status, filled_quantity, average_price: 100, order_timestamp: now });

  it("says whether an earlier order can still fill", async () => {
    assert.deepEqual(await (await brokerWith([order("OPEN", 4)])).getOrderStatus("o1"), { open: true, filledQuantity: 4, averagePrice: 100 });
    assert.deepEqual(await (await brokerWith([order("OPEN", 4), order("CANCELLED", 4)])).getOrderStatus("o1"), { open: false, filledQuantity: 4, averagePrice: 100 });
    assert.deepEqual(await (await brokerWith([order("COMPLETE", 5)])).getOrderStatus("o1"), { open: false, filledQuantity: 5, averagePrice: 100 });
  });

  it("returns null when Kite can't say", async () => {
    assert.equal(await (await brokerWith([])).getOrderStatus("o1"), null);
    assert.equal(await (await brokerWith(new Error("NetworkException"))).getOrderStatus("o1"), null);
  });

  it("reports an order cancelled after a partial fill as partly filled, not rejected", async () => {
    const cancelled = await (await brokerWith([order("CANCELLED", 2)])).placeOrder(baseOrder);
    assert.deepEqual([cancelled.status, cancelled.filledQuantity], ["PARTIALLY_FILLED", 2]);

    // Kite promises an average price for COMPLETE orders only. Without one the
    // shares can't be booked yet, but calling the order rejected would invite
    // a second sell of shares that did trade.
    const unpriced = await (await brokerWith([{ ...order("CANCELLED", 2), average_price: 0 }])).placeOrder(baseOrder);
    assert.deepEqual([unpriced.status, unpriced.filledQuantity], ["PARTIALLY_FILLED", 0]);

    const rejected = await (await brokerWith([{ ...order("REJECTED", 0), status_message: "RMS: margin exceeds" }])).placeOrder(baseOrder);
    assert.deepEqual([rejected.status, rejected.message], ["REJECTED", "RMS: margin exceeds"]);
  });
});

describe("ZerodhaBroker.getFunds", () => {
  const liveBroker = (getMargins: () => Promise<unknown>) =>
    new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => ({ ...buildKiteStub().stub, getMargins }) as unknown as Connect, now: () => now } },
    );

  it("returns the equity segment's live balance", async () => {
    const broker = liveBroker(async () => ({ equity: { net: 9000, available: { cash: 10_000, live_balance: 7_250.5 } } }));
    await broker.connect();
    assert.deepEqual(await broker.getFunds(), { cash: 7_250.5 });
  });

  it("returns null without a session, on errors, or on a malformed response (no paper fallback)", async () => {
    const noSession = new ZerodhaBroker(baseConfig);
    await assert.rejects(() => noSession.connect());
    assert.equal(await noSession.getFunds(), null);

    const failing = liveBroker(async () => {
      throw new Error("TokenException");
    });
    await failing.connect();
    assert.equal(await failing.getFunds(), null);

    const malformed = liveBroker(async () => ({ equity: {} }));
    await malformed.connect();
    assert.equal(await malformed.getFunds(), null);
  });
});

describe("ZerodhaBroker.getHoldings", () => {
  const liveBroker = (getPositions: () => Promise<unknown>, getHoldings: () => Promise<unknown>) =>
    new ZerodhaBroker(
      { apiKey: "key", accessToken: "access", defaultExchange: "NSE", product: "CNC" },
      { dependencies: { createClient: () => ({ ...buildKiteStub().stub, getPositions, getHoldings }) as unknown as Connect, now: () => now } },
    );

  it("nets delivery holdings with open positions, without double-counting today's holding sales", async () => {
    const broker = liveBroker(
      async () => ({
        net: [
          { tradingsymbol: "TCS", product: "CNC", quantity: 5 }, // bought today, not yet a holding
          { tradingsymbol: "INFY", product: "CNC", quantity: -4 }, // sold from holdings today: already in used_quantity
          { tradingsymbol: "ITC", product: "MIS", quantity: 20 }, // intraday
        ],
        day: [],
      }),
      async () => [
        { tradingsymbol: "INFY", quantity: 10, used_quantity: 4, t1_quantity: 0 },
        { tradingsymbol: "WIPRO", quantity: 50, used_quantity: 0, t1_quantity: 10 },
        { tradingsymbol: "SOLD", quantity: 3, used_quantity: 3, t1_quantity: 0 },
      ],
    );
    await broker.connect();
    assert.deepEqual(
      (await broker.getHoldings())!.sort((a, b) => a.symbol.localeCompare(b.symbol)),
      [
        { symbol: "INFY", quantity: 6 },
        { symbol: "ITC", quantity: 20 },
        { symbol: "TCS", quantity: 5 },
        { symbol: "WIPRO", quantity: 50 },
      ],
    );
  });

  it("returns null without a session or when Kite fails (no paper fallback)", async () => {
    const noSession = new ZerodhaBroker(baseConfig);
    await assert.rejects(() => noSession.connect());
    assert.equal(await noSession.getHoldings(), null);

    const failing = liveBroker(async () => {
      throw new Error("TokenException");
    }, async () => []);
    await failing.connect();
    assert.equal(await failing.getHoldings(), null);
  });
});
