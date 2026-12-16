/**
 * Pure market-hours helpers for the Indian (NSE) market.
 * No side effects — safe to use from services and tests.
 */

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The calendar day in India, as YYYY-MM-DD. */
export function istDayKey(date: Date): string {
    return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Midnight IST at the start of the day `date` falls on. */
export function istDayStart(date: Date): Date {
    return new Date(`${istDayKey(date)}T00:00:00+05:30`);
}

/** When a Kite access token obtained at `now` expires: the next 6 AM IST. */
export function nextKiteTokenExpiry(now: Date): Date {
    const hour = 60 * 60 * 1000;
    const today = new Date(istDayStart(now).getTime() + 6 * hour);
    return today > now ? today : new Date(today.getTime() + 24 * hour);
}

/**
 * Return true if `date` falls within NSE market hours on a weekday.
 * Market hours: Monday–Friday, 09:15–15:30 IST (both endpoints inclusive).
 * Saturday (6) and Sunday (0) are excluded.
 */
export function isIndianMarketHours(date: Date): boolean {
    const ist = new Date(date.getTime() + IST_OFFSET_MS);

    const day = ist.getUTCDay();
    if (day === 0 || day === 6) return false;

    const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const marketOpen = 9 * 60 + 15; // 09:15
    const marketClose = 15 * 60 + 30; // 15:30

    return minutes >= marketOpen && minutes <= marketClose;
}
