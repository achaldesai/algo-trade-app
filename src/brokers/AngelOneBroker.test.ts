import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { BrokerOrderRequest } from "../types";
import AngelOneBroker, { type AngelOneBrokerConfig } from "./AngelOneBroker";
import type { AngelOneOrderBookEntry, SmartAPI } from "smartapi-javascript";
import { getInstrumentMasterService } from "../services/InstrumentMasterService";
import logger from "../utils/logger";

const baseOrder: BrokerOrderRequest = {
  symbol: "RELIANCE",
  side: "BUY",
  quantity: 1,
  type: "MARKET",
};

describe("AngelOneBroker placeOrder", () => {
  it("rejects orders when the session is not active (no paper fallback)", async () => {
    const broker = new AngelOneBroker({
      apiKey: "",
      clientId: "",
      password: "",
      defaultExchange: "NSE",
      productType: "DELIVERY",
    });

    await assert.rejects(
      () => broker.placeOrder(baseOrder),
      /Angel One session not active/,
    );
  });
});

describe("AngelOneBroker.connect", () => {
  const credentials: AngelOneBrokerConfig = {
    apiKey: "key",
    clientId: "client",
    password: "pin",
    defaultExchange: "NSE",
    productType: "DELIVERY",
  };
  const brokerWith = (config: AngelOneBrokerConfig, generateSession: () => Promise<unknown>) =>
    new AngelOneBroker(config, {
      createClient: () => ({ generateSession, setAccessToken: () => {}, setSessionExpiryHook: () => {} }) as unknown as SmartAPI,
      now: () => new Date(),
    });

  it("connects when the login succeeds", async () => {
    const broker = brokerWith(credentials, async () => ({ status: true, data: { jwtToken: "jwt" } }));
    await broker.connect();
    assert.equal(broker.isConnected(), true);
  });

  it("keeps the one-time code out of the log", async () => {
    const totpSecret = "JBSWY3DPEHPK3PXP";
    const logged: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) {
      mock.method(logger, level, (...args: unknown[]) => void logged.push(args));
    }
    let code: string | undefined;
    const broker = new AngelOneBroker({ ...credentials, totpSecret }, {
      createClient: () => ({
        generateSession: async (_id: string, _pin: string, totp?: string) => {
          code = totp;
          return { status: true, data: { jwtToken: "jwt" } };
        },
        setAccessToken: () => {},
        setSessionExpiryHook: () => {},
      }) as unknown as SmartAPI,
      now: () => new Date(),
    });
    await broker.connect();
    mock.restoreAll();
    assert.match(code ?? "", /^\d{6}$/);
    assert.equal(JSON.stringify(logged).includes(code!), false);
  });

  it("rejects and stays disconnected when the login fails", async () => {
    const broker = brokerWith(credentials, async () => ({ status: false, message: "Invalid totp" }));
    await assert.rejects(() => broker.connect(), /Invalid totp/);
    assert.equal(broker.isConnected(), false);
  });

  it("rejects and stays disconnected when credentials are missing", async () => {
    const broker = brokerWith({ ...credentials, password: "" }, async () => ({ status: true, data: { jwtToken: "jwt" } }));
    await assert.rejects(() => broker.connect(), /missing credentials/);
    assert.equal(broker.isConnected(), false);
  });
});

describe("AngelOneBroker order status", () => {
  const brokerWith = async (orderBook: AngelOneOrderBookEntry[] | Error) => {
    const instruments = getInstrumentMasterService();
    mock.method(instruments, "isReady", () => true);
    mock.method(instruments, "getToken", () => "2885");
    const broker = new AngelOneBroker(
      { apiKey: "key", clientId: "client", password: "pin", defaultExchange: "NSE", productType: "DELIVERY" },
      {
        createClient: () =>
          ({
            generateSession: async () => ({ status: true, data: { jwtToken: "jwt" } }),
            setAccessToken: () => {},
            setSessionExpiryHook: () => {},
            placeOrder: async () => ({ status: true, data: { orderid: "o1" } }),
            getOrderBook: async () => {
              if (orderBook instanceof Error) throw orderBook;
              return { status: true, data: orderBook };
            },
          }) as unknown as SmartAPI,
        now: () => new Date(),
      },
    );
    await broker.connect();
    return broker;
  };
  const entry = (status: string, filledshares: string) => ({ orderid: "o1", status, filledshares, quantity: "10", averageprice: "100" });
  const order = { ...baseOrder, quantity: 10 };
  const placed = async (orderBook: AngelOneOrderBookEntry[] | Error) => {
    const { status, filledQuantity } = await (await brokerWith(orderBook)).placeOrder(order);
    return [status, filledQuantity];
  };

  it("only calls an order rejected when the exchange did", async () => {
    assert.deepEqual(await placed([entry("complete", "10")]), ["FILLED", 10]);
    assert.deepEqual(await placed([entry("rejected", "0")]), ["REJECTED", 0]);
    // Still working, or state unknown: calling these rejected invites a duplicate order.
    assert.deepEqual(await placed([entry("open", "0")]), ["PARTIALLY_FILLED", 0]);
    assert.deepEqual(await placed([]), ["PARTIALLY_FILLED", 0]);
    assert.deepEqual(await placed(new Error("order book down")), ["PARTIALLY_FILLED", 0]);
  });

  it("says whether an earlier order can still fill, or null when it can't tell", async () => {
    assert.deepEqual(await (await brokerWith([entry("open", "4")])).getOrderStatus("o1"), { open: true, filledQuantity: 4, averagePrice: 100 });
    assert.deepEqual(await (await brokerWith([entry("cancelled", "4")])).getOrderStatus("o1"), { open: false, filledQuantity: 4, averagePrice: 100 });
    assert.equal(await (await brokerWith([])).getOrderStatus("o1"), null);
    assert.equal(await (await brokerWith(new Error("order book down"))).getOrderStatus("o1"), null);
  });
});
