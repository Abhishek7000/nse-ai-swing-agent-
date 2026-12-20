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
protected SmartAPI login succeeds. Credentials and tokens are never sent to React.
