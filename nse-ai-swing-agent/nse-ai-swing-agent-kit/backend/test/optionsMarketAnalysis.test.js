import test from "node:test";
import assert from "node:assert/strict";
import { analyzeUnderlyingTimeframes, isCandleComplete } from "../src/optionsMarketAnalysis.js";

const utc = (value) => Date.parse(value);

test("incomplete intraday, daily and weekly candles are excluded using NSE session time", () => {
  const mondayAt0945 = utc("2026-01-05T04:15:00Z");
  assert.equal(isCandleComplete({ time: "2026-01-05T04:10:00Z" }, "5m", mondayAt0945), true);
  assert.equal(isCandleComplete({ time: "2026-01-05T04:15:00Z" }, "5m", mondayAt0945), false);
  assert.equal(isCandleComplete({ time: "2026-01-05T04:00:00Z" }, "15m", mondayAt0945), true);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1h", mondayAt0945), false);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1day", mondayAt0945), false);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1day", utc("2026-01-05T10:00:00Z")), true);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1w", utc("2026-01-09T04:29:00Z")), false);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1w", utc("2026-01-09T04:30:00Z")), false);
  assert.equal(isCandleComplete({ time: "2026-01-05T03:45:00Z" }, "1w", utc("2026-01-09T10:00:00Z")), true);
  assert.equal(isCandleComplete({ time: "2026-01-05T05:00:00Z" }, "5m", mondayAt0945), false);
});

test("multi-timeframe analysis isolates provider gaps and uses only completed candles", async () => {
  const now = utc("2026-01-05T04:15:00Z");
  const exchanges = new Set();
  const candles = Array.from({ length: 40 }, (_, index) => {
    const close = 100 + index;
    return {
      time: new Date(utc("2025-11-01T04:00:00Z") + index * 86400_000).toISOString(),
      open: close - 0.5,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1000 + index,
    };
  });
  const result = await analyzeUnderlyingTimeframes("NIFTY", {
    now,
    fetchCandles: async (_symbol, timeframe, options) => {
      exchanges.add(options.exchange);
      if (timeframe === "15m") throw new Error("provider denied interval");
      return [...candles, {
        ...candles.at(-1),
        time: "2026-01-05T04:15:00Z",
      }];
    },
  });
  assert.equal(result.timeframes.length, 5);
  assert.deepEqual([...exchanges], ["NSE"]);
  assert.equal(result.timeframes.find(({ timeframe }) => timeframe === "15m").unavailable, true);
  for (const timeframe of ["5m", "1h", "1day", "1w"]) {
    const entry = result.timeframes.find((item) => item.timeframe === timeframe);
    assert.equal(entry.unavailable, undefined);
    assert.notEqual(entry.latestCandleTime, "2026-01-05T04:15:00Z");
  }
  assert.match(result.warning, /completed candles/);
});
