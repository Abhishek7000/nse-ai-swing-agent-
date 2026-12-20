import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateWeeklyCandles,
  createAngelOneAdapter,
  formatGreekExpiry,
  normalizeDateRange,
  parseOptionGreekRows,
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

test("options adapter maps live NFO quotes and provider Greeks using actual listed contracts", async () => {
  const timestamp = new Date(now).toISOString();
  const contracts = [
    { symbol: "NIFTY29JAN9926000CE", token: "101", name: "NIFTY", exchange: "NFO", instrumentType: "OPTIDX", optionType: "CE", strike: 26000, expiry: "2099-01-29", lotSize: 25, exchangeType: 2 },
    { symbol: "NIFTY29JAN9926000PE", token: "102", name: "NIFTY", exchange: "NFO", instrumentType: "OPTIDX", optionType: "PE", strike: 26000, expiry: "2099-01-29", lotSize: 25, exchangeType: 2 },
  ];
  const requests = [];
  const instruments = {
    getOptionContracts: async () => contracts,
    getUnderlying: async () => ({ symbol: "NIFTY", token: "999", exchange: "NSE", exchangeType: 1 }),
  };
  const adapter = createAngelOneAdapter({
    auth: {
      config: { apiKey: "server-only", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
      ensureSession: async () => ({ jwtToken: "server-token" }),
    },
    instruments,
    now: () => now,
    quoteRateLimit: async () => {},
    greekRateLimit: async () => {},
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, body, headers: options.headers });
      if (url.endsWith("/marketData/v1/optionGreek")) {
        return response({ status: true, data: [
          { name: "NIFTY", expiry: "29JAN2099", strikePrice: "26000", optionType: "CE", delta: "0.51", gamma: "0.01", theta: "-2", vega: "4", impliedVolatility: "20" },
        ] });
      }
      const tokens = Object.values(body.exchangeTokens).flat();
      return response({ status: true, data: { fetched: tokens.map((token) => ({
        symbolToken: token,
        ltp: token === "999" ? 26000 : 100,
        tradeVolume: 1000,
        openInterest: token === "999" ? undefined : 5000,
        exchTradeTime: timestamp,
        depth: { buy: [{ price: token === "999" ? 25999 : 99 }], sell: [{ price: token === "999" ? 26001 : 101 }] },
      })) } });
    },
  });
  const chain = await adapter.getOptionChain("NIFTY", "NFO", undefined, { now });
  assert.equal(chain.underlying.type, "index");
  assert.equal(chain.spot, 26000);
  assert.equal(chain.expiry, "2099-01-29");
  assert.equal(chain.contracts.length, 2);
  assert.equal(chain.contracts[0].greeks.source, "Black-Scholes model using Angel One IV");
  assert.equal(chain.contracts[1].greeks.source, "Black-Scholes model from live bid/ask midpoint");
  assert.deepEqual(requests[0].body.exchangeTokens.NFO, ["101", "102"]);
  assert.equal(requests[0].body.mode, "FULL");
  assert.equal(requests[1].body.expirydate, "29JAN2099");
  assert.equal(requests[0].headers.Authorization, "Bearer server-token");
  assert.equal(formatGreekExpiry("2099-01-29"), "29JAN2099");
  assert.throws(() => parseOptionGreekRows({ status: false, data: null }), /Greeks response was unavailable/);
});

test("options adapter returns provider permission errors without inventing a chain", async () => {
  const adapter = createAngelOneAdapter({
    auth: {
      config: { apiKey: "test", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
      ensureSession: async () => ({ jwtToken: "test" }),
    },
    instruments: {
      getOptionContracts: async () => [{
        symbol: "ABC29JAN99200CE", token: "123", name: "ABC", exchange: "NFO",
        instrumentType: "OPTSTK", optionType: "CE", strike: 200, expiry: "2099-01-29", lotSize: 75,
      }],
      getUnderlying: async () => ({ symbol: "ABC", token: "456", exchange: "NSE" }),
    },
    now: () => now,
    quoteRateLimit: async () => {},
    fetchImpl: async () => response({ status: false, message: "permission denied" }, 403),
  });
  await assert.rejects(adapter.getOptionChain("ABC", "NFO", undefined, { now }), (error) => (
    error.status === 403 && /permissions/.test(error.message)
  ));
});

test("BFO SENSEX Greeks remain unavailable unless returned; BSE/BFO quotes are separately mapped", async () => {
  const timestamp = new Date(now).toISOString();
  const requests = [];
  const adapter = createAngelOneAdapter({
    auth: {
      config: { apiKey: "test", localIp: "127.0.0.1", publicIp: "127.0.0.1", macAddress: "00:00:00:00:00:00" },
      ensureSession: async () => ({ jwtToken: "test" }),
    },
    instruments: {
      getOptionContracts: async () => [{
        symbol: "SENSEX29JAN9975000PE", token: "701", name: "SENSEX", exchange: "BFO",
        instrumentType: "OPTIDX", optionType: "PE", strike: 75000, expiry: "2099-01-29", lotSize: 20,
      }],
      getUnderlying: async (symbol, exchange) => {
        assert.equal(exchange, "BSE");
        return { symbol, token: "702", exchange, exchangeType: 3 };
      },
    },
    now: () => now,
    quoteRateLimit: async () => {},
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      return response({ status: true, data: { fetched: ["702", "701"].map((token) => ({
        symbolToken: token,
        ltp: token === "702" ? 75000 : 100,
        tradeVolume: 100,
        exchTradeTime: timestamp,
        depth: { buy: [{ price: 99 }], sell: [{ price: 101 }] },
      })) } });
    },
  });
  const chain = await adapter.getOptionChain("SENSEX", "BFO", undefined, { now });
  assert.equal(chain.underlying.exchange, "BFO");
  assert.equal(chain.spot, 75000);
  assert.equal(chain.contracts[0].greeks.source, "Black-Scholes model from live bid/ask midpoint");
  assert.equal(chain.greeksStatus.available, false);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.exchangeTokens.BSE, ["702"]);
  assert.deepEqual(requests[0].body.exchangeTokens.BFO, ["701"]);
});
