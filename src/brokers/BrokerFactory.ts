import type BrokerClient from "./BrokerClient";
import ZerodhaBroker, { type ZerodhaBrokerDependencies } from "./ZerodhaBroker";
import AngelOneBroker, { type AngelOneBrokerDependencies } from "./AngelOneBroker";
import PaperBroker from "./PaperBroker";
import env from "../config/env";
import type { TokenRepo } from "../db/repositories/TokenRepo";
import logger from "../utils/logger";
import { nextAngelOneTokenExpiry, nextKiteTokenExpiry } from "../utils/marketHours";

const RETRY_COOLDOWN_MS = 30_000;

const SESSION_EXPIRY: Record<string, (now: Date) => Date> = {
    zerodha: nextKiteTokenExpiry,
    angelone: nextAngelOneTokenExpiry,
};

interface CachedBroker {
    broker: BrokerClient;
    login?: string;
    expiresAt: number;
}

/**
 * Per-user broker cache. Keeps one live broker per userId for as long as the
 * login it was made with is the user's current one: a new login, a logout, an
 * expired token or a session the broker ended all lead to a fresh broker, so
 * callers should ask for the broker each time rather than hold on to it.
 */
export class BrokerFactory {
    private readonly instances = new Map<string, CachedBroker>();
    private readonly connecting = new Map<string, Promise<BrokerClient>>();
    private readonly connectFailures = new Map<string, { login?: string; at: number }>();

    constructor(
        private readonly tokenRepo: TokenRepo,
        private readonly priceLookup?: (symbol: string) => number | undefined,
        /** Broker clients and clocks, for tests. */
        private readonly clients: { zerodha?: ZerodhaBrokerDependencies; angelone?: AngelOneBrokerDependencies } = {},
    ) { }

    async getBroker(userId: string): Promise<BrokerClient> {
        const login = this.currentLogin(userId);
        const cached = this.instances.get(userId);
        if (cached && cached.login === login && this.now() < cached.expiresAt && cached.broker.isConnected()) {
            return cached.broker;
        }

        // Callers arriving together share one login: Kite may end the first
        // session when a second one starts.
        const connecting = this.connecting.get(userId) ?? this.connect(userId, login);
        this.connecting.set(userId, connecting);
        try {
            return await connecting;
        } finally {
            this.connecting.delete(userId);
        }
    }

    private async connect(userId: string, login?: string): Promise<BrokerClient> {
        this.instances.delete(userId);

        const failure = this.connectFailures.get(userId);
        if (failure && failure.login === login && this.now() - failure.at < RETRY_COOLDOWN_MS) {
            throw new Error(
                `Broker unavailable for user ${userId} (cooling down after a recent connect failure)`
            );
        }

        const broker = await this.createBroker(userId);
        try {
            await broker.connect();
            const expiresAt = SESSION_EXPIRY[broker.name]?.(new Date(this.now())).getTime() ?? Infinity;
            this.instances.set(userId, { broker, login, expiresAt });
            this.connectFailures.delete(userId);
            return broker;
        } catch (err) {
            logger.error({ err, userId }, "Failed to connect user broker instance — not caching");
            this.connectFailures.set(userId, { login, at: this.now() });
            throw err;
        }
    }

    /** The access token the user's dashboard login stored, if it is still valid. */
    private currentLogin(userId: string): string | undefined {
        if (env.paperTrading || env.brokerProvider !== "zerodha") return undefined;
        return this.tokenRepo.getZerodhaToken(userId)?.accessToken;
    }

    private now(): number {
        return ((this.clients.zerodha ?? this.clients.angelone)?.now() ?? new Date()).getTime();
    }

    private async createBroker(userId: string): Promise<BrokerClient> {
        if (env.paperTrading) {
            logger.debug({ userId }, "PAPER_TRADING enabled — creating PaperBroker for user");
            return new PaperBroker(this.priceLookup);
        }

        if (env.brokerProvider === "zerodha") {
            const tokenData = this.tokenRepo.getZerodhaToken(userId);
            return new ZerodhaBroker(
                {
                    apiKey: env.brokerApiKey,
                    apiSecret: env.brokerApiSecret,
                    accessToken: tokenData?.accessToken || (userId === "SYSTEM_DEFAULT" ? env.brokerAccessToken || process.env.ZERODHA_ACCESS_TOKEN : undefined),
                    requestToken: env.brokerRequestToken,
                    defaultExchange: env.brokerDefaultExchange,
                    product: env.brokerProduct,
                },
                { tokenRepo: this.tokenRepo, dependencies: this.clients.zerodha }
            );
        }

        if (env.brokerProvider === "angelone") {
            // AngelOneBroker retrieves credentials mostly from env right now.
            // If we go completely multi-tenant, AngelOne credentials need to be stored in DB per user.
            const tokenData = this.tokenRepo.getAngelOneToken(userId);
            const broker = new AngelOneBroker({
                apiKey: env.angelOneApiKey,
                clientId: tokenData?.clientId || env.angelOneClientId,
                password: env.angelOnePassword,
                totpSecret: env.angelOneTotpSecret,
                defaultExchange: env.angelOneDefaultExchange,
                productType: env.angelOneProductType,
            }, this.clients.angelone);
            return broker;
        }

        return new PaperBroker(this.priceLookup);
    }
}
