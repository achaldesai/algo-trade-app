import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Connect } from "kiteconnect/types/connect";
import type { SmartAPI } from "smartapi-javascript";
import type { TokenRepo } from "../db/repositories/TokenRepo";
import type { BrokerFactory } from "./BrokerFactory";

// The live provider is what's under test, so blank out every credential a local
// .env might hold before env.ts loads. Kite itself is faked below.
Object.assign(process.env, {
  BROKER_PROVIDER: "zerodha",
  PAPER_TRADING: "false",
  BROKER_API_KEY: "test-key",
  BROKER_API_SECRET: "",
  BROKER_ACCESS_TOKEN: "from-env",
  BROKER_REQUEST_TOKEN: "",
  ZERODHA_ACCESS_TOKEN: "",
  ZERODHA_USER_ID: "",
  ZERODHA_PASSWORD: "",
  ZERODHA_TOTP_SECRET: "",
});

describe("BrokerFactory with Zerodha", () => {
  let factory: BrokerFactory;
  let clock: Date;
  /** The token the dashboard login stored for alice. */
  let storedToken: string | undefined;
  let kiteAccepts: boolean;
  /** Access token of every login attempt, in order. */
  let logins: string[];
  /** Makes the latest client report a TokenException, as the SDK does. */
  let endSession: () => void;

  beforeEach(async () => {
    clock = new Date("2026-12-16T09:00:00+05:30");
    storedToken = "first";
    kiteAccepts = true;
    logins = [];

    const { BrokerFactory } = await import("./BrokerFactory");
    const createClient = () =>
      ({
        setAccessToken: (token: string) => void logins.push(token),
        setSessionExpiryHook: (hook: () => void) => { endSession = hook; },
        getProfile: async () => {
          if (!kiteAccepts) throw new Error("TokenException");
        },
      }) as unknown as Connect;
    factory = new BrokerFactory(
      { getZerodhaToken: () => (storedToken ? { accessToken: storedToken } : null) } as unknown as TokenRepo,
      undefined,
      { zerodha: { createClient, now: () => clock } },
    );
  });

  it("reuses one broker while its login is good", async () => {
    const broker = await factory.getBroker("alice");
    assert.equal(await factory.getBroker("alice"), broker);
    assert.deepEqual(logins, ["first"]);
  });

  it("uses the new token after the user logs in again", async () => {
    await factory.getBroker("alice");
    storedToken = "second";
    await factory.getBroker("alice");
    assert.deepEqual(logins, ["first", "second"]);
  });

  it("stops using a login the user has logged out of", async () => {
    await factory.getBroker("alice");
    storedToken = undefined;
    await assert.rejects(() => factory.getBroker("alice"), /No valid authentication method/);
  });

  it("logs in again after Kite's daily token expiry, stored token or not", async () => {
    storedToken = undefined;
    await factory.getBroker("SYSTEM_DEFAULT");
    clock = new Date("2026-12-17T05:59:59+05:30");
    await factory.getBroker("SYSTEM_DEFAULT");
    assert.deepEqual(logins, ["from-env"]);
    clock = new Date("2026-12-17T06:00:00+05:30");
    await factory.getBroker("SYSTEM_DEFAULT");
    assert.deepEqual(logins, ["from-env", "from-env"]);
  });

  it("logs in again when Kite ends the session early", async () => {
    const broker = await factory.getBroker("alice");
    endSession();
    assert.notEqual(await factory.getBroker("alice"), broker);
  });

  it("pauses after a failed login, but tries a new token at once", async () => {
    kiteAccepts = false;
    await assert.rejects(() => factory.getBroker("alice"), /TokenException/);
    await assert.rejects(() => factory.getBroker("alice"), /cooling down/);
    assert.deepEqual(logins, ["first"]);

    storedToken = "second";
    kiteAccepts = true;
    await factory.getBroker("alice");
    assert.deepEqual(logins, ["first", "second"]);

    storedToken = "third";
    kiteAccepts = false;
    await assert.rejects(() => factory.getBroker("alice"), /TokenException/);
    clock = new Date(clock.getTime() + 30_000);
    kiteAccepts = true;
    await factory.getBroker("alice");
    assert.deepEqual(logins, ["first", "second", "third", "third"]);
  });

  it("logs in once when several callers ask at the same time", async () => {
    const [a, b] = await Promise.all([factory.getBroker("alice"), factory.getBroker("alice")]);
    assert.equal(a, b);
    assert.deepEqual(logins, ["first"]);
  });
});

describe("BrokerFactory with Angel One", () => {
  it("logs in again after the daily 5 AM token expiry, or when Angel One ends the session", async () => {
    const { BrokerFactory } = await import("./BrokerFactory");
    const { default: env } = await import("../config/env");
    const saved = { ...env };
    Object.assign(env, { brokerProvider: "angelone", angelOneApiKey: "key", angelOneClientId: "client", angelOnePassword: "pin", angelOneTotpSecret: "" });
    try {
      let clock = new Date("2026-12-16T09:00:00+05:30");
      let logins = 0;
      let endSession = () => {};
      const createClient = () =>
        ({
          generateSession: async () => {
            logins += 1;
            return { status: true, data: { jwtToken: "jwt" } };
          },
          setAccessToken: () => {},
          setSessionExpiryHook: (hook: () => void) => { endSession = hook; },
        }) as unknown as SmartAPI;
      const factory = new BrokerFactory({ getAngelOneToken: () => null } as unknown as TokenRepo, undefined, {
        angelone: { createClient, now: () => clock },
      });

      await factory.getBroker("alice");
      clock = new Date("2026-12-17T04:59:59+05:30");
      await factory.getBroker("alice");
      assert.equal(logins, 1);
      clock = new Date("2026-12-17T05:00:00+05:30");
      await factory.getBroker("alice");
      assert.equal(logins, 2);

      endSession();
      await factory.getBroker("alice");
      assert.equal(logins, 3);
    } finally {
      Object.assign(env, saved);
    }
  });
});
