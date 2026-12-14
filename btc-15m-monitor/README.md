# BTC 15-Minute Market Monitor

A real-time dashboard that tracks BTC/USDT through each 15-minute candle. During the **final 3 minutes** it scans UP/DOWN probability readings and logs any that land in the **55/45, 60/40, 65/35, 70/30 or 75/25** ranges. Every observation is saved and later resolved against the candle close, so you can study how often BTC actually finished above or below its open after each kind of reading.

> **Observations only. This is not a trading tool and makes no recommendations.** It never invents or simulates market data.

## Quick start

Requirements: **Node.js 22.4 or newer** (it uses the built-in `WebSocket` and `fetch`). There are **no npm dependencies**.

```bash
cd btc-15m-monitor
npm start            # → http://127.0.0.1:8787
npm test             # unit + engine tests (offline)
```

Open the URL, click **Enable notifications**, and leave the server running. History is saved to `data/history.json` and survives restarts. Keep the server running continuously: it records data even when the browser tab is closed. Notifications appear only while a tab is open.

Make sure your computer clock is synced (NTP). The countdown uses local time.

### Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Where the dashboard is served (local only by default) |
| `FEED` | `auto` | `auto` tries `binance` → `binanceus` → `coinbase`. **US users: set `FEED=binanceus`** (Binance.com blocks US IPs) |
| `MARKET_SOURCE` | `kalshi` | `kalshi` (public exchange quotes) or `none` |
| `KALSHI_SERIES` | `KXBTC15M` | Kalshi series for "BTC Up or Down – 15 minutes" |
| `SCAN_WINDOW_SEC` | `180` | Final-window length |
| `RANGE_TOLERANCE` | `2.5` | Each range = level ± this many points (e.g. 60/40 = favored side 57.5–62.5%) |
| `MAX_SPREAD` | `0.10` | Ignore market quotes whose YES bid/ask spread is wider than this (in dollars) |
| `MODEL_OBSERVATIONS` | `true` | Also log readings from the independent model |
| `DATA_DIR` | `./data` | Where history is stored |

Example: `FEED=binanceus PORT=9000 npm start`

## What it does

- **BTC price**: a live exchange WebSocket feed (Binance / Binance.US aggTrades plus the 15m kline stream, or the Coinbase ticker), with automatic reconnect and failover. The candle **open** comes from the exchange's own 15-minute kline. After the close, the **close** is re-checked against the exchange's REST candle (`closeSource: exchange`).
- **Countdown and scanner**: candles align to UTC quarter-hours. The scanner is IDLE, then ARMING (the minute before), then **ACTIVE** at ≤ 3:00 left. It evaluates every second until the close, then resets for the next candle.
- **Three separately labeled probability sources**. They are never mixed:
  1. **Market-implied (MARKET DATA)**: Kalshi `KXBTC15M` quotes (YES = UP, NO = DOWN), using the mid of bid and ask. A quote counts only if it is for *this* candle's close, under 10 s old, and has a tight spread.
  2. **Manual entry (MANUAL ENTRY)**: you type the UP/DOWN prices you see on Robinhood's screen. Each entry is valid for 30 s. This is how you record Robinhood's own displayed prices without an API.
  3. **Model estimate (ESTIMATE · NOT MARKET DATA)**: an independent driftless random-walk estimate, P(UP) = Φ(ln(P/O) / (σ√τ)), using realized 1-minute volatility. It is an approximation only.
- **Observations**: an observation is logged the first time in a candle that a source enters a given range for a given favored side. This gives at most one observation per (source, range, side) per candle, so there are no duplicates. Each one records the timestamp, seconds left, BTC price, candle open, UP/DOWN prices, and the Kalshi ticker.
- **Notifications**: a browser notification fires on each new market or manual observation (model observations are optional: click the button again to include them). Each one shows the BTC price, the UP/DOWN prices and the time left, and is labeled as an observation, not a recommendation. Notifications are deduplicated by observation id.
- **Research**: for each source and range the dashboard shows observation count, distinct candles, frequency per scanned candle, how many candles finished UP, DOWN or flat, the favored side's hit rate with a **95% Wilson interval**, the average implied probability, and first/last timestamps. The assessment column says **"Insufficient sample"** until n ≥ 30. After that it reports only whether the outcome rate is consistent with the implied probability. It never claims an edge. Use `/api/export.csv` for your own analysis.

### API

`GET /api/state` · `GET /api/stream` (SSE) · `GET /api/observations?limit=` · `GET /api/candles` · `GET /api/stats` · `GET /api/export.csv` · `POST /api/manual {upPrice, downPrice}` · `DELETE /api/manual`

## Data sources and the Robinhood limitation

**Robinhood has no authorized API for event-contract (prediction market) prices.**

- Robinhood's official [Crypto Trading API](https://robinhood.com/us/en/support/articles/crypto-api/) (Ed25519-signed API keys) covers crypto spot quotes and orders only, e.g. `best_bid_ask` for `BTC-USD`. It does **not** expose event contracts or the UP/DOWN prices of a 15-minute market.
- Robinhood's help pages describe prediction markets as a feature of the mobile app (view-only on web), with no developer access. Third-party reviews also list "no event-contract API".
- Unofficial libraries that call Robinhood's private app endpoints exist, but this project **does not use them**. Doing so would mean using private endpoints or replaying your login session, which the requirements rule out.

**What the app does instead:**

1. **Kalshi public market data** (`GET /trade-api/v2/markets?series_ticker=KXBTC15M`), which needs no login. Robinhood's event contracts have been offered through Kalshi, and Kalshi lists a "BTC Up or Down – 15 minutes" series. These are **Kalshi's exchange quotes, not Robinhood's screen**. Robinhood's displayed price can differ because of its own fees and spread, and you should confirm in the app that Robinhood lists the same contract. The dashboard labels them that way.
2. **Manual entry** of the prices Robinhood shows you, tagged as source `manual`.
3. The **independent model**, always labeled as an estimate.

If Robinhood ever publishes an authorized event-contract API, add a provider in `src/` with the same `fetchForCandle(candleEnd)` interface as `src/kalshi.js` and select it with `MARKET_SOURCE`.

### Settlement caveat

Outcomes here compare the **exchange candle's** close with its open (BTC/USDT on Binance or Coinbase). Kalshi's 15-minute contracts settle on the **CF Benchmarks BRTI**, averaged over the last 60 seconds, against the contract's own target price. When BTC is close to the open, the two can disagree. When Kalshi publishes a contract result, the log stores it in the "Contract result" column so you can compare.

## Interpreting results honestly

- Observations in the same candle are correlated. Five ranges across three sources are many comparisons, so some will look "significant" by chance.
- Even a hit rate above the implied probability does not mean a profit after spread, fees and settlement differences.
- Collect hundreds of resolved observations per range before drawing conclusions. The dashboard will not call anything an edge.

## Layout

```
server.js          HTTP + SSE server, static files
src/engine.js      candle lifecycle, scanner, observation logging, resolution
src/feeds.js       exchange WebSocket feeds + REST candle lookups
src/kalshi.js      Kalshi public market-data client + parser
src/model.js       independent probability estimate
src/ranges.js      55/45 … 75/25 classification
src/stats.js       aggregation, Wilson intervals, assessment
src/store.js       durable JSON history
public/            dashboard (vanilla JS, no build step)
test/              node:test suite
```
