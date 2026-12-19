import test from "node:test";
import assert from "node:assert/strict";
import { MAX_SYMBOLS, normalizeSymbols, rankResults, scanSymbols } from "../src/scanner.js";

const start = Date.UTC(2025, 0, 1, 4);
const candles = Array.from({ length: 40 }, (_, index) => {
  const close = 100 + index;
  return {
    time: new Date(start + index * 86400000).toISOString(),
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000,
  };
});

test("scanner accepts and analyzes at least 100 symbols with bounded concurrency", async () => {
  let active = 0;
  let peak = 0;
  const symbols = Array.from({ length: MAX_SYMBOLS }, (_, index) => `STOCK${index}`);
  const results = await scanSymbols({
    symbols,
    concurrency: 4,
    fetchCandles: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return candles;
    },
  });
  assert.equal(results.length, 100);
  assert.ok(peak <= 4);
  assert.ok(results.every((result) => result.symbol && result.trend));
});

test("scanner preserves symbol result order and reports per-symbol data errors", async () => {
  const results = await scanSymbols({
    symbols: ["AAA", "BBB"],
    fetchCandles: async (symbol) => {
      if (symbol === "BBB") throw new Error("provider unavailable");
      return candles;
    },
  });
  assert.equal(results[0].symbol, "AAA");
  assert.equal(results[1].symbol, "BBB");
  assert.equal(results[1].error, "provider unavailable");
});

test("scanner normalizes and deduplicates ticker symbols", () => {
  assert.deepEqual(normalizeSymbols([" reliance ", "RELIANCE", "M&M"]), ["RELIANCE", "M&M"]);
  assert.throws(() => normalizeSymbols([]), /Provide 1-100/);
  assert.throws(() => normalizeSymbols(["BAD TICKER"]), /valid NSE ticker/);
  assert.throws(
    () => normalizeSymbols(Array.from({ length: MAX_SYMBOLS + 1 }, (_, index) => `S${index}`)),
    /Provide 1-100/,
  );
});

test("scanner rejects invalid risk settings before requesting any market data", async () => {
  let requested = false;
  await assert.rejects(
    scanSymbols({
      symbols: ["AAA"],
      capital: 0,
      fetchCandles: async () => {
        requested = true;
        return candles;
      },
    }),
    /Capital must be/,
  );
  assert.equal(requested, false);
});

test("scanner ranks the five highest confluence scores and ignores failed symbols", () => {
  const candidates = [
    { symbol: "AAA", score: 55 },
    { symbol: "BBB", score: 90 },
    { symbol: "CCC", score: 75 },
    { symbol: "DDD", score: 65 },
    { symbol: "EEE", score: 80 },
    { symbol: "FFF", score: 85 },
    { symbol: "ERR", error: "no data" },
  ];
  assert.deepEqual(rankResults(candidates).map(({ symbol, rank }) => [symbol, rank]), [
    ["BBB", 1],
    ["FFF", 2],
    ["EEE", 3],
    ["CCC", 4],
    ["DDD", 5],
  ]);
});

test("scanner rejects invalid transaction-cost inputs before fetching data", async () => {
  let requested = false;
  await assert.rejects(
    scanSymbols({
      symbols: ["AAA"],
      transactionCostPercent: 8,
      fetchCandles: async () => {
        requested = true;
        return candles;
      },
    }),
    /Transaction cost percent must be between 0 and 5/,
  );
  assert.equal(requested, false);
});
