import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BrokerOrderRequest } from "../types";
import AngelOneBroker, { type AngelOneBrokerConfig } from "./AngelOneBroker";
import type { SmartAPI } from "smartapi-javascript";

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
      createClient: () => ({ generateSession, setAccessToken: () => {} }) as unknown as SmartAPI,
      now: () => new Date(),
    });

  it("connects when the login succeeds", async () => {
    const broker = brokerWith(credentials, async () => ({ status: true, data: { jwtToken: "jwt" } }));
    await broker.connect();
    assert.equal(broker.isConnected(), true);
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
