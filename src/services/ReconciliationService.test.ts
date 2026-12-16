import { describe, it, mock, beforeEach } from "node:test";
import assert from "node:assert";
import { ReconciliationService } from "./ReconciliationService";
import type { BrokerClient } from "../brokers/BrokerClient";
import type { PortfolioService } from "./PortfolioService";

describe("ReconciliationService", () => {
    let mockBroker: unknown;
    let mockPortfolioService: unknown;
    let service: ReconciliationService;

    beforeEach(() => {
        mockBroker = {
            isConnected: mock.fn(() => true),
            getPositions: mock.fn(() => Promise.resolve([])),
            connect: mock.fn(),
        };
        mockPortfolioService = {
            getTradeSummaries: mock.fn(() => Promise.resolve([])),
            recordExternalTrade: mock.fn(),
        };
        service = new ReconciliationService(
            async () => mockBroker as BrokerClient,
            mockPortfolioService as PortfolioService,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            { listUsers: () => [{ id: "test-user" }] } as any
        );
    });

    it("should reconcile with no discrepancies when empty", async () => {
        const result = await service.reconcilePeriodic();
        assert.strictEqual(result.hasDiscrepancies, false);
        assert.strictEqual(result.discrepancies.length, 0);
    });

    it("should detect discrepancy when broker has position but local does not", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (mockBroker as any).getPositions.mock.mockImplementation(() => Promise.resolve([
            { symbol: "AAPL", side: "BUY", quantity: 10, price: 150 }
        ]));

        const result = await service.reconcilePeriodic();
        assert.strictEqual(result.hasDiscrepancies, true);
        assert.strictEqual(result.discrepancies.length, 1);
        assert.strictEqual(result.discrepancies[0].symbol, "AAPL");
        assert.strictEqual(result.discrepancies[0].action, "SYNC_FROM_BROKER");
    });

    it("skips a user whose broker can't log in and still reconciles the others", async () => {
        const broker = { isConnected: () => true, getPositions: async () => [{ symbol: "TCS", side: "BUY", quantity: 5, price: 100 }] };
        const twoUsers = new ReconciliationService(
            async (userId) => {
                if (userId === "logged-out") throw new Error("No valid authentication method available");
                return broker as unknown as BrokerClient;
            },
            mockPortfolioService as PortfolioService,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            { listUsers: () => [{ id: "logged-out" }, { id: "logged-in" }] } as any
        );

        const result = await twoUsers.reconcilePeriodic();

        assert.deepStrictEqual(result.discrepancies.map((d) => [d.userId, d.symbol]), [["logged-in", "TCS"]]);
    });
});
