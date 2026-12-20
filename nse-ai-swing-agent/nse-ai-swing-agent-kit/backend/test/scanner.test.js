import test from "node:test";
import assert from "node:assert/strict";
import { MAX_SYMBOLS, findBreakout, normalizeSymbols, rankBreakouts, rankResults, scanSymbols } from "../src/scanner.js";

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

test("breakouts compare the latest close and volume against the preceding 20 candles", () => {
  const previous = Array.from({ length: 20 }, () => ({ high: 110, low: 90, volume: 100 }));
  const bullish = findBreakout([...previous, { time: "latest", close: 112, volume: 150 }], 4);
  assert.equal(bullish.direction, "bullish");
  assert.equal(bullish.level, 110);
  assert.equal(bullish.volumeRatio, 1.5);
  assert.equal(bullish.volumeConfirmed, true);
  assert.equal(bullish.distanceAtr, 0.5);
  const bearish = findBreakout([...previous, { time: "latest", close: 88, volume: 50 }], 4);
  assert.equal(bearish.direction, "bearish");
  assert.equal(bearish.level, 90);
  assert.equal(bearish.volumeConfirmed, false);
  assert.equal(findBreakout([...previous, { close: 110, volume: 100 }], 4), null);
  assert.equal(findBreakout(previous, 4), null);
  const noVolume = previous.map((candle) => ({ ...candle, volume: 0 }));
  assert.equal(findBreakout([...noVolume, { close: 112, volume: 0 }], 4).volumeConfirmed, null);
});

test("breakout ranking prioritizes volume-confirmed moves and caps the result at 30", () => {
  const results = Array.from({ length: 35 }, (_, index) => ({
    symbol: `S${String(index).padStart(2, "0")}`,
    breakout: {
      volumeConfirmed: index === 0,
      distanceAtr: index,
      distancePercent: index,
    },
  }));
  results.push({ symbol: "ERROR", error: "unavailable" });
  const ranked = rankBreakouts(results);
  assert.equal(ranked.length, 30);
  assert.equal(ranked[0].symbol, "S00");
  assert.equal(ranked[1].symbol, "S34");
  assert.equal(ranked[29].rank, 30);
});

test("scanner attaches breakout analysis without changing its existing analysis", async () => {
  const breakoutCandles = [...candles.slice(0, -1), { ...candles.at(-1), high: 142, close: 141 }];
  const results = await scanSymbols({ symbols: ["AAA"], fetchCandles: async () => breakoutCandles });
  assert.equal(results[0].breakout.direction, "bullish");
  assert.ok(Number.isFinite(results[0].score));
});

test("scanner excludes future incomplete candles from signals", async () => {
  const latest = { ...candles.at(-1), time: "2099-01-05T04:15:00Z", high: 9999, close: 9998 };
  const [result] = await scanSymbols({ symbols: ["AAA"], fetchCandles: async () => [...candles, latest] });
  assert.equal(result.price, candles.at(-1).close);
  assert.notEqual(result.breakout?.candleTime, latest.time);
});

test("scanner accepts all chart timeframes and forwards each to the provider", async () => {
  for (const timeframe of ["5m", "15m", "1h", "1day", "1w"]) {
    let receivedTimeframe;
    const results = await scanSymbols({
      symbols: ["AAA"],
      timeframe,
      fetchCandles: async (_symbol, requested) => {
        receivedTimeframe = requested;
        return candles;
      },
    });
    assert.equal(receivedTimeframe, timeframe);
    assert.equal(results[0].error, undefined);
    assert.ok(["BUY", "SELL", "WAIT"].includes(results[0].signal.action));
  }
});
