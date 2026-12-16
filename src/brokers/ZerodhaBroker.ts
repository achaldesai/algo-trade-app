import axios from "axios";
import { authenticator } from "otplib";
import { KiteConnect } from "kiteconnect";
import PaperBroker from "./PaperBroker";
import type BrokerClient from "./BrokerClient";
import type { BrokerFunds, BrokerHolding, BrokerOrderStatus } from "./BrokerClient";
import type {
  BrokerOrderExecution,
  BrokerOrderRequest,
  BrokerOrderQuote,
  Trade,
  TradeSide,
} from "../types";
import type {
  Connect,
  Trade as KiteTrade,
  Order as KiteOrder,
  Exchanges,
  Product as KiteProduct,
  OrderType as KiteOrderType,
  Validity as KiteValidity,
  TransactionType,
} from "kiteconnect/types/connect";
import logger from "../utils/logger";
import { nextKiteTokenExpiry } from "../utils/marketHours";
import env from "../config/env";
import type { TokenRepo } from "../db/repositories/TokenRepo";
import type { ZerodhaTokenData } from "../types/tokens";

export interface ZerodhaBrokerConfig {
  apiKey: string;
  apiSecret?: string;
  accessToken?: string;
  requestToken?: string;
  defaultExchange: string;
  product: string;
}

export interface ZerodhaBrokerDependencies {
  createClient: (apiKey: string) => Connect;
  now: () => Date;
}

const DEFAULT_DEPENDENCIES: ZerodhaBrokerDependencies = {
  createClient: (apiKey: string) => new KiteConnect({ api_key: apiKey }),
  now: () => new Date(),
};

const FALLBACK_VALIDITY_MINUTES = 30;

const TERMINAL_ORDER_STATUSES = ["COMPLETE", "REJECTED", "CANCELLED"];

const FILL_POLL_ATTEMPTS = 5;
const FILL_POLL_DELAY_MS = 300;

const MAX_TAG_LENGTH = 20;

/**
 * Kite takes alphanumeric tags of up to 20 characters. The app's own tags are
 * longer and hyphenated ("STOP-LOSS-<ms>"), so shorten the copy we send; the
 * end goes first, which keeps the part that says what the order was for.
 */
function toKiteTag(tag?: string): string | undefined {
  return tag?.replace(/[^a-z0-9]/gi, "").slice(0, MAX_TAG_LENGTH) || undefined;
}

export class ZerodhaBroker implements BrokerClient {
  public readonly name = "zerodha";

  private readonly fallback = new PaperBroker();

  private readonly dependencies: ZerodhaBrokerDependencies;

  private readonly config: ZerodhaBrokerConfig;

  private readonly tokenRepo?: TokenRepo;

  private kite?: Connect;

  private connected = false;

  private kiteSessionActive = false;

  constructor(
    config: ZerodhaBrokerConfig,
    opts: { tokenRepo?: TokenRepo; dependencies?: ZerodhaBrokerDependencies } = {}
  ) {
    this.config = config;
    this.tokenRepo = opts.tokenRepo;
    this.dependencies = opts.dependencies ?? DEFAULT_DEPENDENCIES;
  }

  /**
   * Log in to Kite. Rejects when no session can be established, so a connected
   * broker is always one that can place orders.
   */
  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (!this.config.apiKey) {
      throw new Error("Zerodha broker not connected: missing API key");
    }

    await this.fallback.connect();

    try {
      this.kite = this.dependencies.createClient(this.config.apiKey);
      // Called on any TokenException: the token expired, or was replaced by a
      // login elsewhere. This broker can't trade any more; BrokerFactory makes
      // a new one.
      this.kite.setSessionExpiryHook(() => {
        this.connected = false;
        this.kiteSessionActive = false;
      });
      await this.establishSession(this.kite);
      this.kiteSessionActive = true;
      this.connected = true;
    } catch (error) {
      this.kite = undefined;
      this.kiteSessionActive = false;
      throw error;
    }
  }

  private async establishSession(kite: Connect): Promise<void> {
    if (this.config.accessToken) {
      kite.setAccessToken(this.config.accessToken);
      // Kite tokens expire every morning and setAccessToken accepts anything,
      // so check it with a cheap read before trusting it.
      await kite.getProfile();
      logger.info({ broker: this.name }, "Zerodha session established via access token");
      return;
    }

    if (this.config.requestToken && this.config.apiSecret) {
      const session = await kite.generateSession(this.config.requestToken, this.config.apiSecret);
      kite.setAccessToken(session.access_token);
      logger.info({ broker: this.name }, "Zerodha session established via request token");
      return;
    }

    if (env.zerodhaUserId && env.zerodhaPassword && env.zerodhaTotpSecret && this.config.apiSecret) {
      logger.info({ broker: this.name }, "Attempting automated Zerodha login with TOTP");
      let accessToken: string | undefined;
      try {
        accessToken = (await this.getAutomatedSession())?.access_token;
      } catch (error) {
        // Message only: the HTTP client's error carries the request body, which
        // holds the password, and callers log what they catch.
        throw new Error(`Automated Zerodha login failed: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      if (!accessToken) {
        throw new Error("Automated Zerodha login returned no access token");
      }
      kite.setAccessToken(accessToken);
      await this.saveAutomatedToken(accessToken);
      logger.info({ broker: this.name, userId: env.zerodhaUserId }, "Zerodha session established via automated login");
      return;
    }

    throw new Error(
      "No valid authentication method available for Zerodha. Authenticate via GET /api/auth/zerodha/login, or set ZERODHA_USER_ID, ZERODHA_PASSWORD and ZERODHA_TOTP_SECRET for automated login",
    );
  }

  /** Save an automated login's token so the dashboard reports the right status. */
  private async saveAutomatedToken(accessToken: string): Promise<void> {
    if (!this.tokenRepo) return;

    const tokenData: ZerodhaTokenData = {
      accessToken,
      expiresAt: nextKiteTokenExpiry(new Date()).toISOString(),
      userId: env.zerodhaUserId,
      apiKey: this.config.apiKey,
    };

    try {
      await this.tokenRepo.saveZerodhaToken(env.zerodhaUserId, tokenData);
      process.env.ZERODHA_ACCESS_TOKEN = accessToken;
    } catch (saveError) {
      logger.warn({ err: saveError }, "Failed to save Zerodha token to repository (non-fatal)");
    }
  }

  /**
   * Automated session generation using Zerodha credentials and TOTP secret.
   * This bypasses the need for manual login/callback flow by:
   * 1. Submitting login credentials to get a request_id
   * 2. Submitting TOTP for 2FA verification
   * 3. Extracting request_token from the login redirect
   * 4. Generating final session with access_token
   */
  private async getAutomatedSession(): Promise<{ access_token: string } | null> {
    if (!this.kite || !this.config.apiSecret) {
      return null;
    }

    const instance = axios.create({ withCredentials: true });
    let cookies: string[] = [];

    // 1. Initial login request
    const loginRes = await instance.post(
      "https://kite.zerodha.com/api/login",
      new URLSearchParams({
        user_id: env.zerodhaUserId,
        password: env.zerodhaPassword,
      }).toString(),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }
    );

    const loginCookies = loginRes.headers["set-cookie"];
    if (loginCookies) {
      cookies = cookies.concat(loginCookies);
    }

    const requestId = loginRes.data?.data?.request_id;
    if (!requestId) {
      throw new Error("Login response missing request_id");
    }

    // 2. Two-factor authentication with TOTP
    const totpToken = authenticator.generate(env.zerodhaTotpSecret);
    const twofaRes = await instance.post(
      "https://kite.zerodha.com/api/twofa",
      new URLSearchParams({
        user_id: env.zerodhaUserId,
        request_id: requestId,
        twofa_value: totpToken,
        skip_session: "true",
      }).toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: cookies.join("; "),
        },
      }
    );

    const twofaCookies = twofaRes.headers["set-cookie"];
    if (twofaCookies) {
      cookies = cookies.concat(twofaCookies);
    }

    // 3. Get request_token via login URL redirect chain
    // The flow is: login URL -> /connect/finish -> callback URL with request_token
    // We need to follow redirects manually to maintain cookies
    let currentUrl = this.kite.getLoginURL();
    let requestToken: string | null = null;
    const maxRedirects = 5;

    for (let i = 0; i < maxRedirects; i++) {
      const redirectRes = await instance.get(currentUrl, {
        maxRedirects: 0,
        validateStatus: (status) => status === 302 || status === 200,
        headers: {
          Cookie: cookies.join("; "),
        },
      });

      const newCookies = redirectRes.headers["set-cookie"];
      if (newCookies) {
        cookies = cookies.concat(newCookies);
      }

      const redirectUrl = redirectRes.headers.location;

      if (!redirectUrl) {
        // Path only: the query carries the login session, and this is logged.
        throw new Error(`Redirect chain ended without request_token at ${new URL(currentUrl).pathname}`);
      }

      try {
        const parsedUrl = new URL(redirectUrl, "https://kite.zerodha.com");
        requestToken = parsedUrl.searchParams.get("request_token");

        if (requestToken) {
          logger.debug({ redirectCount: i + 1 }, "Found request_token in redirect");
          break;
        }
      } catch {
        // URL parsing failed, continue following redirects
      }

      // Follow the redirect
      currentUrl = redirectUrl.startsWith("http")
        ? redirectUrl
        : `https://kite.zerodha.com${redirectUrl}`;

      logger.debug({ redirect: i + 1, path: new URL(currentUrl).pathname }, "Following redirect");
    }

    if (!requestToken) {
      throw new Error("Failed to extract request_token after following redirect chain");
    }

    // 4. Generate final session
    const session = await this.kite.generateSession(requestToken, this.config.apiSecret);
    logger.debug("Generated Zerodha access token");

    return session;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.kiteSessionActive = false;
    this.kite = undefined;
    await this.fallback.disconnect();
  }

  isConnected(): boolean {
    return this.connected;
  }

  async getPositions(): Promise<Trade[]> {
    if (this.kiteSessionActive && this.kite) {
      try {
        const trades = await this.kite.getTrades();
        if (Array.isArray(trades) && trades.length > 0) {
          return trades.map((trade) => this.toDomainTrade(trade));
        }
      } catch (error) {
        logger.warn({ err: error }, "Failed to fetch positions from Zerodha, falling back to paper broker");
      }
    }

    return this.fallback.getPositions();
  }

  async placeOrder(order: BrokerOrderRequest): Promise<BrokerOrderExecution> {
    if (!this.kiteSessionActive || !this.kite) {
      throw new Error("Zerodha session not active; refusing to place order (no paper fallback)");
    }

    try {
      const params = this.buildOrderParams(order);
      const response = await this.kite.placeOrder(this.kite.VARIETY_REGULAR, params);

      return await this.resolveFill(response.order_id, order);
    } catch (error) {
      logger.error({ err: error, symbol: order.symbol, side: order.side }, "Failed to place order via Zerodha");
      throw error;
    }
  }

  private async resolveFill(orderId: string, order: BrokerOrderRequest): Promise<BrokerOrderExecution> {
    const trades = await this.pollOrderTrades(orderId, order.quantity);

    if (trades.length > 0) {
      const { filledQuantity, averagePrice, executedAt } = this.summariseTrades(trades, order.price);
      return {
        id: orderId,
        request: order,
        status: this.resolveStatus(filledQuantity, order.quantity),
        filledQuantity,
        averagePrice,
        executedAt,
      } satisfies BrokerOrderExecution;
    }

    const kiteOrder = await this.getOrderRecord(orderId);

    if (kiteOrder) {
      const { filledQuantity, averagePrice } = this.filledSoFar(kiteOrder, trades);
      const executedAt = this.resolveOrderExecutedAt(kiteOrder);
      // Shares that traded but have no price yet are still to be booked, so the
      // order isn't finished for us, whatever Kite's status says.
      const unpriced = (kiteOrder.filled_quantity ?? 0) > filledQuantity;

      return {
        id: orderId,
        request: order,
        status: unpriced ? "PARTIALLY_FILLED" : this.resolveStatus(filledQuantity, order.quantity, kiteOrder.status),
        filledQuantity,
        averagePrice,
        executedAt,
        message: kiteOrder.status_message ?? undefined,
      } satisfies BrokerOrderExecution;
    }

    logger.warn(
      { orderId, symbol: order.symbol, side: order.side },
      "Zerodha order placed but no fill info available from trades or order history; reconciliation will resolve it",
    );

    return {
      id: orderId,
      request: order,
      status: "PARTIALLY_FILLED",
      filledQuantity: 0,
      averagePrice: order.price ?? 0,
      executedAt: this.dependencies.now(),
    } satisfies BrokerOrderExecution;
  }

  /**
   * Trades of an order just placed. One order can fill in several, so keep
   * asking until they cover the quantity or the attempts run out; what fills
   * after that is followed up through getOrderStatus().
   */
  private async pollOrderTrades(orderId: string, quantity: number): Promise<KiteTrade[]> {
    let trades: KiteTrade[] = [];
    for (let attempt = 1; attempt <= FILL_POLL_ATTEMPTS; attempt += 1) {
      try {
        trades = await this.getOrderTrades(orderId);
        if (this.summariseTrades(trades).filledQuantity >= quantity) {
          return trades;
        }
      } catch (error) {
        logger.warn(
          { err: error, orderId, attempt },
          "Transient error while polling Zerodha order trades",
        );
      }

      if (attempt < FILL_POLL_ATTEMPTS) {
        await this.delay(FILL_POLL_DELAY_MS);
      }
    }

    return trades;
  }

  private async getOrderTrades(orderId: string): Promise<KiteTrade[]> {
    const trades = await this.kite!.getOrderTrades(orderId);
    return Array.isArray(trades) ? trades : [];
  }

  /**
   * Quantity and average price an order has filled so far. Its trades come
   * first: Kite documents the order's own average price for COMPLETE orders
   * only. Shares without a known price are left out rather than booked at ₹0.
   */
  private filledSoFar(record: KiteOrder, trades: KiteTrade[]): { filledQuantity: number; averagePrice: number } {
    const { filledQuantity, averagePrice } = this.summariseTrades(trades);
    const recorded = record.filled_quantity ?? 0;
    if (recorded > filledQuantity && record.average_price > 0) {
      return { filledQuantity: recorded, averagePrice: record.average_price };
    }
    return { filledQuantity, averagePrice };
  }

  private async getOrderRecord(orderId: string): Promise<KiteOrder | undefined> {
    let history: KiteOrder[];
    try {
      history = await this.kite!.getOrderHistory(orderId);
    } catch (error) {
      logger.warn({ err: error, orderId }, "Failed to fetch Zerodha order history");
      return undefined;
    }

    if (!Array.isArray(history) || history.length === 0) {
      return undefined;
    }

    return (
      history.find((entry) => TERMINAL_ORDER_STATUSES.includes(entry.status?.toUpperCase())) ??
      history[history.length - 1]
    );
  }

  async getOrderStatus(orderId: string): Promise<BrokerOrderStatus | null> {
    if (!this.kiteSessionActive || !this.kite) return null;
    const record = await this.getOrderRecord(orderId);
    if (!record) return null;

    let trades: KiteTrade[] = [];
    try {
      trades = await this.getOrderTrades(orderId);
    } catch (error) {
      logger.warn({ err: error, orderId }, "Failed to fetch Zerodha order trades");
    }
    const filled = this.filledSoFar(record, trades);
    return {
      // Finished at the exchange but not all priced yet: ask again.
      open:
        !TERMINAL_ORDER_STATUSES.includes(record.status?.toUpperCase()) ||
        filled.filledQuantity < (record.filled_quantity ?? 0),
      ...filled,
    };
  }

  private resolveStatus(
    filledQuantity: number,
    requestedQuantity: number,
    kiteStatus?: string,
  ): BrokerOrderExecution["status"] {
    // Cancelled after a partial fill is a partial fill: those shares did trade.
    const status = kiteStatus?.toUpperCase();
    if (filledQuantity === 0 && (status === "REJECTED" || status === "CANCELLED")) {
      return "REJECTED";
    }
    if (filledQuantity > 0 && filledQuantity >= requestedQuantity) {
      return "FILLED";
    }
    return "PARTIALLY_FILLED";
  }

  private resolveOrderExecutedAt(order: KiteOrder): Date {
    const candidate = order.exchange_update_timestamp ?? order.exchange_timestamp ?? order.order_timestamp;
    if (candidate) {
      const parsed = new Date(candidate);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
    return this.dependencies.now();
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async cancelOrder(orderId: string): Promise<void> {
    if (this.kiteSessionActive && this.kite) {
      try {
        await this.kite.cancelOrder(this.kite.VARIETY_REGULAR, orderId);
        return;
      } catch (error) {
        logger.warn({ err: error, orderId }, "Failed to cancel Zerodha order, delegating to paper broker");
      }
    }

    await this.fallback.cancelOrder(orderId);
  }

  /**
   * Equity segment's current available balance (`available.live_balance`).
   * Null without a live session: unlike quotes and positions, there is no
   * paper fallback, since a made-up balance could size real orders.
   */
  async getFunds(): Promise<BrokerFunds | null> {
    if (!this.kiteSessionActive || !this.kite) return null;
    try {
      const margins = await this.kite.getMargins("equity");
      const cash = margins?.equity?.available?.live_balance;
      return typeof cash === "number" && Number.isFinite(cash) ? { cash } : null;
    } catch (error) {
      logger.warn({ err: error }, "Failed to fetch Zerodha funds");
      return null;
    }
  }

  /**
   * Net quantity per symbol across delivery holdings and open positions.
   * Holdings: settled + T1 (`quantity`) minus what was already sold today
   * (`used_quantity`). Positions (`net`): everything except negative CNC
   * quantities, which are today's sales of holdings already counted in
   * `used_quantity`. Null without a session or on error (no paper fallback).
   */
  async getHoldings(): Promise<BrokerHolding[] | null> {
    if (!this.kiteSessionActive || !this.kite) return null;
    try {
      const [positions, holdings] = await Promise.all([this.kite.getPositions(), this.kite.getHoldings()]);
      const net = new Map<string, number>();
      const add = (symbol: string, quantity: number) => net.set(symbol, (net.get(symbol) ?? 0) + quantity);
      for (const h of holdings ?? []) add(h.tradingsymbol, (h.quantity ?? 0) - (h.used_quantity ?? 0));
      for (const p of positions?.net ?? []) {
        if (p.product === "CNC" && p.quantity < 0) continue;
        add(p.tradingsymbol, p.quantity ?? 0);
      }
      return [...net].filter(([, quantity]) => quantity !== 0).map(([symbol, quantity]) => ({ symbol, quantity }));
    } catch (error) {
      logger.warn({ err: error }, "Failed to fetch Zerodha holdings/positions");
      return null;
    }
  }

  async getQuote(symbol: string, side: TradeSide): Promise<BrokerOrderQuote | null> {
    if (this.kiteSessionActive && this.kite) {
      try {
        const instrumentKey = `${this.config.defaultExchange}:${symbol}`;
        const quotes = await this.kite.getQuote([instrumentKey]);
        const quote = quotes?.[instrumentKey];

        if (!quote) {
          return this.fallback.getQuote(symbol, side);
        }

        const depthSide = side === "BUY" ? quote.depth.sell : quote.depth.buy;
        const topLevel = depthSide?.[0];
        const limitPrice = topLevel?.price ?? quote.last_price;
        const quantity = topLevel?.quantity ?? quote.last_quantity ?? 1;

        return {
          symbol,
          side,
          limitPrice,
          quantity: Math.max(1, Math.round(quantity)),
          validUntil: new Date(Date.now() + FALLBACK_VALIDITY_MINUTES * 60_000),
        } satisfies BrokerOrderQuote;
      } catch (error) {
        logger.warn({ err: error, symbol }, "Failed to fetch Zerodha quote, using paper broker data");
      }
    }

    return this.fallback.getQuote(symbol, side);
  }

  private buildOrderParams(order: BrokerOrderRequest) {
    if (order.type === "LIMIT" && typeof order.price !== "number") {
      throw new Error(`Limit order for ${order.symbol} requires a price`);
    }

    const exchange = this.config.defaultExchange.toUpperCase() as Exchanges;
    const product = this.config.product.toUpperCase() as KiteProduct;
    const transactionType = order.side as TransactionType;
    const orderType = order.type as KiteOrderType;
    const validity = (this.kite?.VALIDITY_DAY ?? "DAY") as KiteValidity;

    return {
      exchange,
      tradingsymbol: order.symbol,
      transaction_type: transactionType,
      quantity: order.quantity,
      product,
      order_type: orderType,
      validity,
      price: order.price,
      tag: toKiteTag(order.tag),
    };
  }

  private summariseTrades(trades: KiteTrade[], fallbackPrice = 0) {
    if (!trades.length) {
      return {
        filledQuantity: 0,
        averagePrice: fallbackPrice,
        executedAt: this.dependencies.now(),
      };
    }

    const totals = trades.reduce(
      (acc, trade) => {
        const quantity = typeof trade.quantity === "number" && trade.quantity > 0 ? trade.quantity : trade.filled;
        const price = trade.average_price ?? 0;
        return {
          quantity: acc.quantity + quantity,
          notional: acc.notional + price * quantity,
          lastTimestamp: trade.fill_timestamp ?? trade.exchange_timestamp ?? trade.order_timestamp ?? acc.lastTimestamp,
        };
      },
      { quantity: 0, notional: 0, lastTimestamp: this.dependencies.now() },
    );

    const averagePrice = totals.quantity > 0 ? Number((totals.notional / totals.quantity).toFixed(4)) : fallbackPrice;

    return {
      filledQuantity: totals.quantity,
      averagePrice,
      executedAt: new Date(totals.lastTimestamp),
    };
  }

  private toDomainTrade(trade: KiteTrade): Trade {
    const quantity = typeof trade.quantity === "number" && trade.quantity > 0 ? trade.quantity : trade.filled;
    const timestamp = trade.fill_timestamp ?? trade.exchange_timestamp ?? trade.order_timestamp ?? this.dependencies.now();

    return {
      id: trade.trade_id ?? trade.order_id,
      symbol: trade.tradingsymbol,
      side: trade.transaction_type as TradeSide,
      quantity,
      price: trade.average_price ?? 0,
      executedAt: new Date(timestamp),
    } satisfies Trade;
  }
}

export default ZerodhaBroker;
