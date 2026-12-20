import { analyzeCandles, validateRiskInputs } from "./analysis.js";
import { getCandles } from "./marketData.js";

const MAX_SYMBOLS = 100;
const MAX_BREAKOUTS = 30;
const BREAKOUT_LOOKBACK = 20;
const DEFAULT_CONCURRENCY = 5;
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.&_-]{0,29}$/;
const SUPPORTED_TIMEFRAMES = new Set(["1m", "5m", "15m", "1h", "1d", "1day", "daily"]);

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

function findBreakout(candles, atr) {
  if (candles.length <= BREAKOUT_LOOKBACK) return null;
  const previous = candles.slice(-BREAKOUT_LOOKBACK - 1, -1);
  const latest = candles.at(-1);
  const resistance = Math.max(...previous.map((candle) => candle.high));
  const support = Math.min(...previous.map((candle) => candle.low));
  const direction = latest.close > resistance ? "bullish" : latest.close < support ? "bearish" : null;
  if (!direction) return null;

  const level = direction === "bullish" ? resistance : support;
  const averageVolume = previous.reduce((sum, candle) => sum + candle.volume, 0) / previous.length;
  const volumeRatio = averageVolume > 0 ? latest.volume / averageVolume : null;
  const distancePercent = Math.abs(latest.close - level) / level * 100;
  const distanceAtr = Number.isFinite(atr) && atr > 0 ? Math.abs(latest.close - level) / atr : null;
  return {
    direction,
    level,
    candleTime: latest.time,
    volume: latest.volume,
    averageVolume,
    volumeRatio,
    volumeConfirmed: volumeRatio === null ? null : volumeRatio > 1,
    distancePercent,
    distanceAtr,
  };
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
    throw new TypeError("Timeframe must be one of 1m, 5m, 15m, 1h, or 1day.");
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
        const candles = await fetchCandles(symbol, timeframe);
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
          breakout: findBreakout(candles, analysis.indicators.atr14),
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
