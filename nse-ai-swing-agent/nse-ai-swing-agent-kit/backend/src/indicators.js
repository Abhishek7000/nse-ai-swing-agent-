const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function assertPeriod(period) {
  if (!Number.isInteger(period) || period < 1) {
    throw new TypeError("Indicator period must be a positive integer.");
  }
}

function assertSeries(values) {
  if (!Array.isArray(values) || values.some((value) => !isFiniteNumber(value))) {
    throw new TypeError("Indicator values must be a finite-number array.");
  }
}

function rollingMean(values, period) {
  const out = Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i += 1) {
    const window = values.slice(i - period + 1, i + 1);
    if (window.every(isFiniteNumber)) out[i] = mean(window);
  }
  return out;
}

function wilderAverage(values, period, startIndex = 0) {
  const out = Array(values.length).fill(null);
  let seed = [];
  let previous = null;

  for (let i = startIndex; i < values.length; i += 1) {
    const value = values[i];
    if (!isFiniteNumber(value)) {
      seed = [];
      previous = null;
      continue;
    }
    if (previous === null) {
      seed.push(value);
      if (seed.length === period) {
        previous = mean(seed);
        out[i] = previous;
      }
      continue;
    }
    previous = (previous * (period - 1) + value) / period;
    out[i] = previous;
  }
  return out;
}

function timestampOf(value) {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (isFiniteNumber(value)) {
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function sessionKey(time) {
  const timestamp = timestampOf(time);
  if (timestamp === null) throw new TypeError("Candle time must be a valid timestamp.");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const part = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${part.year}-${part.month}-${part.day}`;
}

function validatePeriodAndSeries(values, period) {
  assertPeriod(period);
  assertSeries(values);
}

function sma(values, period) {
  validatePeriodAndSeries(values, period);
  return rollingMean(values, period);
}

function ema(values, period) {
  validatePeriodAndSeries(values, period);
  const out = Array(values.length).fill(null);
  if (values.length < period) return out;

  const multiplier = 2 / (period + 1);
  let previous = mean(values.slice(0, period));
  out[period - 1] = previous;
  for (let i = period; i < values.length; i += 1) {
    previous = values[i] * multiplier + previous * (1 - multiplier);
    out[i] = previous;
  }
  return out;
}

function rsi(values, period = 14) {
  validatePeriodAndSeries(values, period);
  const out = Array(values.length).fill(null);
  if (values.length <= period) return out;

  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;
  const value = () => {
    if (averageGain === 0 && averageLoss === 0) return 50;
    if (averageLoss === 0) return 100;
    return 100 - 100 / (1 + averageGain / averageLoss);
  };
  out[period] = value();

  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = value();
  }
  return out;
}

function macd(values, fast = 12, slow = 26, signalPeriod = 9) {
  validatePeriodAndSeries(values, fast);
  assertPeriod(slow);
  assertPeriod(signalPeriod);
  if (fast >= slow) throw new TypeError("MACD fast period must be less than slow period.");

  const fastEma = ema(values, fast);
  const slowEma = ema(values, slow);
  const line = values.map((_, i) => (
    fastEma[i] === null || slowEma[i] === null ? null : fastEma[i] - slowEma[i]
  ));
  const firstLineIndex = line.findIndex((value) => value !== null);
  const signal = Array(values.length).fill(null);
  if (firstLineIndex !== -1) {
    const signalValues = ema(line.slice(firstLineIndex), signalPeriod);
    for (let i = firstLineIndex; i < line.length; i += 1) {
      signal[i] = signalValues[i - firstLineIndex];
    }
  }
  const histogram = line.map((value, i) => (
    value === null || signal[i] === null ? null : value - signal[i]
  ));
  return { line, signal, histogram };
}

function trueRanges(candles) {
  return candles.map((candle, index) => {
    if (index === 0) return candle.high - candle.low;
    const previousClose = candles[index - 1].close;
    return Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    );
  });
}

function atr(candles, period = 14) {
  assertPeriod(period);
  return wilderAverage(trueRanges(candles), period);
}

function bollinger(values, period = 20, multiplier = 2) {
  assertPeriod(period);
  if (!isFiniteNumber(multiplier) || multiplier < 0) {
    throw new TypeError("Bollinger multiplier must be a finite non-negative number.");
  }
  assertSeries(values);
  const middle = rollingMean(values, period);
  const upper = Array(values.length).fill(null);
  const lower = Array(values.length).fill(null);

  for (let i = period - 1; i < values.length; i += 1) {
    const center = middle[i];
    const window = values.slice(i - period + 1, i + 1);
    const deviation = Math.sqrt(mean(window.map((value) => (value - center) ** 2)));
    upper[i] = center + multiplier * deviation;
    lower[i] = center - multiplier * deviation;
  }
  return { middle, upper, lower };
}

function vwap(candles) {
  const totals = new Map();
  return candles.map((candle) => {
    const key = sessionKey(candle.time);
    const total = totals.get(key) || { priceVolume: 0, volume: 0 };
    const typicalPrice = (candle.high + candle.low + candle.close) / 3;
    total.priceVolume += typicalPrice * candle.volume;
    total.volume += candle.volume;
    totals.set(key, total);
    return total.volume > 0 ? total.priceVolume / total.volume : null;
  });
}

function stochastic(candles, kPeriod = 14, dPeriod = 3) {
  assertPeriod(kPeriod);
  assertPeriod(dPeriod);
  const k = candles.map((candle, index) => {
    if (index < kPeriod - 1) return null;
    const window = candles.slice(index - kPeriod + 1, index + 1);
    const lowestLow = Math.min(...window.map((item) => item.low));
    const highestHigh = Math.max(...window.map((item) => item.high));
    return highestHigh === lowestLow
      ? 50
      : 100 * (candle.close - lowestLow) / (highestHigh - lowestLow);
  });
  const d = Array(candles.length).fill(null);
  for (let i = kPeriod + dPeriod - 2; i < candles.length; i += 1) {
    const window = k.slice(i - dPeriod + 1, i + 1);
    if (window.every(isFiniteNumber)) d[i] = mean(window);
  }
  return { k, d };
}

function adx(candles, period = 14) {
  assertPeriod(period);
  const length = candles.length;
  const trueRange = trueRanges(candles);
  const positiveMovement = Array(length).fill(null);
  const negativeMovement = Array(length).fill(null);

  if (length > 0) {
    positiveMovement[0] = 0;
    negativeMovement[0] = 0;
  }
  for (let i = 1; i < length; i += 1) {
    const upward = candles[i].high - candles[i - 1].high;
    const downward = candles[i - 1].low - candles[i].low;
    positiveMovement[i] = upward > downward && upward > 0 ? upward : 0;
    negativeMovement[i] = downward > upward && downward > 0 ? downward : 0;
  }

  const smoothedRange = wilderAverage(trueRange, period, 1);
  const smoothedPositive = wilderAverage(positiveMovement, period, 1);
  const smoothedNegative = wilderAverage(negativeMovement, period, 1);
  const plusDI = Array(length).fill(null);
  const minusDI = Array(length).fill(null);
  const dx = Array(length).fill(null);

  for (let i = 0; i < length; i += 1) {
    const range = smoothedRange[i];
    if (range === null || range === 0) continue;
    plusDI[i] = 100 * smoothedPositive[i] / range;
    minusDI[i] = 100 * smoothedNegative[i] / range;
    const sum = plusDI[i] + minusDI[i];
    dx[i] = sum === 0 ? 0 : 100 * Math.abs(plusDI[i] - minusDI[i]) / sum;
  }

  const adxValues = wilderAverage(dx, period);
  return { adx: adxValues, plusDI, minusDI };
}

function supertrend(candles, period = 10, multiplier = 3) {
  assertPeriod(period);
  if (!isFiniteNumber(multiplier) || multiplier < 0) {
    throw new TypeError("Supertrend multiplier must be a finite non-negative number.");
  }
  const averageTrueRange = atr(candles, period);
  const upper = Array(candles.length).fill(null);
  const lower = Array(candles.length).fill(null);
  const value = Array(candles.length).fill(null);
  const direction = Array(candles.length).fill(null);

  for (let i = 0; i < candles.length; i += 1) {
    if (averageTrueRange[i] === null) continue;
    const midpoint = (candles[i].high + candles[i].low) / 2;
    const basicUpper = midpoint + multiplier * averageTrueRange[i];
    const basicLower = midpoint - multiplier * averageTrueRange[i];
    const previousUpper = upper[i - 1];
    const previousLower = lower[i - 1];
    const previousClose = candles[i - 1]?.close;

    upper[i] = previousUpper === null || previousUpper === undefined
      || previousClose > previousUpper
      ? basicUpper
      : Math.min(basicUpper, previousUpper);
    lower[i] = previousLower === null || previousLower === undefined
      || previousClose < previousLower
      ? basicLower
      : Math.max(basicLower, previousLower);

    if (direction[i - 1] === null || direction[i - 1] === undefined) {
      direction[i] = candles[i].close >= midpoint ? 1 : -1;
    } else if (direction[i - 1] === 1) {
      direction[i] = candles[i].close < previousLower ? -1 : 1;
    } else {
      direction[i] = candles[i].close > previousUpper ? 1 : -1;
    }
    value[i] = direction[i] === 1 ? lower[i] : upper[i];
  }
  return { value, direction };
}

function pivots(candles) {
  const sessions = new Map();
  for (const candle of candles) {
    const key = sessionKey(candle.time);
    const session = sessions.get(key) || {
      high: candle.high,
      low: candle.low,
      close: candle.close,
    };
    session.high = Math.max(session.high, candle.high);
    session.low = Math.min(session.low, candle.low);
    session.close = candle.close;
    sessions.set(key, session);
  }

  const previousSession = [...sessions.values()].at(-2);
  if (!previousSession) return null;
  const pivot = (previousSession.high + previousSession.low + previousSession.close) / 3;
  return {
    pivot,
    r1: 2 * pivot - previousSession.low,
    s1: 2 * pivot - previousSession.high,
    r2: pivot + (previousSession.high - previousSession.low),
    s2: pivot - (previousSession.high - previousSession.low),
  };
}

function last(values) {
  return values.length ? values[values.length - 1] : null;
}

function calculateIndicators(candles) {
  validateCandles(candles);
  const close = candles.map((candle) => candle.close);
  const volume = candles.map((candle) => candle.volume);
  const macdValues = macd(close);
  const bands = bollinger(close);
  const stochasticValues = stochastic(candles);
  const directional = adx(candles);
  const trend = supertrend(candles);
  const sessionVwap = vwap(candles);
  const averageTrueRange = atr(candles);

  return {
    price: last(close),
    vwap: last(sessionVwap),
    rsi14: last(rsi(close)),
    macd: {
      line: last(macdValues.line),
      signal: last(macdValues.signal),
      histogram: last(macdValues.histogram),
    },
    sma: {
      20: last(sma(close, 20)),
      50: last(sma(close, 50)),
      100: last(sma(close, 100)),
      200: last(sma(close, 200)),
    },
    ema: {
      9: last(ema(close, 9)),
      21: last(ema(close, 21)),
      50: last(ema(close, 50)),
      200: last(ema(close, 200)),
    },
    atr14: last(averageTrueRange),
    bollinger: {
      lower: last(bands.lower),
      middle: last(bands.middle),
      upper: last(bands.upper),
    },
    adx14: last(directional.adx),
    plusDI: last(directional.plusDI),
    minusDI: last(directional.minusDI),
    supertrend: {
      value: last(trend.value),
      direction: last(trend.direction),
    },
    stochastic: {
      k: last(stochasticValues.k),
      d: last(stochasticValues.d),
    },
    volume: last(volume),
    volumeSma20: last(sma(volume, 20)),
    pivots: pivots(candles),
  };
}

function validateCandles(candles) {
  if (!Array.isArray(candles) || candles.length === 0) {
    throw new TypeError("At least one chronological OHLCV candle is required.");
  }

  let previousTimestamp = null;
  for (const candle of candles) {
    if (!candle || typeof candle !== "object") {
      throw new TypeError("Each candle must be an OHLCV object.");
    }
    const timestamp = timestampOf(candle.time);
    if (timestamp === null) throw new TypeError("Each candle requires a valid time.");
    if (previousTimestamp !== null && timestamp <= previousTimestamp) {
      throw new TypeError("Candles must be strictly chronological with unique timestamps.");
    }
    previousTimestamp = timestamp;

    if (!["open", "high", "low", "close", "volume"].every((key) => (
      isFiniteNumber(candle[key])
    ))) {
      throw new TypeError("Candle OHLCV fields must be finite numbers.");
    }
    if (
      candle.low <= 0
      || candle.open <= 0
      || candle.high <= 0
      || candle.close <= 0
      || candle.volume < 0
      || candle.high < Math.max(candle.open, candle.close, candle.low)
      || candle.low > Math.min(candle.open, candle.close)
    ) {
      throw new TypeError("Candle prices must be positive, OHLC must be consistent, and volume non-negative.");
    }
  }
}

export {
  sma,
  ema,
  rsi,
  macd,
  atr,
  bollinger,
  vwap,
  stochastic,
  adx,
  supertrend,
  pivots,
  calculateIndicators,
  validateCandles,
};
