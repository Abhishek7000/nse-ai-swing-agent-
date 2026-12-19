# NSE AI Swing Trading Agent

Phase 2 provides an indicator and technical-analysis engine, a bounded 100-symbol
scanner architecture, and a mobile-first React dashboard. All results are research
estimates; execution is manual only.

The application source and local setup instructions are in
[`nse-ai-swing-agent/nse-ai-swing-agent-kit/`](nse-ai-swing-agent/nse-ai-swing-agent-kit/README.md).
A downloadable source bundle is available as
[`nse-ai-swing-agent-development-kit.zip`](nse-ai-swing-agent-development-kit.zip).

No market-data provider is bundled or activated. Live scanning returns HTTP 503 until
an authorised provider adapter is implemented and configured on the backend.
