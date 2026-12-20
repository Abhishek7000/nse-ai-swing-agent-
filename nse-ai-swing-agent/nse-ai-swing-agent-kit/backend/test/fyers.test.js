import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FyersAuth, nextExpiry, readFyersConfig } from "../src/fyersAuth.js";
import { createFyersAdapter, FyersInstruments, parseFyersCandles } from "../src/fyersAdapter.js";
import { getConfiguredProvider, getMarketDataStatus } from "../src/marketData.js";

const config = { appId: "TEST-100", secret: "test-secret", redirectUri: "http://localhost:5000/api/auth/fyers/callback" };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

test("FYERS authorization uses one-time state and stores tokens only in memory", async () => {
  let now = Date.parse("2026-01-05T05:00:00Z");
  let request;
  const auth = new FyersAuth({
    config, now: () => now,
    fetchImpl: async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return json({ s: "ok", access_token: "mock-token" });
    },
  });
  const url = new URL(auth.authorizationUrl());
  assert.equal(url.searchParams.get("client_id"), config.appId);
  const state = url.searchParams.get("state");
  await assert.rejects(auth.complete({ state: "wrong", code: "code" }), /Invalid or expired/);
  await assert.rejects(auth.complete({ state, code: "code" }), /Invalid or expired/);
  const next = new URL(auth.authorizationUrl()).searchParams.get("state");
  const status = await auth.complete({ state: next, code: "code" });
  assert.equal(status.authenticated, true);
  assert.equal(request.body.appIdHash, createHash("sha256").update("TEST-100:test-secret").digest("hex"));
  assert.equal(request.url, "https://api-t1.fyers.in/api/v3/validate-authcode");
  assert.equal(auth.authorization(), "TEST-100:mock-token");
  assert.equal(JSON.stringify(status).includes("mock-token"), false);
  now = nextExpiry(now);
  assert.equal(auth.getStatus().authenticated, false);
});

test("FYERS config and authorization callback reject unsafe or expired input", async () => {
  assert.throws(() => readFyersConfig({ FYERS_APP_ID: "a" }), /required/);
  assert.throws(() => readFyersConfig({ FYERS_APP_ID: "a", FYERS_SECRET_KEY: "b", FYERS_REDIRECT_URI: "http://example.com/api/auth/fyers/callback" }), /HTTPS/);
  let now = 0;
  const auth = new FyersAuth({ config, now: () => now });
  const state = new URL(auth.authorizationUrl()).searchParams.get("state");
  now = 301_000;
  await assert.rejects(auth.complete({ state, code: "code" }), /Invalid or expired/);
});

test("FYERS master validates symbols and caches provider results", async () => {
  let calls = 0;
  const instruments = new FyersInstruments({ fetchImpl: async () => {
    calls += 1;
    return json({ "NSE:SBIN-EQ": { symDetails: "State Bank" }, "NSE:OTHER-BE": {}, "NSE:TCS-EQ": { symDetails: "TCS" } });
  } });
  assert.deepEqual((await instruments.get("sbin")).ticker, "NSE:SBIN-EQ");
  assert.deepEqual(await instruments.getEquitySymbols(10), ["SBIN", "TCS"]);
  assert.equal((await instruments.search("sbi"))[0].name, "State Bank");
  await assert.rejects(instruments.get("OTHER"), /not listed/);
  assert.equal(calls, 1);
});

test("FYERS historical data parses valid rows and rejects malformed rows", () => {
  assert.equal(parseFyersCandles({ candles: [[1735704000, 100, 102, 99, 101, 1000]] })[0].close, 101);
  assert.throws(() => parseFyersCandles({ candles: [[1735704000, 100, 102, 99, null, 1000]] }), /malformed/);
  assert.throws(() => parseFyersCandles({ candles: [] }), /no historical/);
});

test("FYERS adapter requests documented history and quotes and handles denied access", async () => {
  let requestUrl;
  let revoked = false;
  let fail = false;
  const auth = { authorization: () => "TEST-100:mock-token", logout: () => { revoked = true; } };
  const instruments = { get: async () => ({ ticker: "NSE:SBIN-EQ" }) };
  const adapter = createFyersAdapter({
    auth, instruments, now: () => Date.parse("2026-01-05T05:00:00Z"), rateLimit: async () => {},
    fetchImpl: async (url, options) => {
      requestUrl = url;
      assert.equal(options.headers.Authorization, "TEST-100:mock-token");
      if (fail) return json({ s: "error", code: -16 }, 401);
      if (url.pathname.endsWith("/quotes")) return json({ s: "ok", d: [{ n: "NSE:SBIN-EQ", v: { lp: 100, bid: 99, ask: 101, volume: 5 } }] });
      if (url.pathname.endsWith("/depth")) return json({ s: "ok", d: { "NSE:SBIN-EQ": { bids: [{ price: 99 }], ask: [{ price: 101 }] } } });
      return json({ s: "ok", candles: [[1735704000, 100, 102, 99, 101, 1000]] });
    },
  });
  assert.equal((await adapter.getCandles("SBIN", "1day"))[0].close, 101);
  assert.equal(requestUrl.pathname, "/data/history");
  assert.equal(requestUrl.searchParams.get("symbol"), "NSE:SBIN-EQ");
  const quote = (await adapter.getQuotes(["SBIN"]))[0];
  assert.equal(quote.ltp, 100);
  assert.equal(quote.timestamp, null);
  const depth = await adapter.getDepth("SBIN");
  assert.equal(depth.bids[0].price, 99);
  assert.equal(depth.timestamp, null);
  fail = true;
  await assert.rejects(adapter.getQuotes(["SBIN"]), /request failed/);
  assert.equal(revoked, true);
  assert.match(adapter.getStatus().lastError, /provider code -16/);
});

test("provider selection does not route FYERS through Angel One services", () => {
  const keys = ["MARKET_DATA_PROVIDER", "FYERS_APP_ID", "FYERS_SECRET_KEY", "FYERS_REDIRECT_URI"];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.MARKET_DATA_PROVIDER = "fyers";
    process.env.FYERS_APP_ID = config.appId;
    process.env.FYERS_SECRET_KEY = config.secret;
    process.env.FYERS_REDIRECT_URI = config.redirectUri;
    assert.equal(getConfiguredProvider().name, "fyers");
    assert.equal(getMarketDataStatus().providerConfigured, true);
    assert.equal(getMarketDataStatus().authenticated, false);
    process.env.MARKET_DATA_PROVIDER = "unknown";
    assert.equal(getConfiguredProvider(), null);
    assert.equal(getMarketDataStatus().configured, false);
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});
