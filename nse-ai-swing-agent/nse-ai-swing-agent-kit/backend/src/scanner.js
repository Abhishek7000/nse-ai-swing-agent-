import { BREAKOUT_LOOKBACK, analyzeCandles, findBreakout, validateRiskInputs } from "./analysis.js";
import { getCandles } from "./marketData.js";
import { isCandleComplete } from "./optionsMarketAnalysis.js";
import { validateCandles } from "./indicators.js";

const MAX_SYMBOLS = 100;
const MAX_BREAKOUTS = 30;
const DEFAULT_CONCURRENCY = 5;
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&_-]{0,29}$/;
const SUPPORTED_TIMEFRAMES = new Set(["1m", "5m", "15m", "1h", "1d", "1day", "daily", "1w"]);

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
  transactionCostPercent = 0.05,
  slippagePercent = 0.05,
  fetchCandles = getCandles,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  const tickers = normalizeSymbols(symbols);
  if (typeof timeframe !== "string" || !SUPPORTED_TIMEFRAMES.has(timeframe)) {
    throw new TypeError("Timeframe must be one of 1m, 5m, 15m, 1h, 1day, or 1w.");
  }
  validateRiskInputs(capital, riskPercent);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError("Scanner concurrency must be a positive integer.");
  }
  for (const [name, value] of [
    ["Transaction cost percent", transactionCostPercent],
    ["Slippage percent", slippagePercent],
  ]) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 5) {
      throw new TypeError(`${name} must be between 0 and 5.`);
    }
  }

  const results = Array(tickers.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tickers.length) {
      const index = nextIndex;
      nextIndex += 1;
      const symbol = tickers[index];
      try {
        const received = await fetchCandles(symbol, timeframe);
        validateCandles(received);
        const candles = received.filter((candle) => isCandleComplete(candle, timeframe));
        if (!candles.length) throw new Error("No completed candles are available.");
        const analysis = analyzeCandles(candles, {
          capital,
          riskPercent,
          timeframe,
          transactionCostPercent,
          slippagePercent,
        });
        results[index] = {
          symbol,
          ...analysis,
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

function rankResults(results, limit = 5) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError("Ranking limit must be a positive integer.");
  return results
    .filter((result) => !result.error && Number.isFinite(result.score))
    .sort((left, right) => right.score - left.score || left.symbol.localeCompare(right.symbol))
    .slice(0, limit)
    .map((result, index) => ({ ...result, rank: index + 1 }));
}

function rankBreakouts(results) {
  return results
    .filter((result) => !result.error && result.breakout)
    .sort((left, right) => (
      Number(right.breakout.volumeConfirmed === true) - Number(left.breakout.volumeConfirmed === true)
      || (right.breakout.distanceAtr ?? -1) - (left.breakout.distanceAtr ?? -1)
      || right.breakout.distancePercent - left.breakout.distancePercent
      || left.symbol.localeCompare(right.symbol)
    ))
    .slice(0, MAX_BREAKOUTS)
    .map((result, index) => ({ ...result, rank: index + 1 }));
}

export {
  BREAKOUT_LOOKBACK,
  DEFAULT_CONCURRENCY,
  MAX_BREAKOUTS,
  MAX_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  normalizeSymbols,
  findBreakout,
  rankBreakouts,
  rankResults,
  scanSymbols,
};
