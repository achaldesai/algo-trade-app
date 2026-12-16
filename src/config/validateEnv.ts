import { promises as fs } from "node:fs";
import logger from "../utils/logger";
import type { EnvConfig } from "./env";

const SUPPORTED_BROKERS = new Set(["paper", "zerodha", "angelone"]);
const SUPPORTED_EXCHANGES = new Set(["NSE", "BSE", "NFO", "BFO", "CDS", "MCX", "BCD"]);
const SUPPORTED_PRODUCTS = new Set(["CNC", "MIS", "NRML"]);

export const validateEnvironment = async (env: EnvConfig): Promise<void> => {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!SUPPORTED_BROKERS.has(env.brokerProvider)) {
    warnings.push(`Unsupported broker provider '${env.brokerProvider}'. Falling back to paper broker.`);
  }

  if (env.brokerProvider === "zerodha") {
    if (!env.brokerApiKey) {
      errors.push("Zerodha broker selected but BROKER_API_KEY is missing.");
    }

    const hasAccessToken = env.brokerAccessToken.trim().length > 0;
    const hasRequestFlow = env.brokerRequestToken.trim().length > 0 && env.brokerApiSecret.trim().length > 0;
    const hasAutomatedLogin = env.zerodhaUserId.trim().length > 0
      && env.zerodhaPassword.trim().length > 0
      && env.zerodhaTotpSecret.trim().length > 0
      && env.brokerApiSecret.trim().length > 0;

    if (!hasAccessToken && !hasRequestFlow && !hasAutomatedLogin) {
      warnings.push("Zerodha login is not configured, so live startup will stop at the broker phase (PAPER_TRADING=true skips it). Set BROKER_ACCESS_TOKEN, or (BROKER_REQUEST_TOKEN + BROKER_API_SECRET), or (ZERODHA_USER_ID + ZERODHA_PASSWORD + ZERODHA_TOTP_SECRET + BROKER_API_SECRET) for automated login.");
    }

    if (!SUPPORTED_EXCHANGES.has(env.brokerDefaultExchange.toUpperCase())) {
      warnings.push(`BROKER_DEFAULT_EXCHANGE '${env.brokerDefaultExchange}' is not recognised by Kite Connect.`);
    }

    if (!SUPPORTED_PRODUCTS.has(env.brokerProduct.toUpperCase())) {
      warnings.push(`BROKER_PRODUCT '${env.brokerProduct}' is not in {${Array.from(SUPPORTED_PRODUCTS).join(", ")}}.`);
    }
  }

  if (env.brokerProvider === "angelone") {
    if (!env.angelOneApiKey) {
      errors.push("Angel One broker selected but ANGEL_ONE_API_KEY is missing.");
    }
    if (!env.angelOneClientId) {
      errors.push("Angel One broker selected but ANGEL_ONE_CLIENT_ID is missing.");
    }
    if (!env.angelOnePassword) {
      errors.push("Angel One broker selected but ANGEL_ONE_PASSWORD is missing.");
    }
    if (!env.angelOneTotpSecret) {
      warnings.push("ANGEL_ONE_TOTP_SECRET is not set. Automatic TOTP login and daily token refresh will be unavailable.");
    }
  }

  if (env.dataProvider === "angelone" && !env.angelOneApiKey) {
    errors.push("Angel One data provider selected but ANGEL_ONE_API_KEY is missing.");
  }

  try {
    const stats = await fs.stat(env.portfolioStorePath);
    if (env.portfolioBackend === "lmdb" && !stats.isDirectory()) {
      warnings.push(`Portfolio store '${env.portfolioStorePath}' is not a directory; a new LMDB store will be initialised.`);
    }
    if (env.portfolioBackend === "file" && !stats.isFile()) {
      warnings.push(`Portfolio store '${env.portfolioStorePath}' is not a file; it will be recreated on first run.`);
    }
  } catch {
    const storeDescriptor = env.portfolioBackend === "lmdb" ? "LMDB store" : "portfolio store";
    warnings.push(`${storeDescriptor} '${env.portfolioStorePath}' does not exist yet and will be created on first run.`);
  }

  warnings.forEach((message) => {
    logger.warn({ message }, "Environment validation warning");
  });

  errors.forEach((message) => {
    logger.error({ message }, "Environment validation error");
  });

  if (errors.length > 0) {
    const summary = errors.length === 1
      ? errors[0]
      : `Multiple environment validation errors: ${errors.join("; ")}`;
    throw new Error(summary);
  }

  if (!warnings.length && !errors.length) {
    logger.info("Environment validation completed successfully");
  }
};

export default validateEnvironment;
