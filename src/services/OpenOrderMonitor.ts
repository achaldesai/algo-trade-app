import type BrokerClient from "../brokers/BrokerClient";
import type { BrokerOrderExecution } from "../types";
import { fillSince } from "../utils/fills";
import { istDayKey } from "../utils/marketHours";
import logger from "../utils/logger";
import { STOP_LOSS_TAG } from "./StopLossMonitor";
import type TradingEngine from "./TradingEngine";

const CHECK_INTERVAL_MS = 5_000;

export interface OpenOrderMonitorDeps {
    tradingEngine: Pick<TradingEngine, "on" | "recordFill">;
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
    private timer?: NodeJS.Timeout;
    private checking = false;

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
        if (this.checking) return; // a slow broker mustn't get a fill booked twice
        this.checking = true;
        try {
            for (const [orderId, order] of this.orders) {
                try {
                    if (await this.settle(orderId, order)) this.orders.delete(orderId);
                } catch (err) {
                    logger.error({ err, orderId, userId: order.userId }, "Failed to follow up an open order");
                }
                this.giveUpAfterItsDay(orderId, order);
            }
        } finally {
            this.checking = false;
        }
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

    private giveUpAfterItsDay(orderId: string, { userId, booked, day }: OpenOrder): void {
        if (!this.orders.has(orderId) || istDayKey(this.now()) === day) return;
        this.orders.delete(orderId);
        logger.error(
            { orderId, userId, symbol: booked.request.symbol, booked: booked.filledQuantity, ordered: booked.request.quantity },
            "Never learned how this order ended; compare the ledger with the broker"
        );
    }
}

export default OpenOrderMonitor;
