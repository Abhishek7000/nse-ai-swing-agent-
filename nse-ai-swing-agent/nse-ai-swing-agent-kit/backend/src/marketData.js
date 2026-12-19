// Register only adapters authorised to provide NSE data. No adapter is bundled.
const adapters = Object.freeze({});

function getConfiguredProvider() {
  const providerName = process.env.MARKET_DATA_PROVIDER?.trim();
  if (!providerName || providerName === "unconfigured") return null;
  const adapter = adapters[providerName];
  return adapter ? { name: providerName, adapter } : null;
}

function getMarketDataStatus() {
  const configured = getConfiguredProvider();
  return {
    configured: Boolean(configured),
    provider: configured?.name || "unconfigured",
  };
}

async function getCandles(symbol, timeframe) {
  const configured = getConfiguredProvider();
  if (!configured) {
    throw Object.assign(
      new Error("No authorised market-data adapter is configured. Live scanning is disabled."),
      { status: 503 },
    );
  }
  return configured.adapter.getCandles(symbol, timeframe);
}

export { getCandles, getMarketDataStatus };
