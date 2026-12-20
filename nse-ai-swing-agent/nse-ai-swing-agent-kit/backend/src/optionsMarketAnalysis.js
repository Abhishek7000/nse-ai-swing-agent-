import { analyzeCandles } from "./analysis.js";

function timestampMilliseconds(value) {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isCandleComplete(candle, timeframe, now = Date.now()) {
  const timestamp = timestampMilliseconds(candle?.time);
  if (timestamp === null || timestamp > now) return false;
  const local = new Date(timestamp + 330 * 60_000);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const date = local.getUTCDate();
  const localMinutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const today = new Date(now + 330 * 60_000);
  const todayKey = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const candleKey = Date.UTC(year, month, date);
  if (/^(1d|1day|daily)$/i.test(timeframe)) {
    return candleKey < todayKey
      || (candleKey === todayKey && today.getUTCHours() * 60 + today.getUTCMinutes() >= 930);
  }
  if (timeframe === "1w") {
    const weekday = local.getUTCDay();
    const daysUntilFriday = (5 - weekday + 7) % 7;
    const friday = Date.UTC(year, month, date + daysUntilFriday, 15, 30) - 330 * 60_000;
    return now >= friday;
  }
  const intervalMinutes = timeframe === "1m" ? 1 : timeframe === "5m" ? 5 : timeframe === "15m" ? 15 : timeframe === "1h" ? 60 : null;
  if (intervalMinutes === null) return false;
  const sessionStart = 9 * 60 + 15;
  const sessionEnd = 15 * 60 + 30;
  if (localMinutes < sessionStart || localMinutes >= sessionEnd) return false;
  const candleEnd = Math.min(
    sessionEnd,
    sessionStart + (Math.floor((localMinutes - sessionStart) / intervalMinutes) + 1) * intervalMinutes,
  );
  const endTime = Date.UTC(year, month, date, Math.floor(candleEnd / 60), candleEnd % 60) - 330 * 60_000;
  return now >= endTime;
}

async function analyzeUnderlyingTimeframes(symbol, {
  fetchCandles,
  exchange = "NSE",
  now = Date.now(),
} = {}) {
  if (typeof fetchCandles !== "function") throw new TypeError("A market candle provider is required.");
  const timeframes = ["5m", "15m", "1h", "1day", "1w"];
  const analyses = await Promise.all(timeframes.map(async (timeframe) => {
    try {
      const candles = (await fetchCandles(symbol, timeframe, { exchange }))
        .filter((candle) => isCandleComplete(candle, timeframe, now));
      if (!candles.length) throw new Error("No completed candles are available for this timeframe.");
      const result = analyzeCandles(candles, { timeframe });
      const previous = candles.slice(-21, -1);
      const support = previous.length ? Math.min(...previous.map((candle) => candle.low)) : null;
      const resistance = previous.length ? Math.max(...previous.map((candle) => candle.high)) : null;
      return {
        timeframe,
        trend: result.trend,
        score: result.score,
        price: result.price,
        latestCandleTime: candles.at(-1).time,
        breakout: result.breakout,
        volumeConfirmed: result.indicators.volumeSma20 !== null
          ? result.indicators.volume > result.indicators.volumeSma20 : null,
        support,
        resistance,
        indicators: result.indicators,
      };
    } catch (error) {
      return { timeframe, unavailable: true, reason: error.message };
    }
  }));
  const successful = analyses.filter((result) => !result.unavailable);
  const bullish = successful.filter(({ trend }) => trend === "bullish").length;
  const bearish = successful.filter(({ trend }) => trend === "bearish").length;
  const structure = successful.length < 3 ? "insufficient data"
    : bullish >= 4 ? "bullish"
      : bearish >= 4 ? "bearish"
        : "sideways / mixed";
  const signalTimeframes = successful.filter(({ timeframe }) => timeframe !== "1w");
  const breakoutConfirmed = structure === "bullish"
    ? signalTimeframes.some(({ breakout, volumeConfirmed }) => breakout?.direction === "bullish" && volumeConfirmed === true)
    : structure === "bearish"
      ? signalTimeframes.some(({ breakout, volumeConfirmed }) => breakout?.direction === "bearish" && volumeConfirmed === true)
      : false;
  return {
    timeframes: analyses,
    structure,
    trendAlignment: successful.length ? `${Math.max(bullish, bearish)}/${successful.length} completed timeframes aligned` : "unavailable",
    breakoutConfirmed,
    support: successful.map(({ support }) => support).filter(Number.isFinite).sort((a, b) => a - b)[0] ?? null,
    resistance: successful.map(({ resistance }) => resistance).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null,
    underlyingDirection: structure,
    paperAnalysisSuitability: structure === "bullish" && breakoutConfirmed ? "CE buying research"
      : structure === "bearish" && breakoutConfirmed ? "PE buying research"
        : "non-directional or wait; confirm completed candles and current quotes",
    warning: "Only completed candles are included. Spot and fresh front-future quotes are shown separately when available.",
  };
}

export { analyzeUnderlyingTimeframes, isCandleComplete };
