import type { UserRepo } from "../db/repositories/UserRepo";
import type PortfolioService from "./PortfolioService";
import type { RiskManager } from "./RiskManager";
import logger from "../utils/logger";

const CHECK_INTERVAL_MS = 5_000;

export interface DailyLossMonitorDeps {
    userRepo: Pick<UserRepo, "listUsers">;
    portfolioService: Pick<PortfolioService, "getDailyPnl">;
    riskManager: Pick<RiskManager, "updatePnL">;
}

/**
 * Keeps RiskManager's daily P&L current between orders, so a falling price trips
 * the circuit breaker when the loss happens and not at the next order (by which
 * time the price may have recovered). TradingEngine also updates it before each
 * order, so the limit never depends on this timer.
 */
export class DailyLossMonitor {
    private timer?: NodeJS.Timeout;

    constructor(private readonly deps: DailyLossMonitorDeps) { }

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => {
            this.check().catch((err) => logger.error({ err }, "Daily loss check failed"));
        }, CHECK_INTERVAL_MS);
        logger.info("DailyLossMonitor started");
    }

    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    async check(): Promise<void> {
        for (const { id } of this.deps.userRepo.listUsers()) {
            try {
                const { realized, unrealized } = this.deps.portfolioService.getDailyPnl(id);
                await this.deps.riskManager.updatePnL(id, realized, unrealized);
            } catch (err) {
                logger.error({ err, userId: id }, "Failed to update daily P&L for the loss limit");
            }
        }
    }
}

export default DailyLossMonitor;
