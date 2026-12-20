# NSE AI Swing Trading Agent — Mobile Web Kit

A mobile-first, manual-execution research dashboard for NSE cash equities and provider-listed
F&O contracts. The Phase 2 indicator engine is integrated with Angel One SmartAPI authentication and market data.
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

## Architecture and provider selection

The Express backend selects the Angel One or FYERS adapter using
`MARKET_DATA_PROVIDER=angelone` or `MARKET_DATA_PROVIDER=fyers` on startup.
The selected adapter supplies historical candles to the existing indicator and
scanner modules. Broker credentials and access tokens stay in backend memory.
The React app displays the selected provider and paper research results. Changing
providers requires editing the backend `.env` and restarting the backend.
When FYERS is selected, the backend binds to `127.0.0.1` by default. Override
`HOST` only behind an authenticated HTTPS deployment; the existing analysis and
scanner routes are not a substitute for deployment-level access control.

## FYERS (experimental; live account access unverified)

Set `MARKET_DATA_PROVIDER=fyers`, `FYERS_APP_ID`, `FYERS_SECRET_KEY`,
`FYERS_REDIRECT_URI`, and a strong random `AUTH_ENDPOINT_SECRET` in `backend/.env`.
The redirect URI must exactly match the URI registered with FYERS and use
`/api/auth/fyers/callback`. Use `http://localhost:5000/api/auth/fyers/callback`
for a local phone setup; non-local redirects must use HTTPS. Never share `.env`,
authorization codes, access tokens, or the protection key.

From the local dashboard, enter the protection key and select **Start FYERS login**.
Complete FYERS login and consent in the browser. After the callback reports success,
return to the app and refresh. Alternatively, POST an empty body to
`/api/auth/fyers/start` with `x-auth-protection-key`, visit the returned URL, and
complete the callback in the same backend process. OAuth state is single-use and
expires after five minutes. Tokens are held in memory only, expire at the next
06:30 IST cutoff, and are cleared on restart or protected
`POST /api/auth/fyers/logout`; no remote token revocation is claimed.

The FYERS adapter loads the published NSE cash, BSE cash and derivatives symbol masters,
checks exact listed symbols/contracts, and calls the documented historical, quote,
depth and options-chain APIs. The protected
`GET /api/market/instruments?q=...` and `GET /api/market/quotes?symbols=SBIN,TCS`
and `GET /api/market/depth?symbol=SBIN` routes require `x-auth-protection-key`.
Quote `tt` is treated as the provider's last-trade timestamp when returned; absent or
stale timestamps are not eligible for liquidity ranking. The depth API does not include
a verified timestamp and its payload is labelled accordingly. Historical scan candles
are validated and incomplete candles discarded before analysis. Existing indicator,
breakout and confluence calculations run unchanged on FYERS candles.

`GET /api/options/status` reports the index contracts detected from the current cash
and derivatives masters. `GET /api/options/underlyings` and
`POST /api/options/chain` require an authenticated FYERS session. The options chain
supports NIFTY (`NSE:NIFTY50-INDEX`), BANKNIFTY (`NSE:NIFTYBANK-INDEX`) and SENSEX
(`BSE:SENSEX-INDEX`) only when matching indices and CE/PE instruments are listed in
the published masters. The chain's available expiry timestamps, strikes, symbols,
lot sizes and CE/PE rows come from FYERS data and exact master entries; ATM is the
nearest returned strike to the provider's underlying LTP. FYERS option Greeks are
shown only when returned: its documentation specifies Theta per day and Vega per
1 percentage-point IV change. Missing contract quotes, provider timestamps or Greeks
are not synthesized. A contract with a missing or older-than-five-minute quote is
marked stale and the chain is not marked fully available.

FYERS live ticks use the official `fyers-api-v3` Data Socket SDK, with subscribe and
unsubscribe support, SDK auto-reconnect (10 attempts), connection status and graceful
disconnect. SDK-managed protocol heartbeat is used. Subscription limits and socket
access vary by plan/account. `/api/health` and `/api/scheduler/status` show selected
provider, authentication, last provider timestamp/request, connection and error state.
The existing Angel One options and stream adapters remain selected and unchanged when
`MARKET_DATA_PROVIDER=angelone`.

The FYERS scanner ranks NSE equities by fresh quote volume, excludes missing/stale
quote timestamps and requires 100 eligible symbols for a default scan. It returns the
existing indicator analysis, breakout levels, confluence Top 5, company names where
available, and ranking basis. It runs in-process paper scans hourly at 10:15–15:15
IST and daily at 15:45 IST on weekdays; daily uses completed daily bars and hourly
uses completed 1-hour bars. Exchange holidays are not checked, jobs do not persist
across restarts, and missed intervals are not replayed. The existing holding-period
and fundamentals limitations remain.

FYERS strategy payoff analysis is unavailable; this integration does not add any
order-placement path. FYERS endpoint permissions, account access and live responses
remain unverified in this environment. A passing mock test is not proof of broker
connectivity or entitlement.

Reference: [FYERS authentication](https://fyers.in/api-docs/v3/api/authentication/individual-app/authentication-flow/),
[historical data](https://fyers.in/api-docs/v3/api/market-data/historical-data/),
[quotes](https://fyers.in/api-docs/v3/api/market-data/quotes/),
[market depth](https://fyers.in/api-docs/v3/api/market-data/market-depth/),
[option chain and Greeks](https://fyers.in/api-docs/v3/api/market-data/option-chain/),
[Data Socket](https://fyers.in/api-docs/v3/api/websockets/data-socket/overview/),
[official Node SDK](https://www.npmjs.com/package/fyers-api-v3),
and [symbol master](https://fyers.in/api-docs/v3/api/market-information/symbol-master/symbol-master-json/).

## Android Termux setup

Use the maintained Termux app from F-Droid or GitHub, not the obsolete Play Store
release. No cloud IDE is required. In Termux:

```sh
pkg update && pkg upgrade
pkg install nodejs-lts git
git config --global user.name "Your name"
git config --global user.email "your-email@example.com"
git clone https://github.com/Abhishek7000/nse-ai-swing-agent-.git
cd nse-ai-swing-agent-
git switch feature/fyers-api-integration
cd nse-ai-swing-agent/nse-ai-swing-agent-kit
cp backend/.env.example backend/.env
```

Edit `backend/.env` with a Termux editor (for example install `nano` with
`pkg install nano` and run `nano backend/.env`). Set the FYERS fields above or
select Angel One and set its fields below. Create your own long random
`AUTH_ENDPOINT_SECRET`; do not commit `.env` or paste it into public logs.
Register the exact localhost redirect with FYERS first; if FYERS does not allow
your registered URI, use a securely hosted HTTPS callback you control instead.

```sh
npm --prefix backend install
npm --prefix frontend install
npm --prefix backend start
```

Open a second Termux session in the same kit directory and run:

```sh
npm --prefix frontend run dev -- --host 127.0.0.1
```

Open `http://localhost:5173` in the phone browser. Keep both Termux sessions
running. Test with `npm --prefix backend test` and
`npm --prefix frontend run build`. If npm fails, check `node --version` (20.10+),
network connectivity and storage. If the app cannot connect, check both processes,
ports 5000/5173, `FRONTEND_ORIGIN`, and `VITE_API_URL`. For FYERS login errors,
check the exact registered redirect URI, app credentials, clock, and account
permissions; tokens expire daily. Do not expose the dev server to untrusted networks.

All signals are paper research only. No live order placement is implemented and
neither scores nor hypothetical targets guarantee returns.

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
The latest completed candle may still be stale, so these are provisional research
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

## F&O options intelligence

The F&O workspace reads eligible OPTIDX/OPTSTK contracts (plus listed index futures)
from the current Angel One instrument master, using provider symbols, segment, token,
expiry, strike and lot size. It does not impose a weekly expiry schedule. NSE NFO
indices/stocks appear only when present in the master; SENSEX appears only when a BFO
contract is listed and quote access succeeds. Search and expiry choices are sourced
from the published contract data.

The backend uses Angel One's documented FULL quote endpoint for spot, option and
front-future quotes. It presents LTP, depth bid/ask, volume, open interest, change in
OI when returned, and provider timestamps. Missing timestamps, stale data (older than
five minutes), zero bids, crossed quotes, missing prices or failed permissions are
never treated as live opportunities. Only fresh two-sided quotes with non-zero volume
and configured spread/OI filters can be recommended or used in a strategy payoff.
WebSocket subscriptions are limited to listed ATM-neighbour contracts; access is
account-dependent.

The [Angel One SmartAPI documentation](https://smartapi.angelone.in/docs) describes
FULL market quotes and the Option Greeks endpoint for NSE options, but the Greeks path
is inconsistent between the documentation page and examples. The adapter tries the
documented marketData path and a legacy order path only on 404/405. Endpoint access
and actual account permissions are not known until a request succeeds. BFO Greeks
fall back to the model. Provider Greek value scaling is not described in the endpoint
documentation and is labelled accordingly. Normalized displayed Greeks use the tested Black–Scholes
model; a valid provider IV is used as its volatility input, otherwise IV is solved
from a fresh option bid/ask midpoint and live spot. Raw provider Greeks are shown
separately because their unit scaling cannot be verified from documentation. No Greek
or IV is fabricated when input data is missing, stale or near expiry.

Model assumptions are annual continuously compounded risk-free rate 6% and dividend
yield 0%, both configurable using `OPTIONS_RISK_FREE_RATE` and
`OPTIONS_DIVIDEND_YIELD`. These are assumptions, not live rates or dividend forecasts.
Model Delta is option value per ₹1 underlying move; Gamma is Delta change per ₹1 move;
Theta is ₹ option value per calendar day; Vega is ₹ option value per 1 percentage-point
IV change; IV is annualized percent. Provider raw values are labelled where their
unit scaling is unspecified.

ATM selection uses the nearest strike actually listed. The CE and PE buying scanner
prefers absolute Delta near 0.50 but requires fresh quotes and liquidity. Its 0–100
confidence value is a ranking heuristic, never probability of profit. Long-entry
references use ask prices; illustrative premium risk levels and exit checks are
research prompts, not orders.

Long Call, Long Put, Bull Call Spread, Bear Put Spread, Long Straddle, Long Strangle,
Iron Condor and Iron Butterfly payoff analysis uses actual contract quotes, strikes,
lot sizes and expiry. Short option legs are included only when protected by farther
long wings. Output includes leg quantities, debit/credit, expiry payoff, maximum
profit/loss, breakeven, combined Greeks and exit/adjustment prompts. Payoff excludes
fees, taxes, slippage and early exercise. Margin is unavailable unless verified
broker margin data is provided; naked short options and order placement are not
implemented.

Options are combined with completed 5-minute, 15-minute, 1-hour, daily and weekly
underlying candles. Incomplete bars are discarded before indicator/breakout analysis.
The response includes trend alignment, volume-confirmed breakout status, support and
resistance, and spot/front-future context when fresh futures quotes are available.
Holiday calendars and dividends are not inferred. No directional or non-directional
strategy is asserted when timeframes or required quotes are unavailable.

The dashboard offers Index Options, Stock Options, Option Chain, Greeks, ATM Finder,
Option Buying Scanner, Directional Strategies, Non-Directional Hedging and Strategy
Payoff Analysis. Angel One API documentation does not verify the user's account
entitlements, NFO/BFO quote access, WebSocket segment access, or availability of
particular live contracts. Check `/api/options/status`; denied or missing capabilities
are explicitly returned as unavailable. News/fundamentals and MCX remain unavailable
without verified data providers.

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
- `GET /api/options/status` and `GET /api/options/underlyings`
- `POST /api/options/chain` with `{underlying, exchange, expiry?, minVolume?,
  minOpenInterest?, maxSpreadPercent?}`
- `POST /api/options/strategy` with `{underlying, exchange, expiry, strategy}`
  where strategy is `long-call`, `long-put`, `bull-call-spread`,
  `bear-put-spread`, `long-straddle`, `long-strangle`, `iron-condor`, or
  `iron-butterfly`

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
