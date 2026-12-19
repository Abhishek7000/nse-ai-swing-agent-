# NSE AI Swing Trading Agent

Phase 3 adds backend-only Angel One SmartAPI authentication and market data to the
Phase 2 indicator engine, 100-symbol scanner, and mobile-first React dashboard. Results
are research estimates; execution is manual only.

The application source and local setup instructions are in
[`nse-ai-swing-agent/nse-ai-swing-agent-kit/`](nse-ai-swing-agent/nse-ai-swing-agent-kit/README.md).
A downloadable source bundle is available as
[`nse-ai-swing-agent-development-kit.zip`](nse-ai-swing-agent-development-kit.zip).

Angel One data access stays disabled until backend credentials are configured and a
protected SmartAPI login succeeds. Credentials and tokens are never sent to React.
