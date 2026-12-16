import type BrokerClient from "../brokers/BrokerClient";
import type { BrokerOrderExecution } from "../types";
import { fillSince } from "../utils/fills";
import { istDayKey } from "../utils/marketHours";
import { AsyncMutex } from "../util/AsyncMutex";
import logger from "../utils/logger";
import { STOP_LOSS_TAG } from "./StopLossMonitor";
import type TradingEngine from "./TradingEngine";

const CHECK_INTERVAL_MS = 5_000;

export interface OpenOrderMonitorDeps {
    tradingEngine: Pick<TradingEngine, "on" | "recordFill" | "orderFinished">;
    brokerFactory: (userId: string) => Promise<BrokerClient>;
    /** Clock, for tests. */
    now?: () => Date;
}

interface OpenOrder {
    userId: string;
    /** The order, with what the ledger already has of it. */
    booked: BrokerOrderExecution;
    /** IST day it was placed. Orders are valid for that day only. */
    day: string;
}

/**
 * Books the fills that arrive after placeOrder() has returned, so the ledger,
 * and through it the automatic stop-loss, covers every share the account holds.
 *
 * TradingEngine announces each order that hasn't fully filled; this asks the
 * broker about it until it is finished. Open orders are kept in memory only:
 * after a restart, reconciliation reports what wasn't booked.
 */
export class OpenOrderMonitor {
    private readonly orders = new Map<string, OpenOrder>();
    private readonly now: () => Date;
    /** One look at the broker at a time, so a fill can't be booked twice. */
    private readonly mutex = new AsyncMutex();
    private timer?: NodeJS.Timeout;

    constructor(private readonly deps: OpenOrderMonitorDeps) {
        this.now = deps.now ?? (() => new Date());
        deps.tradingEngine.on("order-open", (data: { userId: string; execution: BrokerOrderExecution }) => {
            // StopLossMonitor settles its own sells: it has to know the outcome
            // before it may send another.
            if (data.execution.request.tag?.startsWith(STOP_LOSS_TAG)) return;
            this.orders.set(data.execution.id, {
                userId: data.userId,
                booked: { ...data.execution },
                day: istDayKey(this.now()),
            });
        });
    }

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
        logger.info("OpenOrderMonitor started");
    }

    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    async check(): Promise<void> {
        if (this.mutex.isLocked) return; // a slow broker: don't queue up checks
        await this.mutex.runExclusive(async () => {
            for (const [orderId, order] of this.orders) await this.followUp(orderId, order);
        });
    }

    /**
     * Call off a user's open sells (of one stock, or all) before an emergency
     * sell, which would otherwise sell the same shares again, and book what
     * they did fill. Never throws: one that can't be called off stays open, and
     * TradingEngine.hasOpenSell() says so.
     */
    async cancelSells(userId: string, symbol?: string): Promise<void> {
        await this.mutex.runExclusive(async () => {
            for (const [orderId, order] of this.orders) {
                const { request } = order.booked;
                if (order.userId !== userId || request.side !== "SELL" || (symbol && request.symbol !== symbol)) continue;
                try {
                    const broker = await this.deps.brokerFactory(userId);
                    await broker.cancelOrder(orderId);
                } catch (err) {
                    logger.warn({ err, orderId, userId }, "Could not call off an open sell; it may have finished already");
                }
                await this.followUp(orderId, order);
            }
        });
    }

    private async followUp(orderId: string, order: OpenOrder): Promise<void> {
        try {
            if (await this.settle(orderId, order)) this.finish(orderId, order);
        } catch (err) {
            logger.error({ err, orderId, userId: order.userId }, "Failed to follow up an open order");
        }
        this.giveUpAfterItsDay(orderId, order);
    }

    private finish(orderId: string, { userId, booked: { request } }: OpenOrder): void {
        this.orders.delete(orderId);
        const another = [...this.orders.values()].some(
            (o) => o.userId === userId && o.booked.request.symbol === request.symbol && o.booked.request.side === request.side
        );
        if (!another) this.deps.tradingEngine.orderFinished(userId, request);
    }

    /** Book what has filled since the last look. True once nothing more can fill. */
    private async settle(orderId: string, { userId, booked }: OpenOrder): Promise<boolean> {
        const broker = await this.deps.brokerFactory(userId);
        const status = await broker.getOrderStatus?.(orderId);
        if (!status) return false;

        const fill = fillSince(booked, status);
        if (fill) {
            await this.deps.tradingEngine.recordFill(userId, booked.request, { id: orderId, executedAt: this.now(), ...fill });
            booked.filledQuantity = status.filledQuantity;
            booked.averagePrice = status.averagePrice;
        }
        return !status.open;
    }

    private giveUpAfterItsDay(orderId: string, order: OpenOrder): void {
        const { userId, booked, day } = order;
        if (!this.orders.has(orderId) || istDayKey(this.now()) === day) return;
        this.finish(orderId, order);
        logger.error(
            { orderId, userId, symbol: booked.request.symbol, booked: booked.filledQuantity, ordered: booked.request.quantity },
            "Never learned how this order ended; compare the ledger with the broker"
        );
    }
}

export default OpenOrderMonitor;
