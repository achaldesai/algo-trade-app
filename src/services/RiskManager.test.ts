import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RiskManager, type RiskLimits } from "./RiskManager";
import { SettingsRepo } from "../db/repositories/SettingsRepo";
import { DatabaseManager } from "../db/DatabaseManager";
import type { BrokerOrderRequest } from "../types";

describe("RiskManager", () => {
    let riskManager: RiskManager;
    let mockSettingsRepo: SettingsRepo;

    const defaultLimits: RiskLimits = {
        maxDailyLoss: 1000,
        maxDailyLossPercent: 2,
        maxPositionSize: 5000,
        maxOpenPositions: 3,
        stopLossPercent: 1.5,
    };

    beforeEach(() => {
        mockSettingsRepo = {
            getRiskLimits: () => ({ ...defaultLimits }),
            on: mock.fn(),
            saveRiskLimits: mock.fn(() => Promise.resolve()),
            resetToDefaults: mock.fn(),
        } as unknown as SettingsRepo;

        riskManager = new RiskManager(mockSettingsRepo);
    });

    describe("checkOrderAllowed", () => {
        it("should allow valid orders", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "LIMIT",
                price: 100,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, true);
        });

        it("should reject orders with invalid quantity", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 0,
                type: "MARKET",
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("Invalid quantity"));
        });

        it("should reject orders exceeding max position size", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 100,
                type: "LIMIT",
                price: 100,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("exceeds max position size"));
        });

        it("should reject MARKET orders with no reference price (non-emergency)", () => {
            const orderNoPrice: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "MARKET",
                tag: "test",
            };

            const resultNoPrice = riskManager.checkOrderAllowed("test-user", orderNoPrice, 0, 0);
            assert.strictEqual(resultNoPrice.allowed, false);
            assert.ok(resultNoPrice.reason?.includes("missing reference price"));

            const orderZeroPrice: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "MARKET",
                price: 0,
                tag: "test",
            };

            const resultZeroPrice = riskManager.checkOrderAllowed("test-user", orderZeroPrice, 0, 0);
            assert.strictEqual(resultZeroPrice.allowed, false);
            assert.ok(resultZeroPrice.reason?.includes("missing reference price"));
        });

        it("should reject MARKET orders whose value exceeds max position size", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 100,
                type: "MARKET",
                price: 100,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("exceeds max position size"));
        });

        it("should reject a BUY that pushes the symbol past the per-symbol cap", () => {
            const cappedSettings = {
                getRiskLimits: () => ({ ...defaultLimits, maxPositionSizePerSymbol: 1000 }),
                on: mock.fn(),
                saveRiskLimits: mock.fn(() => Promise.resolve()),
            } as unknown as SettingsRepo;
            const cappedRiskManager = new RiskManager(cappedSettings);

            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "MARKET",
                price: 100,
                tag: "test",
            };

            const result = cappedRiskManager.checkOrderAllowed("test-user", order, 0, 0, 800);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("exceeds per-symbol cap"));
        });

        it("should allow a SELL that reduces the symbol even when current notional exceeds the cap", () => {
            const cappedSettings = {
                getRiskLimits: () => ({ ...defaultLimits, maxPositionSizePerSymbol: 1000 }),
                on: mock.fn(),
                saveRiskLimits: mock.fn(() => Promise.resolve()),
            } as unknown as SettingsRepo;
            const cappedRiskManager = new RiskManager(cappedSettings);

            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "SELL",
                quantity: 10,
                type: "MARKET",
                price: 100,
                tag: "test",
            };

            const result = cappedRiskManager.checkOrderAllowed("test-user", order, 0, 0, 2000);
            assert.strictEqual(result.allowed, true);
        });

        it("should allow reducing a long even when the order value exceeds max position size", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "SELL",
                quantity: 1000,
                type: "MARKET",
                price: 150,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0, 150000);
            assert.strictEqual(result.allowed, true);
        });

        it("should cap opening a short when the order value exceeds max position size", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "SELL",
                quantity: 100,
                type: "MARKET",
                price: 100,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("exceeds max position size"));
        });

        it("should allow covering a short even when the order value exceeds max position size", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 1000,
                type: "MARKET",
                price: 150,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0, -50000);
            assert.strictEqual(result.allowed, true);
        });

        it("should allow emergency MARKET orders with price 0", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "SELL",
                quantity: 10,
                type: "MARKET",
                price: 0,
                tag: "PANIC-SELL-123",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, true);
        });

        it("should reject new positions when max open positions reached", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "LIMIT",
                price: 100,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 3);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("Max open positions limit reached"));
        });

        it("should allow closing trades even if max positions reached", () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "SELL",
                quantity: 10,
                type: "LIMIT",
                price: 105,
                tag: "test",
            };

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 3);
            assert.strictEqual(result.allowed, true);
        });

        it("should reject orders if daily loss limit exceeded", async () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "LIMIT",
                price: 100,
                tag: "test",
            };

            await riskManager.updatePnL("test-user", -900, 0);

            const result = riskManager.checkOrderAllowed("test-user", order, -200, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("Daily loss limit exceeded"));
        });

        it("should reject orders if circuit breaker is triggered", async () => {
            const order: BrokerOrderRequest = {
                symbol: "TEST",
                side: "BUY",
                quantity: 10,
                type: "LIMIT",
                price: 100,
                tag: "test",
            };

            await riskManager.updatePnL("test-user", -1500, 0);

            assert.strictEqual(riskManager.isCircuitBroken("test-user"), true);

            const result = riskManager.checkOrderAllowed("test-user", order, 0, 0);
            assert.strictEqual(result.allowed, false);
            assert.ok(result.reason?.includes("Circuit breaker active"));
        });
    });

    describe("updatePnL", () => {
        it("should trigger circuit breaker when loss limit hit", async () => {
            let circuitEventTriggered = false;
            riskManager.on("circuit_break", () => {
                circuitEventTriggered = true;
            });

            await riskManager.updatePnL("test-user", -1001, 0);

            assert.strictEqual(riskManager.isCircuitBroken("test-user"), true);
            assert.strictEqual(circuitEventTriggered, true);
        });
    });
});

// Uses the real SettingsRepo: a mocked `on` can't catch the two sides
// disagreeing about the event's arguments. Some tests wait for a save, so time
// out rather than hang if it never comes.
describe("RiskManager with a real SettingsRepo", { timeout: 10_000 }, () => {
    const defaults: RiskLimits = {
        maxDailyLoss: 1000,
        maxDailyLossPercent: 2,
        maxPositionSize: 5000,
        maxOpenPositions: 3,
        stopLossPercent: 1.5,
    };
    const buy = (quantity: number): BrokerOrderRequest => ({ symbol: "TEST", side: "BUY", quantity, type: "LIMIT", price: 100 });

    let root: string;
    let db: DatabaseManager;
    let repo: SettingsRepo;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "risk-manager-"));
        db = new DatabaseManager(path.join(root, "store"));
        await db.open();
        repo = new SettingsRepo(db, defaults);
        repo.load();
    });

    afterEach(async () => {
        await db.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    it("applies changed limits at once, to that user only", async () => {
        const riskManager = new RiskManager(repo);
        assert.strictEqual(riskManager.checkOrderAllowed("alice", buy(20), 0, 0).allowed, true);
        assert.strictEqual(riskManager.checkOrderAllowed("bob", buy(20), 0, 0).allowed, true);

        await repo.saveRiskLimits("alice", { ...defaults, maxPositionSize: 1000 });

        assert.strictEqual(riskManager.getStatus("alice").limits.maxPositionSize, 1000);
        assert.strictEqual(riskManager.checkOrderAllowed("alice", buy(20), 0, 0).allowed, false);
        assert.strictEqual(riskManager.checkOrderAllowed("bob", buy(20), 0, 0).allowed, true);
    });

    it("keeps a tripped breaker tripped when limits are changed or reset, even after a restart", async () => {
        const riskManager = new RiskManager(repo);
        await riskManager.updatePnL("alice", -1500, 0);

        await repo.saveRiskLimits("alice", { ...defaults, maxDailyLoss: 50_000 });
        assert.strictEqual(riskManager.isCircuitBroken("alice"), true);

        const persisted = once(repo, "updated");
        await riskManager.updatePnL("bob", -1500, 0);
        await persisted;
        await repo.resetToDefaults("bob");
        assert.strictEqual(riskManager.isCircuitBroken("bob"), true);

        const restarted = new SettingsRepo(db, defaults);
        restarted.load();
        assert.strictEqual(new RiskManager(restarted).isCircuitBroken("bob"), true);
    });

    it("doesn't leak one user's tripped breaker into everyone's defaults", async () => {
        const riskManager = new RiskManager(repo);
        await repo.resetToDefaults("alice");
        await riskManager.updatePnL("alice", -1500, 0);

        assert.strictEqual(riskManager.isCircuitBroken("alice"), true);
        assert.strictEqual(repo.getDefaults().circuitBroken, undefined);
        assert.strictEqual(riskManager.isCircuitBroken("carol"), false);
    });

    describe("daily reset", () => {
        const TUESDAY = new Date("2026-10-06T11:00:00+05:30");
        const TUESDAY_NIGHT = new Date("2026-10-06T23:59:59+05:30");
        const WEDNESDAY = new Date("2026-10-07T00:00:00+05:30"); // still Tuesday in UTC

        const trip = async (riskManager: RiskManager) => {
            const persisted = once(repo, "updated");
            await riskManager.updatePnL("alice", -1500, 0);
            await persisted;
        };
        const restart = (now: Date) => {
            const reloaded = new SettingsRepo(db, defaults);
            reloaded.load();
            return new RiskManager(reloaded, () => now);
        };

        it("clears a tripped breaker and yesterday's P&L at midnight IST", async () => {
            let now = TUESDAY;
            const riskManager = new RiskManager(repo, () => now);
            await trip(riskManager);

            now = TUESDAY_NIGHT;
            assert.strictEqual(riskManager.checkOrderAllowed("alice", buy(1), 0, 0).allowed, false);

            const persisted = once(repo, "updated");
            now = WEDNESDAY;
            assert.strictEqual(riskManager.checkOrderAllowed("alice", buy(1), 0, 0).allowed, true);
            assert.strictEqual(riskManager.getStatus("alice").dailyPnL, 0);
            await persisted;
            assert.strictEqual(restart(WEDNESDAY).isCircuitBroken("alice"), false);
        });

        it("stays tripped across a restart the same day, but not one the next day", async () => {
            await trip(new RiskManager(repo, () => TUESDAY));
            assert.strictEqual(restart(TUESDAY_NIGHT).isCircuitBroken("alice"), true);
            assert.strictEqual(restart(WEDNESDAY).isCircuitBroken("alice"), false);
        });

        it("keeps the day it tripped when limits are reset to defaults", async () => {
            await trip(new RiskManager(repo, () => TUESDAY));
            await repo.resetToDefaults("alice");
            assert.strictEqual(restart(TUESDAY_NIGHT).isCircuitBroken("alice"), true);
            assert.strictEqual(restart(WEDNESDAY).isCircuitBroken("alice"), false);
        });

        it("honours a breaker saved without a day (older versions) until the next day", async () => {
            await repo.saveRiskLimits("alice", { ...defaults, circuitBroken: true });
            let now = TUESDAY;
            const persisted = once(repo, "updated");
            const riskManager = new RiskManager(repo, () => now);
            assert.strictEqual(riskManager.isCircuitBroken("alice"), true);
            await persisted;
            assert.strictEqual(restart(WEDNESDAY).isCircuitBroken("alice"), false);
            now = WEDNESDAY;
            assert.strictEqual(riskManager.isCircuitBroken("alice"), false);
        });
    });
});
