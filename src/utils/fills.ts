import type { BrokerOrderStatus } from "../brokers/BrokerClient";

type Filled = Pick<BrokerOrderStatus, "filledQuantity" | "averagePrice">;

/**
 * What an order has filled since `booked`, at the price of just that part.
 * Brokers report running totals; the ledger needs each fill once.
 */
export function fillSince(booked: Filled, latest: Filled): Filled | undefined {
    const filledQuantity = latest.filledQuantity - booked.filledQuantity;
    if (filledQuantity <= 0) return undefined;
    const cost = latest.averagePrice * latest.filledQuantity - booked.averagePrice * booked.filledQuantity;
    return { filledQuantity, averagePrice: Number((cost / filledQuantity).toFixed(4)) };
}
