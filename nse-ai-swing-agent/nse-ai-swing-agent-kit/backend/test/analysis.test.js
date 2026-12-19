import test from "node:test";
import assert from "node:assert/strict";
import { analyzeCandles } from "../src/analysis.js";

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
