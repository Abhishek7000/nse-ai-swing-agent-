import test from "node:test";
import assert from "node:assert/strict";
import { analyzeCandles, breakoutSignal } from "../src/analysis.js";

function trendCandles(direction, length = 240) {
  const start = Date.UTC(2025, 0, 1, 4);
  return Array.from({ length }, (_, index) => {
    const close = direction === "up"
      ? 100 + index * 0.8
      : 300 - index * 0.8;
    return {
      time: new Date(start + index * 86400000).toISOString(),
      open: close - 0.2 * (direction === "up" ? 1 : -1),
      high: close + 1,
      low: close - 1,
      close,
      volume: 1000 + index,
    };
  });
}

test("analysis returns a bullish research plan with explanations and confidence", () => {
  const result = analyzeCandles(trendCandles("up"));
  assert.equal(result.trend, "bullish");
  assert.ok(result.confidence >= 0 && result.confidence <= 100);
  assert.ok(result.score >= 60);
  assert.equal(result.entry, result.price);
  assert.ok(result.stopLoss < result.entry);
  assert.ok(result.target1 > result.entry);
  assert.ok(result.target2 > result.target1);
  assert.equal(result.riskReward, result.riskRewardTargets.target2);
  assert.ok(result.riskRewardTargets.target2 > result.riskRewardTargets.target1);
  assert.ok(result.position.quantity > 0);
  assert.ok(result.readings.length >= 10);
  assert.ok(result.readings.every((reading) => reading.name && reading.explanation));
  assert.match(result.disclaimer, /Manual execution only/);
});

test("analysis provides directionally correct short levels for a bearish trend", () => {
  const result = analyzeCandles(trendCandles("down"));
  assert.equal(result.trend, "bearish");
  assert.ok(result.stopLoss > result.entry);
  assert.ok(result.target1 < result.entry);
  assert.ok(result.target2 < result.target1);
});

test("analysis keeps unavailable indicators neutral and does not invent trade levels", () => {
  const result = analyzeCandles(trendCandles("up", 5));
  assert.equal(result.trend, "neutral");
  assert.ok(result.confidence < 10);
  assert.equal(result.stopLoss, null);
  assert.equal(result.target1, null);
  assert.equal(result.target2, null);
  assert.equal(result.position.quantity, 0);
  assert.ok(result.readings.some((reading) => reading.bias === "unavailable"));
});

test("analysis rejects invalid risk budgets", () => {
  const candles = trendCandles("up", 20);
  assert.throws(() => analyzeCandles(candles, { capital: 0 }), /Capital must be/);
  assert.throws(() => analyzeCandles(candles, { riskPercent: 101 }), /Risk percent must be/);
});

test("position sizing includes configurable costs and the score is not a profit probability", () => {
  const candles = trendCandles("up");
  const noCosts = analyzeCandles(candles, { transactionCostPercent: 0, slippagePercent: 0 });
  const withCosts = analyzeCandles(candles, { transactionCostPercent: 0.2, slippagePercent: 0.1 });
  assert.ok(withCosts.position.quantity <= noCosts.position.quantity);
  assert.ok(withCosts.position.estimatedCosts > 0);
  assert.ok(withCosts.position.riskPerShare > Math.abs(withCosts.entry - withCosts.stopLoss));
  assert.ok(withCosts.score >= 0 && withCosts.score <= 100);
  assert.equal(withCosts.confidence, Math.abs(withCosts.score - 50) * 2);
});

test("analysis suppresses short targets that would be non-positive", () => {
  const candles = Array.from({ length: 240 }, (_, index) => {
    const close = 30 - index * 0.1;
    return {
      time: new Date(Date.UTC(2025, 0, 1, 4) + index * 86400000).toISOString(),
      open: close + 0.05,
      high: close + 2,
      low: close - 2,
      close,
      volume: 1000,
    };
  });
  const result = analyzeCandles(candles);
  assert.equal(result.trend, "bearish");
  assert.equal(result.stopLoss, null);
  assert.equal(result.target1, null);
  assert.equal(result.target2, null);
  assert.equal(result.position.quantity, 0);
  assert.match(result.planNote, /non-positive price/);
});

test("breakout research supplies BUY levels and manual exit conditions independently of trend", () => {
  const candles = trendCandles("up", 22);
  const last = candles.at(-1);
  last.close += 3;
  last.high = last.close + 1;
  const { breakout, signal, indicators } = analyzeCandles(candles);
  assert.equal(breakout.direction, "bullish");
  assert.equal(signal.action, "BUY");
  assert.equal(signal.entry, last.close);
  assert.equal(signal.stopLoss, last.close - 1.5 * indicators.atr14);
  assert.equal(signal.target1, last.close + 2 * indicators.atr14);
  assert.equal(signal.target2, last.close + 3 * indicators.atr14);
  assert.deepEqual(signal.exitConditions.map(({ type }) => type), [
    "stop-loss", "target1", "target2", "failed-breakout",
  ]);
  assert.equal(signal.exitConditions.at(-1).price, breakout.level);
});

test("bearish breakouts signal exit-long; insufficient or invalid setups wait", () => {
  const candles = trendCandles("down", 22);
  const last = candles.at(-1);
  last.close -= 3;
  last.low = last.close - 1;
  const { signal, breakout } = analyzeCandles(candles);
  assert.equal(signal.action, "SELL");
  assert.match(signal.note, /not a short-sale plan/);
  assert.equal(signal.exitConditions[0].price, breakout.level);
  assert.equal(analyzeCandles(candles.slice(0, 20)).signal.action, "WAIT");
  assert.match(analyzeCandles(candles.slice(0, 20)).signal.note, /21 candles/);
  assert.equal(breakoutSignal({ direction: "bullish" }, 10, null).action, "WAIT");
  assert.equal(breakoutSignal({ direction: "bullish" }, 1, 1).action, "WAIT");
  assert.equal(breakoutSignal(null, 10, 1).action, "WAIT");
});

test("weekly analysis does not treat weekly bars as session VWAP or pivots", () => {
  const result = analyzeCandles(trendCandles("up", 40), { timeframe: "1W" });
  assert.equal(result.indicators.vwap, null);
  assert.equal(result.indicators.pivots, null);
  assert.equal(result.readings.find(({ name }) => name === "Session VWAP").bias, "unavailable");
  assert.equal(result.readings.find(({ name }) => name === "Previous-session pivots").bias, "unavailable");
});
