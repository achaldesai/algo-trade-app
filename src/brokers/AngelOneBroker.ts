import { SmartAPI } from "smartapi-javascript";
import type { AngelOneOrderBookEntry, AngelOnePosition, OrderParams } from "smartapi-javascript";
import { authenticator } from "otplib";
import PaperBroker from "./PaperBroker";
import type BrokerClient from "./BrokerClient";
import type { BrokerOrderQuote, BrokerOrderStatus } from "./BrokerClient";
import type {
  BrokerOrderExecution,
  BrokerOrderRequest,
  Trade,
  TradeSide,
} from "../types";
import { getInstrumentMasterService } from "../services/InstrumentMasterService";
import logger from "../utils/logger";

export interface AngelOneBrokerConfig {
  apiKey: string;
  clientId: string;
  password: string;
  totpSecret?: string;
  defaultExchange: string; // NSE, BSE, etc.
  productType: string; // DELIVERY, INTRADAY, MARGIN, etc.
}

export interface AngelOneBrokerDependencies {
  createClient: (apiKey: string) => typeof SmartAPI.prototype;
  now: () => Date;
}

const DEFAULT_DEPENDENCIES: AngelOneBrokerDependencies = {
  createClient: (apiKey: string) => new SmartAPI({ api_key: apiKey }),
  now: () => new Date(),
};

const FALLBACK_VALIDITY_MINUTES = 30;

const TERMINAL_ORDER_STATUSES = ["complete", "rejected", "cancelled"];

/**
 * Angel One broker implementation with paper trading fallback
 * Provides free order execution for Indian markets via Angel One SmartAPI
 */
export class AngelOneBroker implements BrokerClient {
  public readonly name = "angelone";

  private readonly fallback = new PaperBroker();
  private readonly dependencies: AngelOneBrokerDependencies;
  private readonly config: AngelOneBrokerConfig;

  private smartApi?: typeof SmartAPI.prototype;
  private connected = false;
  private authenticated = false;

  constructor(
    config: AngelOneBrokerConfig,
    dependencies: AngelOneBrokerDependencies = DEFAULT_DEPENDENCIES
  ) {
    this.config = config;
    this.dependencies = dependencies;
  }

  /**
   * Log in to Angel One. Rejects when no session can be established, so a
   * connected broker is always one that can place orders.
   */
  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (!this.config.apiKey || !this.config.clientId || !this.config.password) {
      throw new Error("Angel One broker not connected: missing credentials");
    }

    await this.fallback.connect();

    try {
      this.smartApi = this.dependencies.createClient(this.config.apiKey);
      // Angel One no longer accepts the token. This broker can't trade any
      // more; BrokerFactory makes a new one.
      this.smartApi.setSessionExpiryHook(() => {
        this.connected = false;
        this.authenticated = false;
      });
      await this.authenticate();
      this.connected = true;
      logger.info({ broker: this.name }, "Angel One broker connected successfully");
    } catch (error) {
      this.smartApi = undefined;
      this.authenticated = false;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.smartApi && this.authenticated) {
      try {
        await this.smartApi.logOut();
      } catch (error) {
        logger.warn({ err: error }, "Error during Angel One logout");
      }
    }

    this.connected = false;
    this.authenticated = false;
    this.smartApi = undefined;
    await this.fallback.disconnect();
  }

  isConnected(): boolean {
    return this.connected;
  }

  async getPositions(): Promise<Trade[]> {
    if (this.authenticated && this.smartApi) {
      try {
        const response = await this.smartApi.getPosition();

        if (response.status && Array.isArray(response.data)) {
          return response.data
            .filter((pos: AngelOnePosition) => pos.netqty && pos.netqty !== "0")
            .map((pos: AngelOnePosition) => this.toDomainTrade(pos));
        }
      } catch (error) {
        logger.warn(
          { err: error },
          "Failed to fetch positions from Angel One, falling back to paper broker"
        );
      }
    }

    return this.fallback.getPositions();
  }

  async placeOrder(order: BrokerOrderRequest): Promise<BrokerOrderExecution> {
    if (!this.authenticated || !this.smartApi) {
      throw new Error("Angel One session not active; refusing to place order (no paper fallback)");
    }

    try {
      const params = await this.buildOrderParams(order);
      const response = await this.smartApi.placeOrder(params);

      if (!response.status || !response.data?.orderid) {
        throw new Error(
          `Order placement failed: ${response.message || JSON.stringify(response)}`
        );
      }

      const orderId = response.data.orderid;

      // Fetch order details to get fill information
      const orderDetails = await this.getOrderDetails(orderId);

      const execution: BrokerOrderExecution = {
        id: orderId,
        request: order,
        status: orderDetails.status,
        filledQuantity: orderDetails.filledQuantity,
        averagePrice: orderDetails.averagePrice,
        executedAt: orderDetails.executedAt,
      };

      logger.info(
        { orderId, symbol: order.symbol, side: order.side, status: execution.status },
        "Angel One order executed"
      );

      return execution;
    } catch (error) {
      logger.error(
        { err: error, symbol: order.symbol, side: order.side },
        "Failed to place order via Angel One"
      );
      throw error;
    }
  }

  async cancelOrder(orderId: string): Promise<void> {
    if (this.authenticated && this.smartApi) {
      try {
        const response = await this.smartApi.cancelOrder({
          variety: "NORMAL",
          orderid: orderId,
        });

        if (response.status) {
          logger.info({ orderId }, "Angel One order cancelled successfully");
          return;
        }

        throw new Error(`Cancel failed: ${response.message || JSON.stringify(response)}`);
      } catch (error) {
        logger.warn({ err: error, orderId }, "Failed to cancel Angel One order, delegating to paper broker");
      }
    }

    await this.fallback.cancelOrder(orderId);
  }

  async getQuote(symbol: string, side: TradeSide): Promise<BrokerOrderQuote | null> {
    if (this.authenticated && this.smartApi) {
      try {
        // Angel One requires exchange and symbol token
        const symbolToken = await this.getSymbolToken(symbol);

        const response = await this.smartApi.getQuote({
          mode: "FULL",
          exchangeTokens: {
            [this.config.defaultExchange]: [symbolToken],
          },
        });

        if (!response.status || !response.data?.fetched) {
          return this.fallback.getQuote(symbol, side);
        }

        const quoteData = response.data.fetched[0];
        const depth = quoteData.depth;

        // Get best bid/ask based on side
        const price =
          side === "BUY"
            ? depth?.sell?.[0]?.price || quoteData.ltp
            : depth?.buy?.[0]?.price || quoteData.ltp;

        const quantity =
          side === "BUY"
            ? depth?.sell?.[0]?.quantity || 1
            : depth?.buy?.[0]?.quantity || 1;

        return {
          symbol,
          side,
          limitPrice: Number(price),
          quantity: Math.max(1, Math.round(quantity)),
          validUntil: new Date(Date.now() + FALLBACK_VALIDITY_MINUTES * 60_000),
        };
      } catch (error) {
        logger.warn(
          { err: error, symbol },
          "Failed to fetch Angel One quote, using paper broker data"
        );
      }
    }

    return this.fallback.getQuote(symbol, side);
  }

  /**
   * Authenticate with Angel One SmartAPI
   */
  private async authenticate(): Promise<void> {
    if (!this.smartApi) {
      throw new Error("SmartAPI client not initialized");
    }

    try {
      // Generate TOTP if secret is provided
      const totp = this.config.totpSecret
        ? this.generateTOTP(this.config.totpSecret)
        : undefined;

      logger.debug({ totp }, "Generate TOTP result.");

      const response = await this.smartApi.generateSession(
        this.config.clientId,
        this.config.password,
        totp
      );

      if (response.status && response.data?.jwtToken) {
        this.smartApi.setAccessToken(response.data.jwtToken);
        this.authenticated = true;
        logger.info("Angel One authentication successful");
      } else {
        throw new Error("Authentication failed: " + JSON.stringify(response));
      }
    } catch (error) {
      logger.error({ err: error }, "Failed to authenticate with Angel One");
      throw error;
    }
  }

  /**
   * Build order parameters in Angel One format
   */
  private async buildOrderParams(order: BrokerOrderRequest): Promise<OrderParams> {
    if (order.type === "LIMIT" && typeof order.price !== "number") {
      throw new Error(`Limit order for ${order.symbol} requires a price`);
    }

    return {
      variety: "NORMAL",
      tradingsymbol: order.symbol,
      symboltoken: await this.getSymbolToken(order.symbol),
      transactiontype: order.side,
      exchange: this.config.defaultExchange,
      ordertype: order.type,
      producttype: this.config.productType,
      duration: "DAY",
      price: order.price ? order.price.toString() : "0",
      quantity: order.quantity.toString(),
      tag: order.tag,
    };
  }

  /**
   * Fill state of an order Angel One just accepted. If that can't be read, or
   * the order is still working, it is reported as not filled *yet*: calling it
   * rejected (or throwing) would invite a duplicate order.
   */
  private async getOrderDetails(orderId: string): Promise<{
    status: BrokerOrderExecution["status"];
    filledQuantity: number;
    averagePrice: number;
    executedAt: Date;
  }> {
    let order: AngelOneOrderBookEntry | undefined;
    try {
      order = await this.findOrder(orderId);
    } catch (error) {
      logger.error({ err: error, orderId }, "Failed to get order details");
    }

    const filledQuantity = parseInt(order?.filledshares || "0", 10);
    const totalQuantity = parseInt(order?.quantity || "0", 10);
    const refused = ["rejected", "cancelled"].includes(order?.status?.toLowerCase() ?? "");

    let status: BrokerOrderExecution["status"] = "PARTIALLY_FILLED";
    if (filledQuantity > 0 && filledQuantity === totalQuantity) {
      status = "FILLED";
    } else if (filledQuantity === 0 && refused) {
      status = "REJECTED";
    }

    return {
      status,
      filledQuantity,
      averagePrice: parseFloat(order?.averageprice || "0"),
      executedAt: order?.updatetime
        ? new Date(order.updatetime)
        : this.dependencies.now(),
    };
  }

  async getOrderStatus(orderId: string): Promise<BrokerOrderStatus | null> {
    if (!this.authenticated) return null;
    try {
      const order = await this.findOrder(orderId);
      if (!order) return null;
      return {
        open: !TERMINAL_ORDER_STATUSES.includes(order.status?.toLowerCase() ?? ""),
        filledQuantity: parseInt(order.filledshares || "0", 10),
        averagePrice: parseFloat(order.averageprice || "0"),
      };
    } catch (error) {
      logger.warn({ err: error, orderId }, "Failed to fetch Angel One order status");
      return null;
    }
  }

  private async findOrder(orderId: string): Promise<AngelOneOrderBookEntry | undefined> {
    const response = await this.smartApi?.getOrderBook();
    if (!response?.status || !Array.isArray(response.data)) {
      throw new Error("Failed to fetch order book");
    }
    return response.data.find((o: AngelOneOrderBookEntry) => o.orderid === orderId);
  }

  /**
   * Convert Angel One position to domain Trade
   */
  private toDomainTrade(position: AngelOnePosition): Trade {
    const quantity = Math.abs(parseInt(position.netqty || "0", 10));
    const price = parseFloat(position.netprice || position.avgnetprice || "0");

    return {
      id: position.symboltoken || `${position.tradingsymbol}-${Date.now()}`,
      symbol: position.tradingsymbol,
      side: parseInt(position.netqty, 10) > 0 ? "BUY" : "SELL",
      quantity,
      price,
      executedAt: this.dependencies.now(),
    };
  }

  /**
   * Get symbol token for a given symbol
   * Uses cached instrument master service; loads it if needed
   */
  private async getSymbolToken(symbol: string): Promise<string> {
    const instrumentService = getInstrumentMasterService();

    if (!instrumentService.isReady()) {
      try {
        await instrumentService.loadInstrumentMaster();
      } catch (error) {
        logger.error({ err: error, symbol }, "Failed to load instrument master");
        throw new Error(`Cannot fetch token for ${symbol}: instrument master not loaded`);
      }
    }

    const token = instrumentService.getToken(symbol, this.config.defaultExchange);

    if (!token) {
      logger.error({ symbol }, "Symbol token not found");
      throw new Error(`Symbol token not found for ${symbol}`);
    }

    return token;
  }

  /**
   * Generate TOTP for two-factor authentication
   */
  private generateTOTP(secret: string): string {
    try {
      const token = authenticator.generate(secret);
      logger.debug("TOTP generated successfully");
      return token;
    } catch (error) {
      logger.error({ err: error }, "Failed to generate TOTP");
      throw new Error("Failed to generate TOTP code");
    }
  }
}

export default AngelOneBroker;
