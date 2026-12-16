# Algo Trade Service

A TypeScript backend for trading Indian equities (NSE), on paper or through
Zerodha. It takes live prices over a WebSocket, runs strategies against them,
checks every order against risk limits and keeps its own ledger. A backtester
and a dashboard are built in.

Much of the code is about what happens when something goes wrong.
[Try to break a live model of it](https://achald.me/#live-model).

It starts in paper mode, with no broker account and no real money.

## How it works

```mermaid
flowchart LR
    feed[Price feed] --> strategy[Strategy]
    strategy --> risk[Risk check]
    risk --> broker[Broker]
    broker --> ledger[Ledger]
    feed --> stop[Stop-loss]
    stop -- always allowed --> risk
```

Prices and orders are separate, so either side can change without touching the
other. Live prices come from Angel One's WebSocket. Orders go to Zerodha or to a
simulated paper account. Both sit behind an interface.

## When things go wrong

| If this happens | The service does this | Code |
|---|---|---|
| Prices stop arriving | Stops trading once the newest price is over 30 seconds old. Starts again when prices return, unless someone pressed STOP | [FeedHealthMonitor](src/services/FeedHealthMonitor.ts) |
| The broker can't be reached | Skips the strategy, so no orders pile up waiting | [TradingEngine](src/services/TradingEngine.ts) |
| The day's loss passes the limit | Blocks every order except stop-losses and panic sell, until midnight IST | [RiskManager](src/services/RiskManager.ts), [DailyLossMonitor](src/services/DailyLossMonitor.ts) |
| A stop-loss only partly sells | Keeps it armed for the rest, and checks the first order before sending another | [StopLossMonitor](src/services/StopLossMonitor.ts) |
| A strategy is already selling the same stock | Calls that order off first, so the same shares are never sold twice | [OpenOrderMonitor](src/services/OpenOrderMonitor.ts) |
| A startup step fails or takes over 30 seconds | Exits instead of running half working | [lifecycle](src/lifecycle.ts) |
| A database restore fails | Leaves the current data in place | [DatabaseManager](src/db/DatabaseManager.ts) |

## Run it

You need Node.js 20 or newer. One dependency (`talib`) is a native module, so you
also need Python and a C++ compiler.

```bash
npm install
npm run dev
```

Open http://localhost:3000 and create the first user, who becomes the admin:

```bash
curl -X POST http://localhost:3000/api/users/register \
  -H 'Content-Type: application/json' \
  -d '{"username": "admin", "password": "choose-a-password"}'
```

Backtests work straight away, using daily prices from Yahoo Finance. Live prices
need an Angel One API key ([setup guide](docs/ANGEL_ONE_SETUP.md)). Real orders
need a Zerodha login ([setup guide](docs/ZERODHA_AUTHENTICATION.md)).

## Strategies and backtests

| Strategy | Runs |
|---|---|
| VWAP | On every price |
| Moving average crossover | Once a day |
| RSI mean reversion | Once a day |

The daily strategies can be backtested. A signal from one day's close fills at
the next day's open, with slippage and costs, so a run can't use prices it
wouldn't have had. Each run is compared with buying and holding, and with putting
the same money into an index fund on the same days.

To add a strategy, extend [`BaseStrategy`](src/strategies/BaseStrategy.ts). To add
a broker, implement [`BrokerClient`](src/brokers/BrokerClient.ts).

## API

Every route is under `/api`. Log in at `/api/users/login` and send the token as
`Authorization: Bearer <token>`.

| Route | What it does | Who |
|---|---|---|
| `/users` | Register, log in, current user | Anyone, user |
| `/strategies`, `/backtest` | Configure strategies, run and save backtests | User |
| `/trades`, `/stocks`, `/pnl`, `/market-data` | Ledger, profit and loss, latest prices | User |
| `/stop-loss`, `/settings`, `/reconciliation` | Stop-losses, risk limits, ledger and broker comparison | User |
| `/auth`, `/notifications` | Broker logins, alerts | User |
| `/control` | Start, stop, panic sell | Admin |
| `/admin`, `/audit-logs` | Backup, restore, health, audit trail | Admin |

There is a [Postman collection](docs/algo-trade.postman_collection.json).

## Settings

Copy `.env.example` to `.env`. These matter most:

| Variable | Default | Meaning |
|---|---|---|
| `BROKER_PROVIDER` | `paper` | Where orders go: `paper` or `zerodha` |
| `PAPER_TRADING` | `false` | `true` sends every order to the paper account, whatever the broker |
| `DATA_PROVIDER` | same as broker | Set to `angelone` for live prices |
| `WATCHLIST` | five large NSE stocks | Symbols to follow |
| `MAX_DAILY_LOSS` | `5000` | Daily loss limit, in rupees |
| `MAX_POSITION_SIZE` | `100000` | Largest order, in rupees |
| `MAX_OPEN_POSITIONS` | `5` | Most stocks held at once |
| `STOP_LOSS_PERCENT` | `3` | How far below the buy price a stop-loss sells |
| `ADMIN_API_KEY` | none | Required in production |

## Tests

```bash
npm test
npm run lint
npm run build
```

CI runs all three on every pull request, then builds the Docker image.

## Limits

- The order path is tested against simulated brokers, not a live account.
- Backtests use daily prices only.
- Each deployment is for one operator.
- PostgreSQL and Redis can be connected, but nothing depends on them yet.
  Everything is stored in LMDB.

The [changelog](docs/CHANGELOG.md) has the full list. This is a personal project,
not financial advice.
