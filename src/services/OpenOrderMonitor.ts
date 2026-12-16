import type BrokerClient from "../brokers/BrokerClient";
import type { OpenOrderRecord } from "../db/DatabaseManager";
import type { OpenOrderRepo } from "../db/repositories/OpenOrderRepo";
import type { BrokerOrderExecution } from "../types";
import { fillSince } from "../utils/fills";
import { istDayKey } from "../utils/marketHours";
import { AsyncMutex } from "../util/AsyncMutex";
import logger from "../utils/logger";
import { STOP_LOSS_TAG } from "./StopLossMonitor";
import type TradingEngine from "./TradingEngine";

const CHECK_INTERVAL_MS = 5_000;

export interface OpenOrderMonitorDeps {
    tradingEngine: Pick<TradingEngine, "on" | "recordFill" | "orderOpened" | "orderFinished">;
    brokerFactory: (userId: string) => Promise<BrokerClient>;
    repository: Pick<OpenOrderRepo, "list" | "save" | "delete">;
    /** Clock, for tests. */
    now?: () => Date;
}

/**
 * Books the fills that arrive after placeOrder() has returned, so the ledger,
 * and through it the automatic stop-loss, covers every share the account holds.
 *
 * TradingEngine announces each order that hasn't fully filled; this saves it
 * and asks the broker about it until it is finished, also after a restart.
 */
export class OpenOrderMonitor {
    private readonly orders = new Map<string, OpenOrderRecord>();
    private readonly now: () => Date;
    /** One look at the broker at a time, so a fill can't be booked twice. */
    private readonly mutex = new AsyncMutex();
    private timer?: NodeJS.Timeout;

    constructor(private readonly deps: OpenOrderMonitorDeps) {
        this.now = deps.now ?? (() => new Date());
        deps.tradingEngine.on("order-open", ({ userId, execution }: { userId: string; execution: BrokerOrderExecution }) => {
            const { id: orderId, request, filledQuantity, averagePrice } = execution;
            const order: OpenOrderRecord = { orderId, userId, request, filledQuantity, averagePrice, day: istDayKey(this.now()) };
            void this.save(order);
            // StopLossMonitor settles its own sells: it has to know the outcome
            // before it may send another.
            if (!request.tag?.startsWith(STOP_LOSS_TAG)) this.orders.set(orderId, order);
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

    /**
     * Pick up the orders that were open when the server stopped, and book what
     * they have filled since. Runs before reconciliation, which compares the
     * ledger with the broker.
     *
     * Stop-loss sells are followed here too: StopLossMonitor starts afresh. They
     * lose their tag so that it takes their fills off the stop like any sell's.
     */
    async restore(): Promise<void> {
        for (const order of this.deps.repository.list()) {
            const isStopLoss = order.request.tag?.startsWith(STOP_LOSS_TAG);
            const request = isStopLoss ? { ...order.request, tag: undefined } : order.request;
            this.orders.set(order.orderId, { ...order, request });
            this.deps.tradingEngine.orderOpened(order.userId, request);
        }
        if (this.orders.size > 0) logger.info({ count: this.orders.size }, "Following up orders from before the restart");
        await this.check();
    }

    /** Whether an order of this stock is being followed, so its fills will be booked here. */
    isFollowing(userId: string, symbol: string): boolean {
        return [...this.orders.values()].some((o) => o.userId === userId && o.request.symbol === symbol);
    }

    async check(): Promise<void> {
        if (this.mutex.isLocked) return; // a slow broker: don't queue up checks
        await this.mutex.runExclusive(async () => {
            for (const order of this.orders.values()) await this.followUp(order);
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
            for (const order of this.orders.values()) {
                const { orderId, request } = order;
                if (order.userId !== userId || request.side !== "SELL" || (symbol && request.symbol !== symbol)) continue;
                try {
                    const broker = await this.deps.brokerFactory(userId);
                    await broker.cancelOrder(orderId);
                } catch (err) {
                    logger.warn({ err, orderId, userId }, "Could not call off an open sell; it may have finished already");
                }
                await this.followUp(order);
            }
        });
    }

    private async followUp(order: OpenOrderRecord): Promise<void> {
        const { orderId, userId, request } = order;
        try {
            if (await this.settle(order)) {
                await this.finish(order);
                return;
            }
        } catch (err) {
            logger.error({ err, orderId, userId }, "Failed to follow up an open order");
        }
        if (istDayKey(this.now()) !== order.day) {
            logger.error(
                { orderId, userId, symbol: request.symbol, booked: order.filledQuantity, ordered: request.quantity },
                "Never learned how this order ended; compare the ledger with the broker"
            );
            await this.finish(order);
        }
    }

    /** Book what has filled since the last look. True once nothing more can fill. */
    private async settle(order: OpenOrderRecord): Promise<boolean> {
        const { orderId, userId, request } = order;
        const broker = await this.deps.brokerFactory(userId);
        const status = await broker.getOrderStatus?.(orderId);
        if (!status) return false;

        const fill = fillSince(order, status);
        if (fill) {
            await this.deps.tradingEngine.recordFill(userId, request, { id: orderId, executedAt: this.now(), ...fill });
            order.filledQuantity = status.filledQuantity;
            order.averagePrice = status.averagePrice;
            if (status.open) await this.save(order);
        }
        return !status.open;
    }

    private async finish({ orderId, userId, request }: OpenOrderRecord): Promise<void> {
        this.orders.delete(orderId);
        const another = [...this.orders.values()].some(
            (o) => o.userId === userId && o.request.symbol === request.symbol && o.request.side === request.side
        );
        if (!another) this.deps.tradingEngine.orderFinished(userId, request);
        await this.persist(orderId, () => this.deps.repository.delete(orderId));
    }

    private save(order: OpenOrderRecord): Promise<void> {
        return this.persist(order.orderId, () => this.deps.repository.save(order));
    }

    /** A failed write only matters after a restart, so it mustn't stop the follow-up. */
    private async persist(orderId: string, write: () => Promise<void>): Promise<void> {
        try {
            await write();
        } catch (err) {
            logger.error({ err, orderId }, "Failed to save an open order; a restart may lose track of it");
        }
    }
}

export default OpenOrderMonitor;
