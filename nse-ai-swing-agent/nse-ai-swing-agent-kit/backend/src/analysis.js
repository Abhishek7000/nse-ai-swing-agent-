import { calculateIndicators, validateCandles } from "./indicators.js";

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const unavailable = (value) => value === null || value === undefined;
const BREAKOUT_LOOKBACK = 20;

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
  return {
    direction,
    level,
    candleTime: latest.time,
    volume: latest.volume,
    averageVolume,
    volumeRatio,
    volumeConfirmed: volumeRatio === null ? null : volumeRatio > 1,
    distancePercent: Math.abs(latest.close - level) / level * 100,
    distanceAtr: Number.isFinite(atr) && atr > 0 ? Math.abs(latest.close - level) / atr : null,
  };
}

function breakoutSignal(breakout, price, atr) {
  if (!breakout) {
    return { action: "WAIT", note: "No 20-candle breakout; wait for a setup." };
  }
  if (breakout.direction === "bearish") {
    return {
      action: "SELL",
      note: "Bearish breakdown: consider exiting an existing long; this is not a short-sale plan.",
      exitConditions: [{ type: "breakdown", price: breakout.level, condition: "close below" }],
    };
  }
  if (!Number.isFinite(atr) || atr <= 0 || price <= 1.5 * atr) {
    return { action: "WAIT", note: "Bullish breakout detected, but valid ATR-based levels are unavailable." };
  }
  const stopLoss = price - 1.5 * atr;
  const target1 = price + 2 * atr;
  const target2 = price + 3 * atr;
  return {
    action: "BUY",
    entry: price,
    stopLoss,
    target1,
    target2,
    exitConditions: [
      { type: "stop-loss", price: stopLoss, condition: "at or below" },
      { type: "target1", price: target1, condition: "at or above" },
      { type: "target2", price: target2, condition: "at or above" },
      { type: "failed-breakout", price: breakout.level, condition: "close below" },
    ],
    note: "Illustrative candle-close entry; exits are manual and fills are not guaranteed.",
  };
}

function validateRiskInputs(capital, riskPercent) {
  if (!isFiniteNumber(capital) || capital <= 0) {
    throw new TypeError("Capital must be a positive finite number.");
  }
  if (!isFiniteNumber(riskPercent) || riskPercent <= 0 || riskPercent > 100) {
    throw new TypeError("Risk percent must be greater than 0 and no more than 100.");
  }
}

function analyzeCandles(candles, {
  capital = 50000,
  riskPercent = 0.5,
  timeframe = "1day",
  transactionCostPercent = 0.05,
  slippagePercent = 0.05,
} = {}) {
  validateCandles(candles);
  validateRiskInputs(capital, riskPercent);
  for (const [name, value] of [
    ["Transaction cost percent", transactionCostPercent],
    ["Slippage percent", slippagePercent],
  ]) {
    if (!isFiniteNumber(value) || value < 0 || value > 5) {
      throw new TypeError(`${name} must be between 0 and 5.`);
    }
  }
  if (typeof timeframe !== "string" || !/^[a-zA-Z0-9_-]{1,20}$/.test(timeframe)) {
    throw new TypeError("Timeframe must be a non-empty identifier of at most 20 characters.");
  }
  const isWeekly = timeframe.toLowerCase() === "1w";
  const indicators = calculateIndicators(candles);
  if (isWeekly) {
    indicators.vwap = null;
    indicators.pivots = null;
  }
  const price = indicators.price;
  const readings = [];
  let positiveWeight = 0;
  let negativeWeight = 0;
  let totalWeight = 0;

  const addReading = (name, value, weight, bias, explanation) => {
    readings.push({ name, value, bias, explanation });
    totalWeight += weight;
    if (bias !== "unavailable") {
      if (bias === "bullish") positiveWeight += weight;
      if (bias === "bearish") negativeWeight += weight;
    }
  };
  const compare = (name, value, reference, weight, above, below, unavailableReason) => {
    if (unavailable(value) || unavailable(reference)) {
      addReading(name, value, weight, "unavailable", unavailableReason);
    } else if (value > reference) {
      addReading(name, value, weight, "bullish", above);
    } else if (value < reference) {
      addReading(name, value, weight, "bearish", below);
    } else {
      addReading(name, value, weight, "neutral", `${name} is at its reference level.`);
    }
  };

  compare(
    "EMA 9 / 21",
    indicators.ema[9],
    indicators.ema[21],
    8,
    "EMA 9 is above EMA 21.",
    "EMA 9 is below EMA 21.",
    "EMA 9/21 requires at least 21 candles.",
  );
  for (const [period, weight] of [[20, 5], [50, 5], [100, 4], [200, 6]]) {
    compare(
      `Price / SMA ${period}`,
      price,
      indicators.sma[period],
      weight,
      `Price is above SMA ${period}.`,
      `Price is below SMA ${period}.`,
      `SMA ${period} is unavailable until ${period} candles are supplied.`,
    );
  }

  const isIntraday = !/^(1d|1day|day|daily|1w)$/i.test(timeframe);
  if (isIntraday) {
    compare(
      "Price / session VWAP",
      price,
      indicators.vwap,
      6,
      "Price is above the current-session VWAP.",
      "Price is below the current-session VWAP.",
      "Session VWAP is unavailable without positive volume in the current session.",
    );
  } else {
    addReading(
      "Session VWAP",
      indicators.vwap,
      6,
      "unavailable",
      "VWAP is an intraday measure and is not used as a daily or weekly trend vote.",
    );
  }

  const rsiValue = indicators.rsi14;
  if (unavailable(rsiValue)) {
    addReading("RSI 14", rsiValue, 6, "unavailable", "RSI 14 requires 15 closing prices.");
  } else if (rsiValue >= 50 && rsiValue <= 70) {
    addReading("RSI 14", rsiValue, 6, "bullish", "RSI is in the 50-70 bullish momentum zone.");
  } else if (rsiValue < 45 || rsiValue > 75) {
    addReading("RSI 14", rsiValue, 6, "bearish", "RSI indicates weak or overextended momentum.");
  } else {
    addReading("RSI 14", rsiValue, 6, "neutral", "RSI momentum is neither a clear bullish nor bearish vote.");
  }

  const macdHistogram = indicators.macd.histogram;
  if (unavailable(macdHistogram)) {
    addReading("MACD 12/26/9", indicators.macd, 8, "unavailable", "MACD signal requires 34 closing prices.");
  } else if (macdHistogram > 0) {
    addReading("MACD 12/26/9", indicators.macd, 8, "bullish", "MACD histogram is positive.");
  } else if (macdHistogram < 0) {
    addReading("MACD 12/26/9", indicators.macd, 8, "bearish", "MACD histogram is negative.");
  } else {
    addReading("MACD 12/26/9", indicators.macd, 8, "neutral", "MACD line and signal are equal.");
  }

  if (unavailable(indicators.adx14) || unavailable(indicators.plusDI) || unavailable(indicators.minusDI)) {
    addReading("ADX / DI", null, 7, "unavailable", "ADX and directional indicators need at least 27 candles.");
  } else if (indicators.adx14 < 20) {
    addReading("ADX / DI", indicators, 7, "neutral", "ADX is below 20; directional trend strength is weak.");
  } else if (indicators.plusDI > indicators.minusDI) {
    addReading("ADX / DI", indicators, 7, "bullish", "ADX confirms a trend with +DI above -DI.");
  } else if (indicators.minusDI > indicators.plusDI) {
    addReading("ADX / DI", indicators, 7, "bearish", "ADX confirms a trend with -DI above +DI.");
  } else {
    addReading("ADX / DI", indicators, 7, "neutral", "ADX is equal across positive and negative direction.");
  }

  if (unavailable(indicators.supertrend.direction)) {
    addReading("Supertrend", null, 7, "unavailable", "Supertrend requires at least 10 candles.");
  } else {
    const bullish = indicators.supertrend.direction === 1;
    addReading(
      "Supertrend",
      indicators.supertrend,
      7,
      bullish ? "bullish" : "bearish",
      `Supertrend is ${bullish ? "bullish" : "bearish"}.`,
    );
  }

  if (unavailable(indicators.bollinger.middle)) {
    addReading("Bollinger Bands", indicators.bollinger, 3, "unavailable", "Bollinger Bands require 20 closing prices.");
  } else {
    compare(
      "Price / Bollinger middle",
      price,
      indicators.bollinger.middle,
      3,
      "Price is above the Bollinger middle band.",
      "Price is below the Bollinger middle band.",
      "Bollinger middle band is unavailable.",
    );
  }

  if (unavailable(indicators.stochastic.k) || unavailable(indicators.stochastic.d)) {
    addReading("Stochastic 14/3", indicators.stochastic, 3, "unavailable", "Stochastic 14/3 needs 16 candles.");
  } else if (indicators.stochastic.k > indicators.stochastic.d && indicators.stochastic.k < 80) {
    addReading("Stochastic 14/3", indicators.stochastic, 3, "bullish", "%K is above %D without being overbought.");
  } else if (indicators.stochastic.k < indicators.stochastic.d && indicators.stochastic.k > 20) {
    addReading("Stochastic 14/3", indicators.stochastic, 3, "bearish", "%K is below %D without being oversold.");
  } else {
    addReading("Stochastic 14/3", indicators.stochastic, 3, "neutral", "Stochastic is neutral or in an extreme zone.");
  }

  if (unavailable(indicators.volumeSma20)) {
    addReading("Volume SMA 20", indicators.volume, 2, "unavailable", "Volume SMA 20 requires 20 candles.");
  } else if (indicators.volume > indicators.volumeSma20) {
    addReading(
      "Volume SMA 20",
      { volume: indicators.volume, average: indicators.volumeSma20 },
      2,
      "neutral",
      "Volume is above its 20-candle average; this confirms activity, not direction.",
    );
  } else {
    addReading(
      "Volume SMA 20",
      { volume: indicators.volume, average: indicators.volumeSma20 },
      2,
      "neutral",
      "Volume is at or below its 20-candle average.",
    );
  }

  if (unavailable(indicators.pivots)) {
    addReading("Previous-session pivots", null, 3, "unavailable", isWeekly
      ? "Previous-session pivots are unavailable from weekly candles."
      : "Pivot levels require a completed previous session.");
  } else {
    compare(
      "Price / pivot",
      price,
      indicators.pivots.pivot,
      3,
      "Price is above the previous-session pivot.",
      "Price is below the previous-session pivot.",
      "Previous-session pivot is unavailable.",
    );
  }

  const score = totalWeight === 0
    ? 50
    : Math.round(50 + 50 * (positiveWeight - negativeWeight) / totalWeight);
  const trend = score >= 60 ? "bullish" : score <= 40 ? "bearish" : "neutral";
  const confidence = Math.round(Math.abs(score - 50) * 2);
  const entry = price;
  const atrValue = indicators.atr14;
  let stopLoss = null;
  let target1 = null;
  let target2 = null;
  let riskReward = null;
  let riskRewardTargets = null;
  let quantity = 0;
  let riskPerShare = null;
  let estimatedCostPerShare = null;
  let planNote = null;

  const validPriceRange = trend === "bullish"
    ? entry > 1.5 * atrValue
    : entry > 3 * atrValue;
  if (!unavailable(atrValue) && atrValue > 0 && trend !== "neutral" && validPriceRange) {
    const isBullish = trend === "bullish";
    stopLoss = isBullish ? entry - 1.5 * atrValue : entry + 1.5 * atrValue;
    target1 = isBullish ? entry + 2 * atrValue : entry - 2 * atrValue;
    target2 = isBullish ? entry + 3 * atrValue : entry - 3 * atrValue;
    const levelRiskPerShare = Math.abs(entry - stopLoss);
    estimatedCostPerShare = entry * (transactionCostPercent + slippagePercent) / 100;
    riskPerShare = levelRiskPerShare + estimatedCostPerShare;
    const netTarget1 = Math.max(0, Math.abs(target1 - entry) - estimatedCostPerShare);
    const netTarget2 = Math.max(0, Math.abs(target2 - entry) - estimatedCostPerShare);
    riskRewardTargets = { target1: netTarget1 / riskPerShare, target2: netTarget2 / riskPerShare };
    riskReward = riskRewardTargets.target2;
    const riskAmount = capital * riskPercent / 100;
    quantity = Math.max(0, Math.min(
      Math.floor(riskAmount / riskPerShare),
      Math.floor(capital / (entry * (1 + (transactionCostPercent + slippagePercent) / 100))),
    ));
  } else if (!unavailable(atrValue) && trend !== "neutral" && !validPriceRange) {
    planNote = "ATR-based levels would produce a non-positive price, so no trade levels or quantity are shown.";
  }

  const riskAmount = capital * riskPercent / 100;
  const breakout = findBreakout(candles, atrValue);
  return {
    trend,
    stance: trend === "bullish"
      ? "Bullish bias"
      : trend === "bearish"
        ? "Bearish / avoid long"
        : "Neutral / wait",
    confidence,
    score,
    price,
    entry,
    stopLoss,
    target1,
    target2,
    target: target2,
    riskReward,
    riskRewardTargets,
    planNote,
    position: {
      capital,
      riskPercent,
      riskAmount,
      quantity,
      maxExposure: quantity * entry,
      transactionCostPercent,
      slippagePercent,
      estimatedCosts: quantity * entry * (transactionCostPercent + slippagePercent) / 100,
      riskPerShare,
    },
    indicators,
    breakout,
    signal: candles.length <= BREAKOUT_LOOKBACK
      ? { action: "WAIT", note: "Breakout analysis requires at least 21 candles." }
      : breakoutSignal(breakout, price, atrValue),
    readings,
    reasons: readings.map((reading) => reading.explanation),
    disclaimer: "Research estimates based only on supplied candles; verify data and levels. Manual execution only, not investment advice.",
  };
}

export { BREAKOUT_LOOKBACK, analyzeCandles, breakoutSignal, findBreakout, validateRiskInputs };
