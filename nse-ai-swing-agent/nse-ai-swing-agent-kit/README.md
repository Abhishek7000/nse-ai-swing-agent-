# NSE AI Swing Trading Agent — Mobile Web Kit

A mobile-first, manual-execution research dashboard for NSE cash equities. The Phase 2
indicator engine is integrated with Angel One SmartAPI authentication and market data.
Scores and levels are research estimates, not trade recommendations or promises.

## Technical analysis

The engine preserves VWAP, RSI(14), MACD(12,26,9), EMA(9/21/50/200), SMA(20/50/100/200),
ATR(14), Bollinger Bands, ADX and directional indicators, Supertrend, Stochastic,
Volume SMA(20), and previous-session pivot levels. Results include bullish/bearish/
neutral trend, a rule-based 0–100 confluence score, indicator explanations, entry,
stop, two targets, estimated risk/reward, and position sizing. The score is not a
probability of profit.

Calculations require finite, positive OHLC prices, non-negative volume, valid timestamps
and strictly chronological candles. Invalid or missing candles are rejected, and
indicator warm-up values remain `null`. VWAP resets at each NSE session (Asia/Kolkata);
daily and weekly candles are not treated as an intraday VWAP signal. Pivots use the previous
completed session; weekly candles cannot provide previous-session pivots.

## Run locally

Requirements: Node.js 20.10+ and npm.

1. `cd backend && npm install`
2. Copy `backend/.env.example` to `backend/.env` and set server-side credentials.
3. `cd backend && npm run dev`
4. In another terminal, `cd frontend && npm install`
5. `cd frontend && npm run dev -- --host 0.0.0.0`

The frontend uses `VITE_API_URL`; the default is `http://localhost:5000`.

## Angel One SmartAPI configuration

The backend includes SmartAPI login, token refresh/logout, historical NSE candles
(1-minute, 5-minute, 15-minute, 1-hour and daily), weekly aggregation, a daily-cached official instrument master,
and Angel One's market-data WebSocket. Data remains unavailable until credentials are
configured and the protected login endpoint succeeds. No API credentials, JWT, refresh
token, or feed token are sent to React.

Copy `backend/.env.example` to `backend/.env` and set:

- `ANGEL_ONE_API_KEY`, `ANGEL_ONE_CLIENT_CODE`, `ANGEL_ONE_PIN`,
  `ANGEL_ONE_TOTP_SECRET`
- `AUTH_ENDPOINT_SECRET` to a random secret at least 24 characters long
- `ANGEL_ONE_LOCAL_IP`, `ANGEL_ONE_PUBLIC_IP`, and `ANGEL_ONE_MAC_ADDRESS` to values
  accepted for your SmartAPI application

Keep `.env` out of source control and use deployment-provider secrets in production.
Start the backend, then authenticate from a trusted operator shell (never embed the
protection secret in the frontend):

```sh
curl -X POST http://localhost:5000/api/auth/login \
  -H 'x-auth-protection-key: YOUR_AUTH_ENDPOINT_SECRET'
```

`POST /api/auth/logout` uses the same protection header. The JWT, refresh token and
feed token exist only in backend memory; process restart clears the session. Session
expiry and refresh are checked server-side.

Historical requests are bounded to 30 calendar days for 1-minute candles, 100 days
for 5-minute, 200 days for 15-minute, 400 days for 1-hour, and 2000 days for daily candles. Historical calls
are paced at a conservative maximum of 3 requests/second, 180/minute and 5000/hour,
with in-flight request deduplication, short-lived candle caching and bounded retries.
Verify the current API entitlements and limits on your Angel One account.

With no symbol list, a scan uses up to 100 verified NSE equity symbols from the official
instrument master and ranks up to five successful analyses. The live WebSocket follows
those candidates. Provider ticks may include LTP, OHLC and volume depending on packet
mode; the application does not infer a complete OHLCV candle from an LTP-only update.
The browser receives sanitized server-sent events, never broker authentication data.

No sample market data is substituted when the provider is unavailable. Angel One API
access and historical availability depend on account entitlements; mocked tests do not
verify real authentication or live data retrieval.

The scan also returns at most 30 breakout candidates and their first five as
`topFiveBreakouts`, without changing the existing confluence `topFive`. A bullish
breakout closes above the preceding 20 candles' highest high; a bearish breakout
closes below their lowest low. Volume is confirmed only when it exceeds the mean
volume of those 20 candles; a zero mean makes confirmation unavailable. Candidates
rank confirmed volume first, then breakout distance in ATRs, then percentage distance.
The latest candle may still be forming or stale, so these are provisional research
signals, not verified or guaranteed trades. The dashboard offers 5-minute, 15-minute,
1-hour, daily and weekly scans. Weekly candles aggregate available daily candles by
Monday–Sunday in Asia/Kolkata, with first open/time, maximum high, minimum low, last
close and summed volume. The first and last weeks can be partial, including when a
requested range starts or ends midweek; missing provider days are not filled. Weekly
requests use daily history (default 1800 calendar days, maximum 2000).

Breakout analysis is separate from the existing confluence trend plan. A bullish
20-candle breakout yields a research BUY when ATR-based levels are valid: entry at
the latest candle close, stop 1.5 ATR below, targets 2 and 3 ATR above. Exit conditions
are the stop, either target, or a close below the breakout level. A bearish breakdown
is a SELL/exit-long signal, not a short-sale plan; no breakout or invalid bullish
levels means WAIT. Volume confirmation affects ranking, not the signal. Levels do not
represent executable prices and gaps or slippage may cause different fills. Intraday and swing
tabs share the scanner; a two-week holding limit and extended-swing fundamentals are
not yet implemented.

F&O, index options and Greeks, options hedging, MCX, news and watchlist tabs are placeholders, not
implemented features. SmartAPI segment entitlements and real connectivity must be
verified on the user's own account; news and fundamentals need an authorised provider.

## Risk controls and execution

- Default capital is ₹50,000; default risk budget is 0.5% per idea.
- Position quantity uses stop distance plus configurable transaction-cost and slippage
  estimates and is capped by available capital.
- No order placement, modification, cancellation, automatic execution, or borrowed
  capital assumptions are implemented.
- Independently verify price, liquidity, spreads, corporate actions and market
  conditions. Paper-test before making manual decisions.

## API

- `GET /api/health`, `GET /api/config`
- `GET /api/market/candles?symbol=RELIANCE&timeframe=1day&from=...&to=...`
- `GET /api/market-stream` for sanitized status and live ticks
- `POST /api/auth/login` and `POST /api/auth/logout` (require
  `x-auth-protection-key`)
- `POST /api/analyze` with `{timeframe, candles, capital, riskPercent,
  transactionCostPercent, slippagePercent}`
- `POST /api/scan` with `{symbols?, timeframe, capital, riskPercent}`; requires an
  authenticated provider session

Candle schema: `{time, open, high, low, close, volume}`. Supply oldest-first
chronological candles. Indicator warm-ups are independent; SMA 200 requires at least
200 candles.

Run backend tests with `cd backend && npm test`; build the React dashboard with
`cd frontend && npm run build`. The backend tests mock Angel One responses and do not
claim live provider connectivity.

## Deployment

- Deploy `frontend` as a Vite static site (`npm run build`, output `dist`).
- Deploy `backend` as a Node service (`npm install`, start `npm start`).
- Set backend `FRONTEND_ORIGIN` and frontend `VITE_API_URL`.
- Add broker credentials only to the backend host's secret environment settings.
- Check current Angel One pricing, data entitlements and terms before use.
