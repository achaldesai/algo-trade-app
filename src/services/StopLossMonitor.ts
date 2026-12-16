import { EventEmitter } from "events";
import type { MarketTick, BrokerOrderRequest, Trade } from "../types";
import type BrokerClient from "../brokers/BrokerClient";
import type MarketDataService from "./MarketDataService";
import type TradingEngine from "./TradingEngine";
import type { StopLossConfig } from "../db/repositories/StopLossRepo";
import type { StopLossRepo } from "../db/repositories/StopLossRepo";
import type { OpenOrderRepo } from "../db/repositories/OpenOrderRepo";
import type { RiskManager } from "./RiskManager";
import { fillSince } from "../utils/fills";
import { istDayKey } from "../utils/marketHours";
import logger from "../utils/logger";
import env from "../config/env";

export interface StopLossMonitorOptions {
    marketDataService: MarketDataService;
    tradingEngine: TradingEngine;
    stopLossRepository: StopLossRepo;
    riskManager: RiskManager;
    brokerFactory?: (userId: string) => Promise<BrokerClient>;
    /** Calls off a strategy's open sells of a stock (OpenOrderMonitor). */
    cancelSells?: (userId: string, symbol: string) => Promise<void>;
    /** Where OpenOrderMonitor saves open orders; kept up to date with this monitor's own. */
    openOrderRepository?: Pick<OpenOrderRepo, "save" | "delete">;
    /** Clock in ms, for tests. */
    now?: () => number;
}

export const STOP_LOSS_TAG = "STOP-LOSS";

/**
 * Pause after a sell that didn't fully fill, before sending another or asking
 * the broker again: a stop stays breached, so every tick would otherwise retry.
 */
const RETRY_DELAY_MS = 10_000;

/** Shorter pause while another sell of the same shares is in the way. */
const OTHER_SELL_DELAY_MS = 1_000;

/** A stop-loss order that hadn't fully filled when placeOrder() returned. */
interface UnsettledOrder {
    userId: string;
    orderId: string;
    request: BrokerOrderRequest;
    /** Part of it already booked in the ledger. */
    filledQuantity: number;
    averagePrice: number;
    /** IST day it was placed. Orders are valid for that day only. */
    day: string;
    event: StopLossTriggeredEvent;
}

type TradeFill = Pick<Trade, "symbol" | "side" | "quantity" | "price">;

export interface StopLossTriggeredEvent {
    config: StopLossConfig;
    triggerPrice: number;
    triggerTime: Date;
}

/**
 * StopLossMonitor - Monitors market ticks and executes stop-loss orders
 * 
 * Responsibilities:
 * - Subscribe to MarketDataService tick events
 * - Check each tick against active stop-losses
 * - Execute MARKET SELL orders when stop-loss is breached
 * - Keep the stop armed for whatever quantity didn't sell, without sending a
 *   second order while the first may still fill
 * - Support trailing stop-loss (updates high water mark on price increase)
 * - Auto-create stop-losses when positions are opened
 */
export class StopLossMonitor extends EventEmitter {
    private readonly marketDataService: MarketDataService;
    private readonly tradingEngine: TradingEngine;
    private readonly repository: StopLossRepo;
    private readonly riskManager: RiskManager;
    private readonly brokerFactory?: (userId: string) => Promise<BrokerClient>;
    private readonly cancelSells?: (userId: string, symbol: string) => Promise<void>;
    private readonly openOrderRepository?: Pick<OpenOrderRepo, "save" | "delete">;
    private readonly symbolQueues = new Map<string, Promise<void>>();
    private readonly tickQueues = new Map<string, Promise<void>>();
    /** After a restart OpenOrderMonitor follows these up instead. */
    private readonly unsettledOrders = new Map<string, UnsettledOrder>();
    private readonly retryAt = new Map<string, number>();
    private readonly now: () => number;

    private isMonitoring = false;
    private readonly DEFAULT_TRAILING_PERCENT = env.defaultTrailingStopPercent;

    constructor(options: StopLossMonitorOptions) {
        super();
        this.marketDataService = options.marketDataService;
        this.tradingEngine = options.tradingEngine;
        this.repository = options.stopLossRepository;
        this.riskManager = options.riskManager;
        this.brokerFactory = options.brokerFactory;
        this.cancelSells = options.cancelSells;
        this.openOrderRepository = options.openOrderRepository;
        this.now = options.now ?? Date.now;
        // Not tied to start()/stop(): an order can fill after trading was
        // stopped, and its stop must still cover exactly the shares held.
        this.tradingEngine.on("trade-executed", this.handleTradeExecuted);
    }

    /**
     * Handle trade execution - auto-create or update stop-losses
     */
    private handleTradeExecuted = async (data: { trade: Trade, userId: string, request?: BrokerOrderRequest }): Promise<void> => {
        // The monitor takes its own sells off the stop itself (even if it is
        // stopped while the order is out); doing it here too would count twice.
        if (data.request?.tag?.startsWith(STOP_LOSS_TAG)) return;
        await this.queueTradeUpdate(data.userId, data.trade);
    };

    /**
     * Uses promise-chaining queue per symbol to ensure trades are processed
     * in order without dropping any updates.
     */
    private async queueTradeUpdate(userId: string, trade: TradeFill): Promise<void> {
        const queueKey = `${userId}:${trade.symbol}`;
        const existing = this.symbolQueues.get(queueKey) ?? Promise.resolve();
        const next = existing
            .then(() => this.processTradeUpdate(userId, trade))
            .catch(err => {
                logger.error({ err, trade, userId }, "Failed to process trade for stop-loss");
            })
            .finally(() => {
                // Clean up if this is still the current promise (prevents memory leak)
                if (this.symbolQueues.get(queueKey) === next) {
                    this.symbolQueues.delete(queueKey);
                }
            });
        this.symbolQueues.set(queueKey, next);
        await next;
    }

    /**
     * Process a single trade update (called within queue)
     */
    private async processTradeUpdate(userId: string, trade: TradeFill): Promise<void> {
        if (trade.side === "BUY") {
            // While stopped, existing stops follow the position but none are created.
            if (!this.isMonitoring && !this.repository.get(userId, trade.symbol)) return;
            await this.onPositionOpened(userId, trade);
        } else {
            await this.onPositionReduced(userId, trade);
        }
    }

    /**
     * Start monitoring
     */
    start(): void {
        if (this.isMonitoring) {
            logger.info("StopLossMonitor already running");
            return;
        }

        this.isMonitoring = true;
        this.marketDataService.on("tick", this.handleTick);
        logger.info("StopLossMonitor started");
    }

    /**
     * Stop monitoring
     */
    stop(): void {
        if (!this.isMonitoring) return;

        this.isMonitoring = false;
        this.marketDataService.off("tick", this.handleTick);
        logger.info("StopLossMonitor stopped");
    }

    /**
     * Check if monitoring is active
     */
    isRunning(): boolean {
        return this.isMonitoring;
    }

    /**
     * Get all active stop-losses
     */
    getAll(userId?: string): StopLossConfig[] {
        // Simple fallback until repository has a get-all-without-userid method, 
        // normally we should be scoping these by user anyway.
        if (userId) return this.repository.getAll(userId);
        return []; // Getting all for ALL users via this method is likely unwanted
    }

    /**
     * Get stop-loss for a specific symbol
     */
    get(userId: string, symbol: string): StopLossConfig | undefined {
        return this.repository.get(userId, symbol);
    }

    /**
     * Create or update a stop-loss for a position
     */
    async setStopLoss(
        userId: string,
        symbol: string,
        options: {
            entryPrice: number;
            quantity: number;
            stopLossPrice?: number;
            type?: "FIXED" | "TRAILING";
            trailingPercent?: number;
        }
    ): Promise<StopLossConfig> {
        const riskLimits = this.riskManager.getStatus(userId).limits;
        const defaultStopLossPercent = riskLimits.stopLossPercent;

        const type = options.type ?? "FIXED";
        const trailingPercent = options.trailingPercent ?? defaultStopLossPercent;

        // Calculate stop-loss price
        let stopLossPrice: number;
        if (options.stopLossPrice !== undefined) {
            stopLossPrice = options.stopLossPrice;
        } else {
            // Default: entry price - stopLossPercent%
            stopLossPrice = options.entryPrice * (1 - defaultStopLossPercent / 100);
        }

        const config: StopLossConfig = {
            symbol: symbol.toUpperCase(),
            userId,
            entryPrice: options.entryPrice,
            stopLossPrice: Number(stopLossPrice.toFixed(2)),
            quantity: options.quantity,
            type,
            trailingPercent: type === "TRAILING" ? trailingPercent : undefined,
            highWaterMark: type === "TRAILING" ? options.entryPrice : undefined,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        await this.repository.save(config);

        logger.info(
            { symbol: config.symbol, entryPrice: config.entryPrice, stopLossPrice: config.stopLossPrice, type },
            "Stop-loss set"
        );

        return config;
    }

    /**
     * Remove stop-loss for a symbol
     */
    async removeStopLoss(userId: string, symbol: string): Promise<void> {
        await this.repository.delete(userId, symbol);
    }

    /**
     * Auto-create stop-loss when a position is opened
     * Called by TradingEngine after trade execution
     */
    async onPositionOpened(userId: string, trade: TradeFill): Promise<void> {
        if (trade.side !== "BUY") {
            // Only set stop-loss for LONG positions (BUY entries)
            // For SHORT positions, we'd need a stop-loss above entry (future enhancement)
            return;
        }

        // Check if we already have a stop-loss for this symbol
        const existing = this.repository.get(userId, trade.symbol);
        if (existing) {
            // Update quantity if adding to position
            const newQuantity = existing.quantity + trade.quantity;
            // Recalculate average entry price
            const totalCost = (existing.entryPrice * existing.quantity) + (trade.price * trade.quantity);
            const newEntryPrice = totalCost / newQuantity;

            await this.setStopLoss(userId, trade.symbol, {
                entryPrice: newEntryPrice,
                quantity: newQuantity,
                type: existing.type,
                trailingPercent: existing.trailingPercent,
            });
        } else {
            // Create new stop-loss
            await this.setStopLoss(userId, trade.symbol, {
                entryPrice: trade.price,
                quantity: trade.quantity,
            });
        }
    }

    /**
     * Adjust stop-loss when a position is reduced
     */
    async onPositionReduced(userId: string, trade: TradeFill): Promise<void> {
        if (trade.side !== "SELL") return;

        const existing = this.repository.get(userId, trade.symbol);
        if (!existing) return;

        const newQuantity = existing.quantity - trade.quantity;

        if (newQuantity <= 0) {
            // Position fully closed - remove stop-loss
            await this.removeStopLoss(userId, trade.symbol);
        } else {
            // Update quantity
            existing.quantity = newQuantity;
            existing.updatedAt = new Date();
            await this.repository.save(existing);
        }
    }

    /**
     * Handle incoming market tick
     * Uses promise-queue pattern to process ticks in order without dropping any.
     */
    private handleTick = async (tick: MarketTick): Promise<void> => {
        const existing = this.tickQueues.get(tick.symbol) ?? Promise.resolve();
        const next = existing
            .then(() => this.processTickForSymbol(tick))
            .catch(err => {
                logger.error({ err, symbol: tick.symbol }, "Error processing stop-loss tick");
            })
            .finally(() => {
                // Clean up if this is still the current promise (prevents memory leak)
                if (this.tickQueues.get(tick.symbol) === next) {
                    this.tickQueues.delete(tick.symbol);
                }
            });
        this.tickQueues.set(tick.symbol, next);
        await next;
    };

    /**
     * Process a single tick for stop-loss evaluation (called within queue)
     */
    private async processTickForSymbol(tick: MarketTick): Promise<void> {
        for (const [key, order] of this.unsettledOrders) {
            if (order.request.symbol === tick.symbol && !this.isWaiting(key)) await this.settleOrder(key, order);
        }

        const configs = this.repository.getBySymbol(tick.symbol);
        if (configs.length === 0) return;

        for (const config of configs) {
            let currentConfig = config;

            // Check for trailing stop update
            if (currentConfig.type === "TRAILING" && tick.price > (currentConfig.highWaterMark ?? currentConfig.entryPrice)) {
                await this.updateTrailingStop(currentConfig, tick.price);
                // Refresh config after update to check breach against NEW stop loss price
                const updated = this.repository.get(config.userId, tick.symbol);
                if (!updated) {
                    logger.warn({ symbol: tick.symbol, userId: config.userId }, "Stop-loss config disappeared during trailing update");
                    continue; // use continue instead of return, other users' stop losses may remain
                }
                currentConfig = updated;
            }

            // Check if stop-loss is breached
            const key = `${config.userId}:${config.symbol}`;
            if (tick.price <= currentConfig.stopLossPrice && !this.unsettledOrders.has(key) && !this.isWaiting(key)) {
                const unsold = await this.clearOtherSells(key, currentConfig);
                // Pass true to skip lock check because queue already serializes access
                if (unsold) await this.executeStopLoss(unsold, tick, true);
            }
        }
    }

    /**
     * Update trailing stop high water mark
     */
    private async updateTrailingStop(config: StopLossConfig, currentPrice: number): Promise<void> {
        const trailingPercent = config.trailingPercent ?? this.DEFAULT_TRAILING_PERCENT;
        const newStopLossPrice = currentPrice * (1 - trailingPercent / 100);

        // Only update if the new stop-loss is higher (trailing up)
        if (newStopLossPrice > config.stopLossPrice) {
            const updated: StopLossConfig = {
                ...config,
                highWaterMark: currentPrice,
                stopLossPrice: Number(newStopLossPrice.toFixed(2)),
                updatedAt: new Date(),
            };

            await this.repository.save(updated);

            logger.debug(
                { symbol: config.symbol, newHighWaterMark: currentPrice, newStopLoss: updated.stopLossPrice },
                "Trailing stop updated"
            );
        }
    }

    private isWaiting(key: string): boolean {
        return this.now() < (this.retryAt.get(key) ?? 0);
    }

    /**
     * A strategy's sell of the same shares may still be out. Call it off and
     * return the stop for what it left; undefined if nothing is left, or if it
     * may still fill, in which case the stop tries again shortly.
     */
    private async clearOtherSells(key: string, config: StopLossConfig): Promise<StopLossConfig | undefined> {
        const { userId, symbol } = config;
        if (!this.tradingEngine.hasOpenSell(userId, symbol)) return config;

        await this.cancelSells?.(userId, symbol);
        await this.symbolQueues.get(key); // what it did sell is being taken off the stop
        if (this.tradingEngine.hasOpenSell(userId, symbol)) {
            this.retryAt.set(key, this.now() + OTHER_SELL_DELAY_MS);
            logger.warn({ userId, symbol }, "Stop-loss breached, but another sell of these shares is still open; waiting for it");
            return undefined;
        }
        return this.repository.get(userId, symbol);
    }

    /**
     * Find out what became of an order that hadn't fully filled: book what has
     * filled since, and once it is finished let the stop fire again for the rest.
     */
    private async settleOrder(key: string, order: UnsettledOrder): Promise<void> {
        const { userId, orderId, request, event } = order;
        this.retryAt.set(key, this.now() + RETRY_DELAY_MS);

        try {
            const broker = await this.brokerFactory?.(userId);
            const status = await broker?.getOrderStatus?.(orderId);
            if (!status) {
                if (istDayKey(new Date(this.now())) !== order.day) {
                    logger.error(
                        { symbol: request.symbol, userId, orderId, booked: order.filledQuantity, ordered: request.quantity },
                        "Never learned how a stop-loss order ended; the stop can fire again. Compare the ledger with the broker"
                    );
                    await this.forgetOrder(key, order);
                    return;
                }
                logger.error(
                    { symbol: request.symbol, orderId },
                    "Can't tell whether the last stop-loss order filled; not sending another until the broker says"
                );
                return;
            }

            const fill = fillSince(order, status);
            if (fill) {
                await this.tradingEngine.recordFill(userId, request, { id: orderId, executedAt: new Date(), ...fill });
                order.filledQuantity = status.filledQuantity;
                order.averagePrice = status.averagePrice;
                await this.queueTradeUpdate(userId, { symbol: request.symbol, side: request.side, quantity: fill.filledQuantity, price: fill.averagePrice });
            }
            if (status.open) {
                if (fill) await this.openOrderRepository?.save({ orderId, userId, request, filledQuantity: order.filledQuantity, averagePrice: order.averagePrice, day: order.day });
                return;
            }

            await this.forgetOrder(key, order);
            if (order.filledQuantity >= request.quantity) {
                this.emit("stop-loss-executed", {
                    ...event,
                    execution: { id: orderId, request, status: "FILLED", filledQuantity: order.filledQuantity, averagePrice: order.averagePrice, executedAt: new Date() },
                });
            }
        } catch (error) {
            logger.error({ err: error, symbol: request.symbol, orderId }, "Failed to follow up a stop-loss order");
        }
    }

    private async forgetOrder(key: string, { userId, orderId, request }: UnsettledOrder): Promise<void> {
        this.unsettledOrders.delete(key);
        this.retryAt.delete(key);
        this.tradingEngine.orderFinished(userId, request);
        await this.openOrderRepository?.delete(orderId);
    }

    /**
     * Execute stop-loss - sell the position. The stop is only reduced by what
     * actually sold, so it stays armed for the rest.
     */
    private async executeStopLoss(config: StopLossConfig, tick: MarketTick, skipLockCheck = false): Promise<void> {
        const event: StopLossTriggeredEvent = {
            config,
            triggerPrice: tick.price,
            triggerTime: tick.timestamp,
        };

        // Emit event before execution
        this.emit("stop-loss-triggered", event);

        logger.warn(
            {
                symbol: config.symbol,
                stopLossPrice: config.stopLossPrice,
                triggerPrice: tick.price,
                quantity: config.quantity
            },
            "🛑 STOP-LOSS TRIGGERED - Executing market sell"
        );

        // Create market sell order
        const order: BrokerOrderRequest = {
            symbol: config.symbol,
            side: "SELL",
            quantity: config.quantity,
            type: "MARKET",
            price: 0, // Market order - no price
            tag: `${STOP_LOSS_TAG}-${Date.now()}`,
        };

        // Note: The skipLockCheck parameter is now only used for logging; 
        // the tickQueues pattern handles serialization automatically.
        if (!skipLockCheck) {
            logger.debug({ symbol: config.symbol }, "Executing stop-loss (not called from tick queue)");
        }

        // Cleared below once everything sold.
        const key = `${config.userId}:${config.symbol}`;
        this.retryAt.set(key, this.now() + RETRY_DELAY_MS);

        try {
            if (!this.brokerFactory) {
                throw new Error("StopLossMonitor: brokerFactory not configured");
            }
            const broker: BrokerClient = await this.brokerFactory(config.userId);

            // Execute via TradingEngine (bypasses normal risk checks for emergency exit)
            const signal = {
                strategyId: "stop-loss-monitor",
                description: `Stop-loss triggered at ${tick.price} (stop: ${config.stopLossPrice})`,
                requestedOrders: [order],
            };

            const result = await this.tradingEngine.executeSignal(
                config.userId,
                broker,
                signal
            );

            const execution = result.executions.at(0);
            const sold = execution?.filledQuantity ?? 0;
            if (execution && sold > 0) {
                await this.queueTradeUpdate(config.userId, { symbol: config.symbol, side: "SELL", quantity: sold, price: execution.averagePrice });
            }

            if (sold >= order.quantity) {
                this.retryAt.delete(key);
                logger.info({ symbol: config.symbol, execution }, "Stop-loss order executed successfully");
                this.emit("stop-loss-executed", { ...event, execution });
                return;
            }

            // No execution means the broker refused it outright. Anything else
            // may still be working at the exchange.
            if (execution) {
                this.unsettledOrders.set(key, {
                    userId: config.userId,
                    orderId: execution.id,
                    request: order,
                    filledQuantity: sold,
                    averagePrice: execution.averagePrice,
                    day: istDayKey(new Date(this.now())),
                    event,
                });
            }
            logger.error(
                { symbol: config.symbol, sold, unsold: order.quantity - sold, failures: result.failures },
                "Stop-loss order didn't fully fill; the stop stays armed for the rest"
            );
            this.emit("stop-loss-failed", { ...event, failures: result.failures });
        } catch (error) {
            logger.error({ err: error, symbol: config.symbol }, "Failed to execute stop-loss order");
            this.emit("stop-loss-error", { ...event, error });
        }
    }

    /**
     * Get status summary
     */
    getStatus(userId?: string): {
        monitoring: boolean;
        activeStopLosses: number;
        stopLosses: StopLossConfig[];
    } {
        const stopLosses = userId ? this.repository.getAll(userId) : [];
        return {
            monitoring: this.isMonitoring,
            activeStopLosses: stopLosses.length,
            stopLosses,
        };
    }
}

export default StopLossMonitor;
