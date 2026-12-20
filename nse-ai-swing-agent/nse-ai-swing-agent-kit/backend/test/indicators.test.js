import test from "node:test";
import assert from "node:assert/strict";
import {
  adx,
  atr,
  bollinger,
  calculateIndicators,
  ema,
  macd,
  pivots,
  rsi,
  sma,
  stochastic,
  supertrend,
  validateCandles,
  vwap,
} from "../src/indicators.js";

const start = Date.UTC(2025, 0, 1, 4);
function candlesFromCloses(closes, { dayStep = 1, volume = 100 } = {}) {
  return closes.map((close, index) => ({
    time: new Date(start + index * dayStep * 86400000).toISOString(),
    open: close - 0.25,
    high: close + 1,
    low: close - 1,
    close,
    volume,
  }));
}

test("SMA has a period warm-up and returns exact rolling means", () => {
  assert.deepEqual(sma([1, 2, 3, 4], 3), [null, null, 2, 3]);
});

test("EMA seeds from the first period SMA and applies its multiplier", () => {
  assert.deepEqual(ema([1, 2, 3, 4], 3), [null, null, 2, 3]);
});

test("RSI uses Wilder smoothing and handles rising, falling, and flat prices", () => {
  assert.equal(rsi([1, 2, 3, 4, 5], 2).at(-1), 100);
  assert.equal(rsi([5, 4, 3, 2, 1], 2).at(-1), 0);
  assert.equal(rsi([5, 5, 5, 5], 2).at(-1), 50);
  assert.equal(rsi([1, 2], 2).at(-1), null);
});

test("MACD signal warm-up starts after 26-price EMA and 9 MACD values", () => {
  const result = macd(Array.from({ length: 34 }, (_, index) => index + 1));
  assert.equal(result.line[24], null);
  assert.notEqual(result.line[25], null);
  assert.equal(result.signal[32], null);
  assert.notEqual(result.signal[33], null);
  assert.equal(result.histogram[33], 0);
});

test("ATR uses true range and Wilder's average after its warm-up", () => {
  const candles = [
    { high: 12, low: 10, close: 11 },
    { high: 15, low: 13, close: 14 },
    { high: 16, low: 14, close: 15 },
    { high: 17, low: 15, close: 16 },
  ];
  assert.deepEqual(atr(candles, 2), [null, 3, 2.5, 2.25]);
});

test("Bollinger Bands use population standard deviation and return all three bands", () => {
  const result = bollinger([1, 2, 3], 3, 2);
  assert.deepEqual(result.middle, [null, null, 2]);
  assert.equal(result.upper[2], 2 + 2 * Math.sqrt(2 / 3));
  assert.equal(result.lower[2], 2 - 2 * Math.sqrt(2 / 3));
});

test("VWAP resets each NSE session and handles zero-volume bars", () => {
  const input = [
    { time: "2025-01-01T04:00:00Z", high: 12, low: 8, close: 10, volume: 2 },
    { time: "2025-01-01T04:05:00Z", high: 15, low: 9, close: 12, volume: 1 },
    { time: "2025-01-02T04:00:00Z", high: 24, low: 18, close: 21, volume: 0 },
    { time: "2025-01-02T04:05:00Z", high: 24, low: 18, close: 21, volume: 2 },
  ];
  assert.deepEqual(vwap(input), [10, 32 / 3, null, 21]);
});

test("Stochastic %K and %D preserve warm-up nulls instead of averaging missing values", () => {
  const candles = candlesFromCloses(Array.from({ length: 17 }, (_, index) => index + 10));
  const result = stochastic(candles);
  assert.equal(result.k[12], null);
  assert.equal(result.k[13], 100 * 14 / 15);
  assert.equal(result.d[14], null);
  assert.equal(result.d[15], 100 * 14 / 15);
});

test("ADX calculates directional indicators and delays ADX until its full warm-up", () => {
  const candles = candlesFromCloses(Array.from({ length: 30 }, (_, index) => 100 + index));
  const result = adx(candles, 14);
  assert.equal(result.plusDI[13], null);
  assert.ok(result.plusDI[14] > result.minusDI[14]);
  assert.equal(result.adx[26], null);
  assert.equal(result.adx[27], 100);
});

test("Supertrend respects the ATR warm-up and follows a sustained rising series", () => {
  const candles = candlesFromCloses(Array.from({ length: 30 }, (_, index) => 100 + index));
  const result = supertrend(candles, 10, 3);
  assert.equal(result.value[8], null);
  assert.equal(result.direction[9], 1);
  assert.ok(result.value.at(-1) < candles.at(-1).close);
});

test("pivot levels use the aggregated previous NSE session, not the current session", () => {
  const input = [
    { time: "2025-01-01T04:00:00Z", high: 12, low: 8, close: 10, volume: 1 },
    { time: "2025-01-01T04:05:00Z", high: 15, low: 7, close: 11, volume: 1 },
    { time: "2025-01-02T04:00:00Z", high: 22, low: 18, close: 20, volume: 1 },
  ];
  assert.deepEqual(pivots(input), {
    pivot: 11,
    r1: 15,
    s1: 7,
    r2: 19,
    s2: 3,
  });
  assert.equal(pivots(input.slice(0, 2)), null);
});

test("indicator bundle includes every requested family with correct warm-up values", () => {
  const candles = candlesFromCloses(Array.from({ length: 220 }, (_, index) => 100 + index));
  const result = calculateIndicators(candles);
  assert.equal(result.price, 319);
  for (const period of [9, 21, 50, 200]) {
    assert.equal(result.ema[period], ema(candles.map(({ close }) => close), period).at(-1));
  }
  for (const period of [20, 50, 100, 200]) {
    assert.equal(result.sma[period], sma(candles.map(({ close }) => close), period).at(-1));
  }
  assert.notEqual(result.vwap, null);
  assert.notEqual(result.bollinger.upper, null);
  assert.notEqual(result.bollinger.lower, null);
  assert.notEqual(result.macd.histogram, null);
  assert.notEqual(result.rsi14, null);
  assert.notEqual(result.atr14, null);
  assert.notEqual(result.adx14, null);
  assert.notEqual(result.supertrend.direction, null);
  assert.notEqual(result.stochastic.d, null);
  assert.notEqual(result.volumeSma20, null);
  assert.notEqual(result.pivots, null);
});

test("candle validation rejects missing, non-finite, malformed, and out-of-order data", () => {
  const valid = candlesFromCloses([10, 11]);
  assert.doesNotThrow(() => validateCandles(valid));
  assert.throws(() => validateCandles([]), /At least one/);
  assert.throws(() => validateCandles([{ ...valid[0], close: "10" }]), /finite numbers/);
  assert.throws(() => validateCandles([{ ...valid[0], volume: -1 }]), /non-negative/);
  assert.throws(() => validateCandles([valid[1], valid[0]]), /strictly chronological/);
  assert.throws(() => validateCandles([{ ...valid[0], time: undefined }]), /valid time/);
});

test("indicator functions reject invalid periods and non-finite input", () => {
  assert.throws(() => sma([1, 2], 0), /positive integer/);
  assert.throws(() => ema([1, Number.NaN], 2), /finite-number array/);
  assert.throws(() => macd([1, 2, 3], 12, 12, 9), /less than slow period/);
});
