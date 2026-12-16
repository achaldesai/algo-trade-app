import type { OpenOrderRecord } from "../DatabaseManager";
import type DatabaseManager from "../DatabaseManager";

/**
 * Broker orders that may still fill, kept so a restart doesn't lose track of
 * them. Key in LMDB: the broker's order id.
 */
export class OpenOrderRepo {
    constructor(private readonly db: DatabaseManager) { }

    list(): OpenOrderRecord[] {
        return Array.from(this.db.handles.openOrders.getRange(), ({ value }) => value);
    }

    async save(order: OpenOrderRecord): Promise<void> {
        await this.db.handles.openOrders.put(order.orderId, order);
    }

    async delete(orderId: string): Promise<void> {
        await this.db.handles.openOrders.remove(orderId);
    }
}
