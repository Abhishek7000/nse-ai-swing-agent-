import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateWeeklyCandles,
  createAngelOneAdapter,
  normalizeDateRange,
  parseHistoricalCandles,
} from "../src/angelOneAdapter.js";

const now = Date.UTC(2026, 0, 3, 12);
const candles = [
  ["2026-01-01T04:00:00Z", "100", "103", "99", "102", "1200"],
  ["2026-01-02T04:00:00Z", "102", "104", "101", "103", "1400"],
];
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
const instruments = { get: async (symbol) => ({
  symbol,
  token: "2885",
  exchangeType: 1,
}) };

test("historical rows normalize to chronological OHLCV and reject missing market data", () => {
  assert.deepEqual(parseHistoricalCandles({ status: true, data: candles }), [
    { time: "2026-01-01T04:00:00.000Z", open: 100, high: 103, low: 99, close: 102, volume: 1200 },
    { time: "2026-01-02T04:00:00.000Z", open: 102, high: 104, low: 101, close: 103, volume: 1400 },
  ]);
  assert.throws(() => parseHistoricalCandles({ data: [] }), /no historical market candles/);
  assert.throws(() => parseHistoricalCandles({ data: [["not-a-date", 1, 2, 1, 2, 1]] }));
  assert.throws(
    () => parseHistoricalCandles({ data: [[...candles[0].slice(0, 5), null]] }),
    /missing or invalid/,
  );
  assert.throws(
    () => parseHistoricalCandles({ data: [candles[1], candles[0]] }),
    /strictly chronological/,
  );
});

test("date range validation maps official intervals and uses India Standard Time", () => {
  assert.equal(normalizeDateRange("1m", {
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  }, now).interval, "ONE_MINUTE");
  assert.equal(normalizeDateRange("15m", {
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  }, now).from, "2026-01-01 05:30");
  assert.equal(normalizeDateRange("1h", {}, now).interval, "ONE_HOUR");
  assert.throws(() => normalizeDateRange("1h", {
    from: "2024-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  }, now), /at most 400 calendar days/);
  assert.throws(() => normalizeDateRange("3m", {}, now), /one of 1m, 5m, 15m/);
  assert.throws(() => normalizeDateRange("1m", {
    from: "2025-11-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  }, now), /at most 30 calendar days/);
});

test("historical requests deduplicate concurrent calls, cache candles, and retry throttling", async () => {
  let requests = 0;
  let sleeps = 0;
  const auth = {
    config: { apiKey: "server-only", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
    ensureSession: async () => ({ jwtToken: "server-jwt" }),
  };
  const adapter = createAngelOneAdapter({
    auth,
    instruments,
    now: () => now,
    rateLimit: async () => {},
    sleep: async () => { sleeps += 1; },
    fetchImpl: async (_, options) => {
      requests += 1;
      const request = JSON.parse(options.body);
      assert.equal(request.exchange, "NSE");
      assert.equal(request.symboltoken, "2885");
      assert.equal(request.interval, "ONE_DAY");
      assert.equal(options.headers.Authorization, "Bearer server-jwt");
      return requests === 1
        ? response({ status: false, data: null }, 429)
        : response({ status: true, data: candles });
    },
  });
  const range = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };
  const [first, duplicate] = await Promise.all([
    adapter.getCandles("RELIANCE", "1day", range),
    adapter.getCandles("RELIANCE", "1day", range),
  ]);
  assert.equal(requests, 2);
  assert.equal(sleeps, 1);
  assert.deepEqual(first, duplicate);
  assert.deepEqual(await adapter.getCandles("RELIANCE", "1day", range), first);
  assert.equal(requests, 2);
});

test("hourly history sends the broker ONE_HOUR interval", async () => {
  let interval;
  const adapter = createAngelOneAdapter({
    auth: {
      config: { apiKey: "test", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
      ensureSession: async () => ({ jwtToken: "test" }),
    },
    instruments,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (_, options) => {
      interval = JSON.parse(options.body).interval;
      return response({ status: true, data: candles });
    },
  });
  const result = await adapter.getCandles("RELIANCE", "1h");
  assert.equal(interval, "ONE_HOUR");
  assert.equal(result.length, 2);
});

test("weekly aggregation uses India weeks, first open, extrema, last close and summed volume", () => {
  const daily = [
    { time: "2025-12-26T04:00:00Z", open: 100, high: 105, low: 99, close: 103, volume: 10 },
    { time: "2025-12-28T19:00:00Z", open: 103, high: 107, low: 102, close: 106, volume: 20 },
    { time: "2025-12-31T04:00:00Z", open: 106, high: 108, low: 100, close: 101, volume: 30 },
    { time: "2026-01-05T04:00:00Z", open: 101, high: 104, low: 98, close: 102, volume: 40 },
  ];
  assert.deepEqual(aggregateWeeklyCandles(daily), [
    daily[0],
    { time: daily[1].time, open: 103, high: 108, low: 100, close: 101, volume: 50 },
    daily[3],
  ]);
  assert.equal(daily[1].volume, 20);
  assert.throws(() => aggregateWeeklyCandles([daily[1], daily[0]]), /strictly chronological/);
});

test("weekly requests aggregate daily history without colliding with daily cache", async () => {
  const requests = [];
  const adapter = createAngelOneAdapter({
    auth: {
      config: { apiKey: "test", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
      ensureSession: async () => ({ jwtToken: "test" }),
    },
    instruments,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (_, options) => {
      requests.push(JSON.parse(options.body));
      return response({ status: true, data: candles });
    },
  });
  const range = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };
  const weekly = await adapter.getCandles("RELIANCE", "1w", range);
  const daily = await adapter.getCandles("RELIANCE", "1day", range);
  assert.deepEqual(requests.map((request) => request.interval), ["ONE_DAY", "ONE_DAY"]);
  assert.deepEqual(weekly, [{
    time: "2026-01-01T04:00:00.000Z", open: 100, high: 104, low: 99, close: 103, volume: 2600,
  }]);
  assert.equal(daily.length, 2);
  assert.equal((await adapter.getCandles("RELIANCE", "1w", range)).length, 1);
  assert.equal(requests.length, 2);
  assert.equal(normalizeDateRange("1w", {}, now).interval, "ONE_DAY");
  assert.throws(() => normalizeDateRange("1w", {
    from: "2020-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z",
  }, now), /at most 2000 calendar days/);
});
