# NSE AI Swing Trading Agent

Phase 4 extends the Phase 1/2 analysis engine and Phase 3 Angel One SmartAPI market-data
integration with instrument-master-driven index/stock options, quote-based Greeks and
IV, ATM recommendations, and paper-only strategy payoff analysis. Results are research
estimates; execution is manual only.

The application source and local setup instructions are in
[`nse-ai-swing-agent/nse-ai-swing-agent-kit/`](nse-ai-swing-agent/nse-ai-swing-agent-kit/README.md).
A downloadable source bundle is available as
[`nse-ai-swing-agent-development-kit.zip`](nse-ai-swing-agent-development-kit.zip).

Angel One data access stays disabled until backend credentials are configured and a
protected SmartAPI login succeeds. An experimental FYERS adapter supports protected
OAuth login, instrument-master-validated NIFTY/BANKNIFTY/SENSEX option chains,
historical candles, quotes, depth, and the official Node Data Socket SDK. FYERS account
access and endpoint entitlements have not been verified. Credentials and broker tokens
stay on the backend.

The FYERS provider also ranks up to 100 NSE equities by fresh quote volume and runs
in-process hourly and daily paper scans. The exchange holiday calendar is not integrated;
scheduled results are volatile and are lost on backend restart.

The backend selects `MARKET_DATA_PROVIDER=angelone` or `fyers` at startup. The React
dashboard uses the selected backend provider; it does not switch brokers independently.
See the kit README for API details, security guidance and Android Termux setup.
