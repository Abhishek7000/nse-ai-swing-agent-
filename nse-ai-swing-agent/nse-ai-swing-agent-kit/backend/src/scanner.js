import { analyzeCandles, validateRiskInputs } from "./analysis.js";
import { getCandles } from "./marketData.js";

const MAX_SYMBOLS = 100;
const DEFAULT_CONCURRENCY = 5;
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&_-]{0,29}$/;

function normalizeSymbols(symbols) {
  if (!Array.isArray(symbols) || symbols.length === 0 || symbols.length > MAX_SYMBOLS) {
    throw new TypeError(`Provide 1-${MAX_SYMBOLS} NSE symbols.`);
  }
  const normalized = symbols.map((symbol) => {
    if (typeof symbol !== "string" || !SYMBOL_PATTERN.test(symbol.trim().toUpperCase())) {
      throw new TypeError("Each symbol must be a valid NSE ticker.");
    }
    return symbol.trim().toUpperCase();
  });
  return [...new Set(normalized)];
}

async function scanSymbols({
  symbols,
  timeframe = "1day",
  capital = 50000,
  riskPercent = 0.5,
  fetchCandles = getCandles,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  const tickers = normalizeSymbols(symbols);
  if (typeof timeframe !== "string" || !/^[a-zA-Z0-9_-]{1,20}$/.test(timeframe)) {
    throw new TypeError("Timeframe must be a non-empty identifier of at most 20 characters.");
  }
  validateRiskInputs(capital, riskPercent);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError("Scanner concurrency must be a positive integer.");
  }

  const results = Array(tickers.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tickers.length) {
      const index = nextIndex;
      nextIndex += 1;
      const symbol = tickers[index];
      try {
        const candles = await fetchCandles(symbol, timeframe);
        results[index] = {
          symbol,
          ...analyzeCandles(candles, { capital, riskPercent, timeframe }),
        };
      } catch (error) {
        results[index] = { symbol, error: error.message || "Unable to analyze symbol." };
      }
    }
  };

  await Promise.all(Array.from(
    { length: Math.min(concurrency, tickers.length) },
    () => worker(),
  ));
  return results;
}

export { DEFAULT_CONCURRENCY, MAX_SYMBOLS, normalizeSymbols, scanSymbols };
