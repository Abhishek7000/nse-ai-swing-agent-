# NSE AI Swing Trading Agent — Mobile Web Kit

A mobile-first, **manual-execution** research dashboard for NSE cash-equity swing trading.
It calculates technical indicators from OHLCV candles and produces transparent rule-based
research scores. It does not place orders and does not promise profitable signals.

## Included indicators

- VWAP (session VWAP; requires intraday candles and volume)
- RSI(14)
- MACD(12, 26, 9): MACD line, signal line, histogram
- SMA: 20, 50, 100, 200
- EMA: 9, 21, 50, 200
- ATR(14)
- Bollinger Bands(20, 2)
- ADX(14), +DI, -DI
- Supertrend(10, 3)
- Stochastic(14, 3)
- Volume SMA(20)
- Daily pivot, R1/R2, S1/S2

The scanner uses a transparent weighted confluence score, trend filters, ATR-based
stop/target estimates and position sizing. These are research estimates, not trade orders.

## Project structure

```text
backend/
  src/
    server.js
    indicators.js
    analysis.js
    marketData.js
  test/indicators.test.js
frontend/
  index.html
  src/main.jsx
  src/App.jsx
  src/styles.css
```

## Run locally (or in a cloud development workspace)

Requirements: Node.js 20+ and npm.

1. `cd backend && npm install`
2. Copy `.env.example` to `.env` and configure it.
3. `npm run dev`
4. In another terminal: `cd frontend && npm install`
5. `npm run dev -- --host 0.0.0.0`

The frontend uses `VITE_API_URL`; default is `http://localhost:5000`.

## Market data is intentionally not faked

The API starts in `unconfigured` mode and returns HTTP 503 for live scans until a
real market-data adapter is configured. Do not put broker passwords, API keys, JWTs,
TOTP seeds or SmartAPI tokens in the frontend or GitHub. Keep credentials in backend
environment secrets only.

`backend/src/marketData.js` defines the provider contract. Implement an authorised
Angel One SmartAPI adapter (or another licensed NSE data provider) there. Confirm the
provider's current terms, instrument-token mapping, rate limits and historical candle
availability before enabling live scans. Do not scrape NSE pages or bypass provider access.

## Deploy

- Frontend: deploy `frontend` as a Vite static site (e.g. Vercel). Build command:
  `npm run build`; output directory: `dist`.
- Backend: deploy `backend` as a Node web service (e.g. Render). Build command:
  `npm install`; start command: `npm start`.
- Set backend `FRONTEND_ORIGIN` to the deployed frontend origin.
- Set frontend `VITE_API_URL` to the backend URL, then redeploy.
- Add secrets only in the hosting provider's environment-variable settings.

Free hosting plans can sleep, throttle requests or change their terms. Live market data
may require a paid licensed subscription. Check current provider pricing before use.

## Risk controls

- Default risk budget is 0.5% of configured capital per idea (editable).
- Position quantity is based on capital risk / (entry - stop), capped by available capital.
- The app is a decision-support tool; verify price, liquidity, spreads, corporate actions
  and market conditions yourself. No automatic order placement.
- Never use borrowed money for trading. Paper-test and forward-test before risking capital.

## API

- `GET /api/health`
- `GET /api/config`
- `POST /api/analyze` with `{symbol, timeframe, candles, capital, riskPercent}`
- `POST /api/scan` with `{symbols, timeframe, capital, riskPercent}` (requires provider)

Candle schema: `{time, open, high, low, close, volume}`. Supply chronological candles,
oldest first. At least 200 candles are recommended for long moving averages.
