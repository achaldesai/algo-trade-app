# AGENTS.md

Operational guide for AI coding assistants working in this repo. Replaces the previous provider-specific files.

## What this is

`algo-trade-service` — a single-tenant, Node 20+ TypeScript backend for algorithmic equity trading on Indian markets (NSE). Express HTTP API + vanilla-JS dashboard in `public/`. There is no frontend build step.

The repo separates **market data** from **order execution**: Angel One streams free real-time ticks; orders route to Zerodha (live) or `PaperBroker` (simulated). They are orthogonal — `DATA_PROVIDER` and `BROKER_PROVIDER` are independent env vars. Angel One is **not** used as an order broker in normal operation despite the broker class existing.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | `ts-node src/server.ts` — dev server on port 3000 |
| `npm run build` | `tsc` to `dist/` |
| `npm start` | Run compiled build |
| `npm test` | `scripts/run-tests.ts` runs all `**/*.test.ts` via Node's built-in test runner |
| `npm run lint` / `lint:fix` | ESLint v9 |
| `npm run once -- --strategy vwap` | One-shot strategy run via `scripts/run-once.ts` |

Tests are co-located (`foo.ts` + `foo.test.ts`).

## Startup lifecycle

`src/server.ts` is a thin entry; all orchestration lives in `src/lifecycle.ts`. Startup runs nine phases in order, each with a 30s timeout. If a phase throws, the process exits — there is no degraded-mode fallback for required services.

1. **environment** — `validateEnv.ts` runs; missing required vars throw.
2. **database** — `DatabaseManager.open()` opens LMDB at `PORTFOLIO_STORE` (default `data/portfolio-store`).
3. **container** — `createContainer()` wires the DI graph and attaches it to `app.locals.container`.
4. **optionalStores** — Postgres (`DATABASE_URL`) and Redis (`REDIS_URL`) connect if configured. **Failure here is non-fatal** — code falls back to LMDB / in-memory.
5. **auth** — `TokenMigrationService` migrates any legacy file-based broker tokens into LMDB once.
6. **broker** — Connects the configured broker. **Throws if a live broker (`zerodha` / `angelone`) is not authenticated**; paper mode (see below) always succeeds. This is intentional — the system refuses to run partly-live to avoid memory leaks from endless reconnect loops. This system broker logs in from env only (`BROKER_ACCESS_TOKEN`, `BROKER_REQUEST_TOKEN`, or the `ZERODHA_*` automated login); a token from the dashboard's Zerodha login is stored per user and does not satisfy the check.
7. **marketData** — Loads Angel One instrument master (~155k symbols), starts ticker if in market hours, subscribes to `WATCHLIST`.
8. **services** — Token refresh scheduler, reconciliation, auto-trading, daily strategy runner, daily loss, open order and feed health monitors, backups, Discord bot. Auto-trading (`AutoTradingService`) scans and subscribes to the day's picks at 09:00 IST, but only **switches trading on** if the runtime setting `autoStartTrading` is on (`GET/PUT /api/control/auto-start`, admin; **off by default**) and nobody pressed STOP / panic sell since the last START.
9. **httpServer** — `app.listen()`.

When debugging startup, the logs label every phase (`Starting phase…` / `Phase started`). Match that to the phase list above.

## Architecture

### Dependency injection

There are **no module-level singletons**. Every service is constructed in `src/container.ts`, attached to `app.locals.container`, and resolved per-request via `getContainer(req)` from `src/util/getContainer.ts`. When adding a new service:

- Construct it in `createContainer()` after its dependencies.
- Add the field to the `AppContainer` type.
- Resolve via `getContainer(req).yourService` inside route handlers / middleware.

Optional services (Postgres / Redis-dependent) are typed as `T | undefined` on the container — handlers must null-check.

### Persistence

LMDB is the **primary** store. Despite a recent commit titled "remove LMDB persistence", the `lmdb` package is still in `package.json` and `DatabaseManager.ts` still uses it. The commit removed something narrower (likely a specific cache layer) — do not assume LMDB is gone.

- **LMDB** (`src/db/DatabaseManager.ts`): portfolios, trades, settings, stop-losses, audit logs, broker tokens, users, strategy configs, saved backtest runs (`backtests`, newest 50 per user), orders that may still fill (`open-orders`). Stored at `PORTFOLIO_STORE`. That is 10 named DBs; LMDB's default `maxDbs` is 12, so raise it in `open()` before adding a 13th.
- **Postgres** (`src/db/postgres/`): optional. When `DATABASE_URL` is set, `PgUserRepo` / `PgTradeRepo` / `PgAuditLogRepo` are constructed alongside their LMDB counterparts. Treat as additive, not replacement — code paths still write to LMDB.
- **Redis** (`src/db/redis/`): optional. `RedisCacheService` and `RedisSessionStore`. In-memory fallback if `REDIS_URL` is absent.
- **Backups**: LMDB is snapshotted (via `root.backup()`, a consistent single-transaction copy — never `fs.cp` an open store) on startup and every `BACKUP_INTERVAL_HOURS` (default 24) into `data/backups/`. Last 7 retained. Restore via `POST /api/admin/restore`.

### Auth model

Two middlewares with **the same secret** (`ADMIN_API_KEY`, falling back to `"fallback-secret-for-dev"` in non-production):

- **`userAuth.ts`** — verifies JWT in `Authorization: Bearer …`. Required for most `/api/*` routes.
- **`adminAuth.ts`** — tries the same JWT but additionally requires `role === "ADMIN"`; falls back to a timing-safe `X-Admin-API-Key` header check. A valid JWT without the ADMIN role gets **403**, never 401: the dashboard logs the user out on any 401. Used on `/api/admin`, `/api/control`, `/api/audit-logs`, parts of `/api/scanner`, `/api/stop-loss`.

Important: **if `ADMIN_API_KEY` is unset in production, all admin endpoints return 503**. In dev they work via the fallback secret, but a JWT signed with the fallback won't verify if you later set a real key — re-login after changing it.

### Broker / ticker abstractions

- `BrokerClient` interface (`src/brokers/`): `PaperBroker`, `ZerodhaBroker`, `AngelOneBroker`. Selection is via `BROKER_PROVIDER` (default `paper`).
- **`connect()` rejects when the login fails**, and `isConnected()` is true only for a broker that can place orders. `BrokerFactory` doesn't cache a broker that failed; it retries after 30s. Don't swallow a failed login to "use the paper fallback". Zerodha access tokens are checked with `getProfile()`, because `setAccessToken()` accepts an expired one.
- **Ask `BrokerFactory.getBroker(userId)` for the broker each time; don't hold on to one.** It returns the cached broker only while its login is the user's current one, and logs in afresh after a new dashboard login, a logout, the daily token expiry (Kite 6 AM IST, Angel One 5 AM IST) or when the SDK reports the session invalid.
- **Order results:** `REJECTED` means nothing filled and nothing will. An order that may still fill, or whose state can't be read, is `PARTIALLY_FILLED` (with `filledQuantity` 0 if need be). Live brokers implement the optional `getOrderStatus(orderId)` so callers can follow up before sending another order. It prices fills from the order's trades, because Kite documents an order's `average_price` for COMPLETE orders only.
- **Late fills:** `placeOrder()` waits about 1.5s. `TradingEngine` emits `order-open` for an order that may still fill, and `OpenOrderMonitor` asks about it every 5s and books each new part until it is finished or its trading day is over. `StopLossMonitor` settles its own sells; following those up here as well would book them twice. Open orders are saved in LMDB. At startup `OpenOrderMonitor.restore()` follows all of them up, stop-loss sells included, **before** reconciliation, which skips stocks whose orders are being followed: if both booked a trade, the position would double.
- **One open sell per user and stock.** The ledger only drops when a sell fills, so `TradingEngine` skips a strategy's sell while another is open (`hasOpenSell()`). Whoever follows an order up must call `orderFinished()` when nothing more of it can fill. Emergency sells call the open one off first with `OpenOrderMonitor.cancelSells()`: a stop-loss waits if that fails, panic sell goes ahead.
- **Order tags:** `STOP-LOSS…` and `PANIC-SELL…` mark emergency orders inside the app (`RiskManager` and `StopLossMonitor` match the prefix). Kite allows 20 alphanumeric characters, so `ZerodhaBroker` sends a shortened copy; keep the order's own tag as it is.
- **Paper mode** is on when `BROKER_PROVIDER=paper` **or** `PAPER_TRADING=true`. `PAPER_TRADING=true` is the safety override: it routes every order to `PaperBroker` whatever `BROKER_PROVIDER` says, and skips the startup broker-auth check. Use it to run against real market data (`DATA_PROVIDER=angelone`) with no real orders. Paper mode also enables `/api/paper` and the orders console.
- `TickerClient` interface: `AngelOneTickerService` is the sole implementation (SmartStream V2 binary WebSocket). Started only when `DATA_PROVIDER=angelone` and Angel One tokens are valid.
- `HistoricalDataProvider` interface (`src/providers/`): `AngelOneHistoricalProvider` and `YahooHistoricalProvider`. Selection via `HISTORICAL_PROVIDER` (default `yahoo` — works with no auth).

When extending: implement the interface, register the implementation in `container.ts`. Do not add a new env-driven selector unless there's a reason it can't be a runtime choice.

### Trading loop & risk

- `TradingLoopService` evaluates registered **tick** strategies on each tick. A user with any saved strategy config gets exactly their enabled tick strategies; only a user with no configs at all falls back to every tick strategy with defaults, and that fallback only sees **WATCHLIST** symbols (`defaultSymbols` → `evaluate(..., { symbols })`), never scanner picks. Modes: `parallel` (default, concurrent eval, ticks dropped if previous eval still running) or `sequential`. Latency >50ms is logged.
- `StopLossMonitor` runs alongside the loop. Per-symbol promise queues serialize tick processing for a given symbol to avoid races on stop-loss state. Both FIXED and TRAILING types. A stop is reduced only by what actually sold and stays armed for the rest. After a sell that didn't fully fill it waits 10s, then settles that order through `getOrderStatus()` (booking late fills) before sending another; while the order is open or its state is unknown it sends nothing, so it can't sell twice. While stopped it creates no stops, but existing ones still follow every fill, so a late fill after STOP or panic sell can't leave a stop on shares already sold.
- `FeedHealthMonitor` stops the loop when ticks go stale during market hours. When prices return it resumes trading only if the loop was running when the feed went stale and neither STOP nor panic sell was pressed since.
- **Paper cash:** in paper mode `TradingEngine.executeSignal` rejects a BUY that costs more than the user's paper cash (`AccountService`), "Insufficient paper cash: need ₹X, have ₹Y"; cash is spent down across one signal's orders. Sells are never blocked.
- `RiskManager` enforces `MAX_DAILY_LOSS`, `MAX_POSITION_SIZE`, `MAX_OPEN_POSITIONS`. Saved limits apply at once. The daily loss is `PortfolioService.getDailyPnl()`: P&L since midnight IST, realized plus open positions at the live price, with positions carried in measured from yesterday's close (`MarketTick.previousClose`; from entry if the feed didn't send one). `TradingEngine` feeds it in before every order and `DailyLossMonitor` every 5s. A tripped breaker blocks every order for the rest of the IST day, strategy exits included; it is saved with its day, so it survives a restart that day and clears on the next one. Changing limits doesn't clear it. `RiskManager` owns that state; nothing else should write `circuitBroken`. `GET /api/pnl/daily` returns this number as `summary.dailyPnL` with `maxDailyLoss` (the dashboard's Today's P&L card); its `totalPnL` is different: realized today plus unrealized *since entry*. **Stop-loss execution and panic-sell bypass the circuit breaker** — that's deliberate.
- `DailyStrategyRunner` runs enabled `1day` strategies at 15:15 IST on weekdays. It is **opt-in** (no defaults fallback) and runs **only while the trading loop is on**, so START/STOP, panic-sell and the feed-health kill switch govern it too. Each config may name its own `symbols` (≤10; absent = every tracked symbol); symbols with no price today are skipped and listed in the run summary's `warnings`. Status is on `GET /api/control/status` → `dailyStrategies` (admin) and, per user, `GET /api/strategies/daily-status` (paper mode, trading on/off, next/last run, account, the caller's enabled daily configs and any symbols not in `WATCHLIST`). For configs sized as `percent` it calls `evaluate(..., { withAccount: true })`: `AccountService` reads cash from the broker's optional `getFunds()` (Zerodha: equity `available.live_balance`) or, for the paper broker, the user's paper starting cash (`GET/PUT /api/settings/paper-cash`, default ₹1,00,000) plus sells minus buys in their recorded trades. Equity adds open positions at the latest price. If cash can't be read there is **no default**: the strategy gets no account and skips its buys. Jobs run one at a time and re-read the balance, so one strategy's buys are spent before the next sizes.
- `POST /api/control/panic-sell` requires `confirmToken: "PANIC-CONFIRM"` in the body. Stops the loop and stop-loss monitor, then closes every user's **net positions from the app's own ledger** (`PortfolioService.getSnapshot`), never from `broker.getPositions()` (that returns *trades*: today's for Zerodha, nothing for paper after a restart). Where the broker implements `getHoldings()` (Zerodha: holdings + positions), each close is capped at what the account really holds, and holdings the app didn't buy are never touched. Paper fills fall back to the last ledger price when there's no live tick. Bypasses the circuit breaker; removes stop-losses of closed positions; answers 200 `success: true` only if every position closed, else **207** with per-symbol failures.

### Strategies

`BaseStrategy` (`src/strategies/`) is the abstract base. Each strategy declares a `timeframe`:

| Timeframe | Strategies | Runs | Indicators |
|---|---|---|---|
| `tick` (default) | `vwap` | every tick, via `TradingLoopService` | read the cache via `marketData.getIndicators(symbol)` — `IncrementalIndicators` keeps EMA/SMA/RSI/MACD/Bollinger updated in O(1) per tick. Don't recompute. |
| `1day` | `ma-crossover`, `rsi-reversion` | once a day via `DailyStrategyRunner`, and in backtests | recompute from `context.bars` with the `Incremental*` classes (`src/strategies/dailyIndicators.ts`) |

Rules for `1day` strategies:
- **Stateless.** No fields that change between calls. The same instance serves live runs and backtests.
- **No wall clock.** Use `context.market.asOf`, never `Date.now()`.
- **Return `[]` when `context.bars` is absent.**
- **Declare `getWarmupBars(params)` honestly.** Callers pass exactly `warmup + 1` bars, both live and in backtests.
- **Size buys with `buySizer(params, context.account)`** and spread `SIZING_PARAM_SCHEMA` / `DEFAULT_SIZING_PARAMS` into the schema and defaults (`src/strategies/dailyIndicators.ts`). `sizing: "shares"` (default) buys `orderSize`; `"percent"` buys `positionPct`% of equity, capped at cash less a 0.5% buffer (`CASH_BUFFER`) for costs and slippage, and **buys nothing without `context.account`**. Spread `buyOrderFlags(params)` into BUY orders. Never fall back to a share count.
- **When a buy sizes to 0 shares, still return the signal** with `requestedOrders: []` and `skippedReason` (from `buySkipReason()`). `TradingEngine.evaluate` logs and skips it; backtests count it (`signalCount`, `skippedSignals`) and warn when nothing fired or buys were below one share.

### Backtesting

`BacktestService` (`src/services/BacktestService.ts`) replays daily bars from `HistoricalDataService` through a `1day` strategy. `simulate()` is pure and is what the tests exercise.
- **No look-ahead:** signals from day t's close fill at day t+1's open.
- **Fills:** `PaperBroker`'s slippage plus `costBps` per side.
- **Long-only:** buys over the available cash are rejected, except %-sized buys (`sizeToCash: true`, set via `buyOrderFlags()`): those were sized at the signal close, so if the next open gaps up they fill as many shares as the cash covers (`requestedQuantity` on the trade, `resizedFills` in the metrics, plus a warning).
- **Sizing:** `simulate()` passes `account: { cash, equity }` at each signal close, so `percent` sizing grows with the account.
- **Monthly deposits:** `monthlyContribution` is credited on the first trading day of each new month, before that day's fills. Deposits are never profit: `profit` = end equity − `totalContributed`; CAGR, Sharpe and drawdown use time-weighted daily returns with the day's deposit stripped out; `moneyWeightedReturnPct` is the XIRR. The benchmark invests the same money on the same days. `initialCapital` may be 0 only with a deposit.
- **Metrics** include `exposurePct`. With the default fixed `orderSize`, strategies are usually far less invested than the buy-and-hold benchmark; read the returns against exposure.
- **Index comparison:** `benchmarkSymbol` (the API defaults to `NIFTYBEES`; `""`/`null` turns it off) invests the same cash flows in that index on the same days, with no costs, and adds `indexSymbol`, `indexProfit`, `indexReturnPct` and `indexMoneyWeightedReturnPct`. The index is never shown to the strategy. A missing index is a warning, never a failed run. `BacktestService.run` itself treats an absent `benchmarkSymbol` as off.
- **FD comparison:** `fdRatePct` (annual effective %, 0–20; off unless given) compounds the same cash flows from each flow's own date and adds `fdRatePct`, `fdProfit` and `fdReturnPct`. It is pre-tax and never changes the strategy's numbers. Idle strategy cash deliberately earns 0%, as it does in a Zerodha trading account.
- **Bad bars:** `cleanCandles()` (`src/utils/candles.ts`) drops short spikes: a close more than 50% away from the last good close that comes back within 15% of it within 3 bars. An example is Yahoo's NIFTYBEES/BANKBEES/GOLDBEES at ÷10 on 2019-12-19/20. Backtests add a warning naming the dates, and `DailyStrategyRunner` cleans live history too. `HistoricalDataService` itself returns raw data; callers choose to clean.
- **Not backtestable:** tick strategies (VWAP).
- **Storage:** runs are saved per user in LMDB through `BacktestRepo`.

## Routes

All under `/api/*`, mounted in `src/app.ts`.

| Path | Auth | Notes |
|---|---|---|
| `/api/users` | mixed | `login` public; `register` public only for bootstrap (first user = ADMIN) and dev self-signup; rest require user JWT |
| `/api/auth` | user | Zerodha + Angel One OAuth, token mgmt |
| `/api/stocks`, `/trades`, `/strategies`, `/market-data`, `/pnl`, `/settings`, `/notifications`, `/reconciliation`, `/stop-loss` | user | Standard app routes |
| `/api/backtest` | user | Run (`POST`, optional `monthlyContribution`, `benchmarkSymbol` default `NIFTYBEES`), list, get, delete saved backtests. Max 10 symbols / 10 years; tick strategies → 400 |
| `/api/scanner` | mixed | Listed scans require admin |
| `/api/admin` | admin | DB stats, backup/restore, health |
| `/api/control` | admin | Trading loop start/stop, panic-sell |
| `/api/audit-logs` | admin | Audit query/export, sensitive fields auto-redacted |
| `/api/paper` | none | Always mounted, but returns 404 unless in paper mode. No auth by design: local debug only |

Rate limits: 10000 req / 15 min globally on `/api` (dashboard polling), **60 req / 1 min** on `/api/admin`, **20 failed attempts / 15 min** per IP on `/api/users/login` and `/register`.

Security headers come from `helmet` (CSP defined in `src/app.ts`), applied before `express.static` so the dashboard gets them. No CORS headers are sent on purpose — the dashboard is same-origin.

## Frontend

Static files in `public/` served via `express.static`. No bundler.

- `index.html` + `dashboard.js` — main monitoring UI. Polls `/api/admin/health`, `/api/auth/{angelone,zerodha}/status`, `/api/reconciliation/status`, P&L endpoints.
- `params-form.js` — `window.ParamsForm`: renders/reads a strategy's `paramSchema` form (with `visibleWhen`). Shared by the Backtest and Live Strategies panels.
- `live.js` — the Live Strategies panel: enable/disable strategies, params and symbols (`PUT /api/strategies/config/:id`), paper starting cash, daily-run status. Saving **any** config means only the switched-on strategies run, VWAP included — the panel warns before the first save. `window.LivePanel.prefill(run)` is what the Backtest panel's "Use these settings live" calls.
- `backtest.js` — the Backtest panel on `index.html`. Loads when the panel is opened (no polling) and relies on `apiFetch()` / `formatCurrency()` from `dashboard.js`, which must load first.
- `orders.html` + `orders.js` — paper-mode order debug console (404 unless in paper mode).
- Auth: login form posts to `/api/users/login`, JWT stashed in `sessionStorage` (not `localStorage` — XSS hardening).

The dashboard's status tiles map directly to backend endpoints. When something says "DISCONNECTED" or "Forbidden", look at the corresponding endpoint, not just the JS.

## Environment variables

Grouped roughly by purpose. See `src/config/env.ts` for defaults and `validateEnv.ts` for required-vs-optional logic.

**Core**: `NODE_ENV`, `PORT` (3000), `WATCHLIST` (comma-separated symbols), `DRY_RUN`.

**Broker selection**: `BROKER_PROVIDER` (`paper` / `angelone` / `zerodha`), `DATA_PROVIDER` (defaults to broker; only `angelone` starts a live tick feed), `HISTORICAL_PROVIDER` (`yahoo` default / `angelone`; also feeds backtests), `PAPER_TRADING` (see Paper mode above).

**Zerodha**: `BROKER_API_KEY`, `BROKER_API_SECRET`, `BROKER_ACCESS_TOKEN`, `BROKER_REQUEST_TOKEN`, `BROKER_DEFAULT_EXCHANGE`, `BROKER_PRODUCT`, plus `ZERODHA_USER_ID` / `ZERODHA_PASSWORD` / `ZERODHA_TOTP_SECRET` for fully-automated login (no OAuth callback needed).

**Angel One**: `ANGEL_ONE_API_KEY`, `ANGEL_ONE_CLIENT_ID`, `ANGEL_ONE_PASSWORD`, `ANGEL_ONE_TOTP_SECRET`, `ANGEL_ONE_DEFAULT_EXCHANGE`, `ANGEL_ONE_PRODUCT_TYPE`. TOTP secret enables auto-refresh at 4:30 AM IST daily (token expires at 5 AM).

**Storage**: `PORTFOLIO_BACKEND` (`lmdb` / `file`), `PORTFOLIO_STORE`, `DATABASE_URL`, `POSTGRES_POOL_MIN`/`MAX`, `REDIS_URL`, `BACKUP_INTERVAL_HOURS`. Under Docker Compose, `POSTGRES_PASSWORD` and `REDIS_PASSWORD` are required and the URLs are derived from them; Postgres/Redis ports are not published on the host.

**Auth & risk**: `ADMIN_API_KEY` (required in prod; signs user JWTs and gates admin endpoints), `MAX_DAILY_LOSS`, `MAX_DAILY_LOSS_PERCENT`, `MAX_POSITION_SIZE`, `MAX_POSITION_SIZE_PER_SYMBOL`, `MAX_OPEN_POSITIONS`, `STOP_LOSS_PERCENT`, `DEFAULT_TRAILING_STOP_PERCENT`.

**Notifications**: `DISCORD_WEBHOOK_URL`, `WEBHOOK_URL`, `NOTIFICATIONS_ENABLED`, `DISCORD_BOT_TOKEN` (Discord bot for `!dashboard` tunnel via Cloudflare Quick Tunnels).

**Audit**: `AUDIT_MAX_QUEUE_SIZE`, `AUDIT_RETRY_DELAY_MS`.

## Conventions and gotchas

- **No new env-driven feature flags without a strong reason** — runtime config (settings repo) is preferred for things users would tune.
- **No silent fallbacks for required services**. Optional services (Postgres, Redis, notifications, Discord) fall back gracefully; broker auth, env validation, and ticker init do not.
- **Audit log redaction is automatic** for keys named like `password`, `token`, `secret`, `apiKey`. Don't bypass it; if you need to log something sensitive, hash it first.
- **Don't reintroduce module-level singletons.** The DI migration was deliberate. New services go in `container.ts`.
- **Don't `app.locals.foo = …` outside of `lifecycle.ts`** — the only thing on `app.locals` should be the container.
- **`getJwtSecret()` in `src/utils/jwtSecret.ts` is the only place the JWT secret is resolved.** Login signs with it; `userAuth` and `adminAuth` verify with it. Don't add another copy. Tokens minted under the dev fallback won't verify once you set a real `ADMIN_API_KEY`.
- **Registration never trusts a client-supplied role.** First user becomes ADMIN; after that only an ADMIN JWT can choose a role, and self-signup is closed in production.
- **Wrap async route handlers in `asyncHandler()`** (`src/util/asyncHandler.ts`) or catch and call `next(err)` yourself. This is Express 4: a `throw` inside a bare async handler is an unhandled rejection and crashes the process.
- **`POST /api/admin/restore` only accepts paths returned by `GET /api/admin/backups`.** `restoreFromBackup()` stages the copy and moves the live store aside, so a failed restore never deletes data. Keep it that way.
- **`POST /api/stop-loss/start|stop` are admin-only** — they control the monitor for every user.
- **Stop-loss tick processing must stay race-free.** The per-symbol promise queue in `StopLossMonitor` exists because of a real prior bug. Don't replace it with naive parallel processing.
- **Trailing stop-loss handles the "config disappears mid-update" case explicitly.** If you refactor that code, preserve the guard.
- **Tick strategies should read indicators from `marketData.getIndicators(symbol)`, not recompute.** That cache exists for latency. Daily (`1day`) strategies recompute from `context.bars` instead; see Strategies.
- **Tests use Node's built-in test runner**, not Jest/Mocha. `import { test } from "node:test"`. Mocks are deterministic fixtures from `src/data/`.

## Files an agent will most often touch

- `src/lifecycle.ts` — startup/shutdown phases.
- `src/container.ts` — DI wiring; the source of truth for what services exist.
- `src/config/env.ts` + `validateEnv.ts` — env parsing and validation.
- `src/middleware/{userAuth,adminAuth}.ts` — auth.
- `src/services/AngelOneTickerService.ts` — WebSocket ticker; sensitive to upstream protocol details (read `angelone-smartapi` skill / SmartAPI docs before changing).
- `src/services/TokenRefreshService.ts` — daily token refresh scheduler.
- `src/brokers/{Paper,Zerodha,AngelOne}Broker.ts` — order execution.
- `public/dashboard.js` — frontend; vanilla JS, polls REST endpoints. No framework.
