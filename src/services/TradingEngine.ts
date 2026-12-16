import { EventEmitter } from "events";
import type BrokerClient from "../brokers/BrokerClient";
import type { RiskManager } from "./RiskManager";
import type MarketDataService from "./MarketDataService";
import PortfolioService from "./PortfolioService";
import type {
  BrokerOrderExecution,
  BrokerOrderFailure,
  BrokerOrderRequest,
  HistoricalCandle,
  MarketSnapshot,
  PortfolioSnapshot,
  StrategyEvaluationError,
  StrategyExecutionResult,
  StrategySignal,
  Trade,
} from "../types";
import logger from "../utils/logger";
import type BaseStrategy from "../strategies/BaseStrategy";
import type { StrategyAccount } from "../strategies/BaseStrategy";
import type AccountService from "./AccountService";
import { HttpError } from "../utils/HttpError";
import env from "../config/env";

const BROKER_UNAVAILABLE_ALERT_COOLDOWN_MS = 60_000;

export interface TradingEngineOptions {
  brokerFactory: (userId: string) => Promise<BrokerClient>;
  portfolioService: PortfolioService;
  marketData: MarketDataService;
  riskManager: RiskManager;
  /** Needed for `evaluate(..., { withAccount: true })`. */
  accountService?: AccountService;
}

export interface PanicSellResult {
  /** Open positions in the ledger when the panic sell started. */
  openPositions: number;
  /** Symbols fully closed. */
  closed: string[];
  executions: BrokerOrderExecution[];
  failures: BrokerOrderFailure[];
  /** Ledger/broker mismatches and other caveats, for the response. */
  notes: string[];
}

export interface StrategyEvaluationResult {
  strategyId: string;
  snapshot: {
    market: MarketSnapshot;
    portfolio: PortfolioSnapshot;
  };
  executions: StrategyExecutionResult[];
  errors: StrategyEvaluationError[];
}

export class TradingEngine extends EventEmitter {
  private readonly strategies = new Map<string, BaseStrategy>();

  private readonly brokerFactory: (userId: string) => Promise<BrokerClient>;

  private readonly portfolioService: PortfolioService;

  private readonly marketData: MarketDataService;

  private readonly riskManager: RiskManager;

  private readonly accountService?: AccountService;

  private readonly brokerAlertAt = new Map<string, number>();

  /**
   * Stocks with a sell out, as `userId:symbol`, from just before it is placed
   * until nothing more of it can fill. One at a time: the ledger only drops
   * when a sell fills, so a second one could sell the same shares again.
   */
  private readonly openSells = new Set<string>();

  constructor(options: TradingEngineOptions) {
    super();
    this.brokerFactory = options.brokerFactory;
    this.portfolioService = options.portfolioService;
    this.marketData = options.marketData;
    this.riskManager = options.riskManager;
    this.accountService = options.accountService;
  }

  private async ensureBrokerConnected(broker: BrokerClient): Promise<void> {
    if (!broker.isConnected()) {
      await broker.connect();
    }
  }

  registerStrategy(strategy: BaseStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  getStrategies(): BaseStrategy[] {
    return Array.from(this.strategies.values());
  }

  getStrategy(id: string): BaseStrategy | undefined {
    return this.strategies.get(id);
  }

  async evaluate(
    strategyId: string,
    userId: string,
    paramsOverride?: Record<string, unknown>,
    /**
     * `withAccount`: read the account balance from the broker and pass it to
     * the strategy as `context.account` (for "% of equity" sizing). If it
     * can't be read, the strategy gets no account and sizes no buys.
     */
    /**
     * `symbols`: only show the strategy these symbols' ticks (e.g. the
     * WATCHLIST for the no-config default), not everything subscribed.
     */
    options: { bars?: Record<string, HistoricalCandle[]>; withAccount?: boolean; symbols?: string[] } = {},
  ): Promise<StrategyEvaluationResult> {
    const strategy = this.strategies.get(strategyId);
    if (!strategy) {
      throw new HttpError(404, `Unknown strategy ${strategyId}`);
    }

    const errors: StrategyEvaluationError[] = [];

    let activeBroker: BrokerClient;
    try {
      activeBroker = await this.brokerFactory(userId);
      await this.ensureBrokerConnected(activeBroker);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to connect broker";
      errors.push({ stage: "BROKER_CONNECTION", message, details: this.serializeError(error) });
      logger.error(
        { err: error, strategyId, userId },
        "Broker connection failed; skipping evaluation (fail-closed)",
      );
      this.emitBrokerUnavailable(userId, message);

      const marketSnapshot = this.marketData.getSnapshot();
      const portfolioSnapshot = await this.portfolioService.getSnapshot(userId);
      return {
        strategyId,
        snapshot: {
          market: marketSnapshot,
          portfolio: portfolioSnapshot,
        },
        executions: [],
        errors,
      } satisfies StrategyEvaluationResult;
    }

    const fullSnapshot = this.marketData.getSnapshot();
    const allowed = options.symbols ? new Set(options.symbols) : undefined;
    const marketSnapshot = allowed
      ? { ...fullSnapshot, ticks: fullSnapshot.ticks.filter((t) => allowed.has(t.symbol)) }
      : fullSnapshot;
    const portfolioSnapshot = await this.portfolioService.getSnapshot(userId);

    const broker = activeBroker;

    let account: StrategyAccount | undefined;
    if (options.withAccount) {
      account = await this.accountService?.getAccount(userId, broker);
      if (!account) logger.warn({ strategyId, userId, broker: broker.name }, "Account balance unavailable; % sized buys will be skipped");
    }

    // Merge strategy defaults with user overrides
    const strategyDefaults = strategy.getDefaultParams();
    const mergedParams = { ...strategyDefaults, ...paramsOverride };

    let signals: StrategySignal[] = [];
    try {
      signals = await strategy.generateSignals({
        market: marketSnapshot,
        portfolio: portfolioSnapshot,
        broker,
        params: mergedParams,
        userId,
        bars: options.bars,
        account,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to generate strategy signals";
      errors.push({ stage: "SIGNAL_GENERATION", message, details: this.serializeError(error) });
      logger.error({ err: error, strategyId }, "Strategy signal generation failed");
    }

    const executions: StrategyExecutionResult[] = [];
    for (const signal of signals) {
      if (signal.requestedOrders.length === 0) {
        logger.info({ strategyId, userId, reason: signal.skippedReason }, signal.description);
        continue;
      }
      try {
        const executed = await this.executeSignal(userId, broker, signal);
        executions.push(executed);
        if (executed.failures.length > 0) {
          errors.push(
            ...executed.failures.map((failure) => ({
              stage: "EXECUTION" as const,
              message: failure.error,
              details: { request: failure.request },
            } satisfies StrategyEvaluationError)),
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to execute strategy signal";
        errors.push({ stage: "EXECUTION", message, details: { signal, error: this.serializeError(error) } });
        logger.error({ err: error, strategyId, signalId: signal.strategyId }, "Strategy execution failed");
      }
    }

    return {
      strategyId,
      snapshot: {
        market: marketSnapshot,
        portfolio: portfolioSnapshot,
      },
      executions,
      errors,
    };
  }

  async executeSignal(userId: string, broker: BrokerClient, signal: StrategySignal): Promise<StrategyExecutionResult> {
    const executions: BrokerOrderExecution[] = [];
    const failures: BrokerOrderFailure[] = [];

    // Check dry-run mode
    if (env.dryRun) {
      logger.info(
        {
          dryRun: true,
          strategyId: signal.strategyId,
          orders: signal.requestedOrders
        },
        "🔍 DRY RUN: Would execute orders (not executing in dry-run mode)"
      );

      // Return mock executions for dry-run mode
      for (const order of signal.requestedOrders) {
        executions.push({
          id: `dry-run-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          request: order,
          status: "PARTIALLY_FILLED",
          filledQuantity: 0, // No actual fill in dry-run, keep status consistent with simulation
          averagePrice: order.price ?? 0,
          executedAt: new Date(),
        });
      }

      return { signal, executions, failures };
    }

    // Paper buys can't spend more than the paper account holds (the paper
    // broker itself fills anything). Read once per signal, then spent down.
    let paperCash: number | undefined;
    const checksPaperCash = broker.name === "paper" && this.accountService !== undefined;

    // Normal execution
    for (const order of signal.requestedOrders) {
      try {
        // Validation (Risk Checks)
        const portfolioSnapshot = await this.portfolioService.getSnapshot(userId);
        const daily = this.portfolioService.getDailyPnl(userId);
        await this.riskManager.updatePnL(userId, daily.realized, daily.unrealized);
        const openPositionsCount = portfolioSnapshot.positions.filter(p => p.netQuantity !== 0).length;

        const position = portfolioSnapshot.positions.find(p => p.symbol === order.symbol);
        const refPrice = this.marketData.getTick(order.symbol)?.price ?? position?.averageEntryPrice ?? order.price ?? 0;
        const currentPositionValue = (position?.netQuantity ?? 0) * refPrice;

        const riskResult = this.riskManager.checkOrderAllowed(userId, order, daily.unrealized, openPositionsCount, currentPositionValue);
        if (!riskResult.allowed) {
          throw new Error(`Risk check failed: ${riskResult.reason}`);
        }

        if (checksPaperCash && order.side === "BUY") {
          paperCash ??= (await this.accountService!.getAccount(userId, broker))?.cash;
          const cost = refPrice * order.quantity;
          if (paperCash !== undefined && cost > paperCash) {
            throw new Error(`Insufficient paper cash: need ₹${cost.toFixed(2)}, have ₹${paperCash.toFixed(2)}`);
          }
        }

        if (order.side === "SELL" && this.hasOpenSell(userId, order.symbol)) {
          // Not a broken order, so no trade-failed alert: strategies repeat
          // their signal until the position is gone.
          const error = `Another sell of ${order.symbol} is still open`;
          logger.info({ userId, strategyId: signal.strategyId, symbol: order.symbol }, error);
          failures.push({ request: order, error });
          continue;
        }

        this.orderOpened(userId, order);
        let mayStillFill = false;
        try {
          const execution = await broker.placeOrder(order);
          if (execution.status === "REJECTED" && execution.filledQuantity === 0) {
            throw new Error(`Order rejected by broker${execution.message ? `: ${execution.message}` : ""}`);
          }
          mayStillFill = this.mayStillFill(broker, execution);
          if (checksPaperCash && paperCash !== undefined && execution.filledQuantity > 0) {
            paperCash += (order.side === "BUY" ? -1 : 1) * execution.averagePrice * execution.filledQuantity;
          }
          this.riskManager.recordExecution(userId, execution);
          executions.push(execution);

          await this.bookExecution(userId, broker, execution);
        } finally {
          if (!mayStillFill) this.orderFinished(userId, order);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Order execution failed";
        failures.push({ request: order, error: message, details: this.serializeError(error) });
        logger.error({ err: error, symbol: order.symbol, side: order.side }, "Broker order execution failed");
        this.emit("trade-failed", { userId, request: order, error: message });
      }
    }

    return { signal, executions, failures };
  }

  /**
   * Book what an order filled at once, and announce it as open when the rest
   * may still fill, so that OpenOrderMonitor books that too. Announced first:
   * it must be followed up even if the booking fails.
   */
  private async bookExecution(userId: string, broker: BrokerClient, execution: BrokerOrderExecution): Promise<void> {
    if (this.mayStillFill(broker, execution)) {
      this.orderOpened(userId, execution.request);
      this.emit("order-open", { userId, execution });
    }
    if (execution.filledQuantity > 0) {
      await this.recordFill(userId, execution.request, execution);
    }
  }

  private mayStillFill(broker: BrokerClient, execution: BrokerOrderExecution): boolean {
    return execution.status === "PARTIALLY_FILLED" && broker.getOrderStatus !== undefined;
  }

  /** Whether a sell of this stock is out that may still fill. */
  hasOpenSell(userId: string, symbol: string): boolean {
    return this.openSells.has(`${userId}:${symbol}`);
  }

  orderOpened(userId: string, { side, symbol }: BrokerOrderRequest): void {
    if (side === "SELL") this.openSells.add(`${userId}:${symbol}`);
  }

  /** Called by whoever follows an open order up, once nothing more of it can fill. */
  orderFinished(userId: string, { side, symbol }: BrokerOrderRequest): void {
    if (side === "SELL") this.openSells.delete(`${userId}:${symbol}`);
  }

  /**
   * Book a fill in the ledger and announce it. Also used for fills that arrive
   * after placeOrder() returned (see OpenOrderMonitor and StopLossMonitor).
   */
  async recordFill(
    userId: string,
    request: BrokerOrderRequest,
    fill: Pick<BrokerOrderExecution, "id" | "filledQuantity" | "averagePrice" | "executedAt">,
  ): Promise<void> {
    const trade: Trade = {
      id: fill.id,
      symbol: request.symbol,
      side: request.side,
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      executedAt: fill.executedAt,
    };
    await this.portfolioService.recordExternalTrade(userId, trade);
    this.emit("trade-executed", { trade, userId, request });
  }

  private emitBrokerUnavailable(userId: string, error: string): void {
    const now = Date.now();
    const lastAlert = this.brokerAlertAt.get(userId) ?? 0;
    if (now - lastAlert >= BROKER_UNAVAILABLE_ALERT_COOLDOWN_MS) {
      this.brokerAlertAt.set(userId, now);
      this.emit("broker-unavailable", { userId, error });
    }
  }

  private serializeError(error: unknown): unknown {
    if (error instanceof Error) {
      return { message: error.message, stack: error.stack };
    }
    return error;
  }

  /**
   * Close every open position for a user (panic sell).
   *
   * Positions come from the app's own ledger (net quantity per symbol), not
   * from the broker's trade list, which is today's trades (Zerodha) or empty
   * after a restart (paper). Where the broker can report what it really holds
   * (`getHoldings`), each close is capped at that: the app never sells shares
   * the account doesn't hold, and never touches holdings it didn't buy.
   */
  async sellAllPositions(userId: string): Promise<PanicSellResult> {
    const executions: BrokerOrderExecution[] = [];
    const failures: BrokerOrderFailure[] = [];
    const closed: string[] = [];
    const notes: string[] = [];

    const ledger = this.portfolioService.getSnapshot(userId).positions.filter((p) => p.netQuantity !== 0);
    if (ledger.length === 0) return { openPositions: 0, closed, executions, failures, notes };

    const broker = await this.brokerFactory(userId);
    await this.ensureBrokerConnected(broker);

    const trades = this.portfolioService.listTrades(userId); // newest first
    const lastPrice = (symbol: string) => trades.find((t) => t.symbol === symbol)?.price;

    let held: Map<string, number> | undefined;
    try {
      const holdings = await broker.getHoldings?.();
      if (holdings) held = new Map(holdings.map((h) => [h.symbol, h.quantity]));
    } catch (error) {
      logger.warn({ err: error, userId }, "Could not read broker holdings for panic sell; using the ledger only");
    }
    if (broker.getHoldings && !held) notes.push("Broker holdings unavailable: closing the ledger quantities unverified");

    for (const position of ledger) {
      let quantity = position.netQuantity;
      if (held) {
        const brokerQty = held.get(position.symbol) ?? 0;
        // Same direction, and never more than the broker holds.
        const capped = Math.sign(brokerQty) === Math.sign(quantity) ? Math.sign(quantity) * Math.min(Math.abs(quantity), Math.abs(brokerQty)) : 0;
        if (capped !== quantity) {
          notes.push(`${position.symbol}: ledger ${quantity}, broker ${brokerQty}; closing ${capped}`);
          logger.warn({ userId, symbol: position.symbol, ledger: quantity, broker: brokerQty }, "Panic sell: ledger and broker disagree");
        }
        quantity = capped;
      }
      if (quantity === 0) continue;

      const order: BrokerOrderRequest = {
        symbol: position.symbol,
        side: quantity > 0 ? "SELL" : "BUY",
        quantity: Math.abs(quantity),
        type: "MARKET",
        tag: `PANIC-SELL-${Date.now()}`,
        // Reference only: brokers fill MARKET orders at the market; the paper
        // broker uses it when it has no live or prior price (after a restart).
        price: this.marketData.getTick(position.symbol)?.price ?? lastPrice(position.symbol) ?? 0,
      };

      try {
        const execution = await broker.placeOrder(order);
        executions.push(execution);
        await this.bookExecution(userId, broker, execution);
        if (execution.filledQuantity >= order.quantity) closed.push(position.symbol);
        else failures.push({ request: order, error: `Only ${execution.filledQuantity} of ${order.quantity} filled (${execution.status})` });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Panic sell failed";
        failures.push({ request: order, error: message, details: this.serializeError(error) });
        logger.error({ err: error, symbol: position.symbol }, "Failed to close position during panic sell");
      }
    }

    return { openPositions: ledger.length, closed, executions, failures, notes };
  }
}

export default TradingEngine;
