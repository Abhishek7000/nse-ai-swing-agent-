import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { FyersAuth, nextExpiry, readFyersConfig } from "../src/fyersAuth.js";
import { createFyersAdapter, FyersInstruments, parseFyersCandles } from "../src/fyersAdapter.js";
import { getConfiguredProvider, getMarketDataStatus } from "../src/marketData.js";
import { FyersStream, normalizeStreamMessage } from "../src/fyersStream.js";
import { dueScanSlots, ScanScheduler } from "../src/scanScheduler.js";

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

test("FYERS logout callback runs on explicit logout and token expiry", () => {
  let now = Date.parse("2026-01-05T05:00:00Z");
  let logoutCalls = 0;
  const auth = new FyersAuth({ config, now: () => now, onLogout: () => { logoutCalls += 1; } });
  auth.session = { token: "mock-token", expiresAt: now + 1000 };
  auth.logout();
  assert.equal(logoutCalls, 1);
  auth.session = { token: "mock-token", expiresAt: now + 1000 };
  now += 1000;
  assert.equal(auth.getStatus().authenticated, false);
  assert.equal(logoutCalls, 2);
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

test("FYERS symbol master exposes only index options present in the official segment masters", async () => {
  const contents = {
    "NSE_CM_sym_master.json": {
      "NSE:NIFTY50-INDEX": { symDetails: "NIFTY 50" },
      "NSE:NIFTYBANK-INDEX": { symDetails: "NIFTY BANK" },
    },
    "BSE_CM_sym_master.json": { "BSE:SENSEX-INDEX": { symDetails: "SENSEX" } },
    "NSE_FO_sym_master.json": {
      "NSE:NIFTY26DEC25000CE": { symDetails: "NIFTY", optionType: "CE" },
      "NSE:NIFTYBANK26DEC50000PE": { symDetails: "BANKNIFTY", optionType: "PE" },
    },
    "BSE_FO_sym_master.json": { "BSE:SENSEX26DEC80000CE": { symDetails: "SENSEX", optionType: "CE" } },
  };
  const instruments = new FyersInstruments({
    fetchImpl: async (url) => {
      const file = new URL(url).pathname.split("/").at(-1);
      return json(contents[file] || {}, contents[file] ? 200 : 404);
    },
  });
  const listed = await instruments.getOptionUnderlyings();
  assert.deepEqual(listed.map(({ symbol, exchange }) => [symbol, exchange]), [
    ["NIFTY", "NFO"], ["BANKNIFTY", "NFO"], ["SENSEX", "BFO"],
  ]);
});

test("FYERS option chain validates expiry/contracts and normalizes ATM, CE/PE and provider Greeks", async () => {
  const now = Date.parse("2026-12-20T13:45:00Z");
  const epoch = Math.floor(now / 1000);
  const contracts = [
    ["NSE:NIFTY26DEC9900CE", "CE", 9900], ["NSE:NIFTY26DEC10000CE", "CE", 10000],
    ["NSE:NIFTY26DEC10100PE", "PE", 10100],
  ];
  const master = new Map(contracts.map(([symbol]) => [symbol, { minLotSize: 25, expiryDate: String(epoch) }]));
  const instruments = {
    getOptionUnderlyings: async () => [{ symbol: "NIFTY", exchange: "NFO" }],
    getListedOptionContracts: async () => master,
  };
  const quoteRows = contracts.map(([symbol]) => ({
    n: symbol,
    v: { lp: 15, bid: 14, ask: 16, volume: 300, tt: String(epoch) },
  }));
  const requests = [];
  const adapter = createFyersAdapter({
    auth: { authorization: () => "TEST-100:token", logout() {} },
    instruments, now: () => now, rateLimit: async () => {},
    fetchImpl: async (url) => {
      requests.push(new URL(url));
      if (url.pathname.endsWith("/quotes")) return json({ s: "ok", d: quoteRows });
      return json({ s: "ok", d: {
        timestamp: String(epoch),
        expiryData: [{ date: "25-12-2026", expiry: String(epoch) }, { date: "31-12-2026", expiry: String(epoch + 86400) }],
        optionsChain: [
          { strike_price: -1, option_type: "", symbol: "NSE:NIFTY50-INDEX", ltp: 10000 },
          ...contracts.map(([symbol, option_type, strike_price]) => ({
            symbol, option_type, strike_price, ltp: 15, volume: 300, oi: 1000, oich: 50,
            greeks: { delta: 0.5, gamma: 0.01, theta: -1, vega: 2, iv: 20 },
          })),
          { symbol: "NSE:UNLISTED26DEC10000CE", option_type: "CE", strike_price: 10000 },
        ],
      } });
    },
  });
  const chain = await adapter.getOptionChain("NIFTY", "31-12-2026", 3);
  assert.equal(chain.underlying.ticker, "NSE:NIFTY50-INDEX");
  assert.equal(chain.expiry, "31-12-2026");
  assert.equal(chain.atmStrike, 10000);
  assert.equal(chain.available, true);
  assert.equal(chain.contracts.length, 3);
  assert.equal(chain.contracts[0].optionType, "CE");
  assert.equal(chain.contracts[1].moneyness, "ATM");
  assert.equal(chain.contracts[2].moneyness, "ITM");
  assert.equal(chain.contracts[0].greeks.thetaPerDay, -1);
  assert.equal(chain.contracts[0].lotSize, 25);
  assert.equal(requests.filter((url) => url.pathname.endsWith("/options-chain-v3")).length, 2);
  await assert.rejects(adapter.getOptionChain("SENSEX"), /not listed/);
  await assert.rejects(adapter.getOptionChain("NIFTY", "unlisted-expiry"), /match an expiry/);
});

test("FYERS Data Socket subscribes, updates subscriptions, reconnects and disconnects without leaking errors", () => {
  const socket = new EventEmitter();
  const actions = [];
  socket.connect = () => { socket.emit("connect"); };
  socket.autoReconnect = (attempts) => actions.push(["reconnect", attempts]);
  socket.subscribe = (symbols, depth) => actions.push(["subscribe", symbols, depth]);
  socket.unsubscribe = (symbols, depth) => actions.push(["unsubscribe", symbols, depth]);
  socket.disconnect = () => actions.push(["disconnect"]);
  const stream = new FyersStream({ auth: { authorization: () => "app:token" }, socketFactory: () => socket });
  const received = [];
  stream.on("tick", (tick) => received.push(tick));
  stream.start();
  stream.setSubscriptions(["NSE:SBIN-EQ"]);
  assert.deepEqual(actions[0], ["reconnect", 10]);
  assert.deepEqual(actions[1], ["subscribe", ["NSE:SBIN-EQ"], false]);
  socket.emit("message", { symbol: "NSE:SBIN-EQ", ltp: 100, last_traded_time: 1797774300 });
  assert.equal(received[0].price, 100);
  assert.equal(normalizeStreamMessage("invalid").length, 0);
  stream.setSubscriptions(["NSE:TCS-EQ"]);
  assert.ok(actions.some(([name]) => name === "unsubscribe"));
  socket.emit("close");
  assert.equal(stream.getStatus().status, "reconnecting");
  socket.emit("connect");
  assert.equal(stream.getStatus().connected, true);
  stream.stop();
  assert.ok(actions.some(([name]) => name === "disconnect"));
  assert.equal(stream.getStatus().connected, false);
});

test("liquidity-ranked scanner requires fresh provider quote timestamps", async () => {
  const now = Date.parse("2026-12-20T13:45:00Z");
  const instruments = {
    getEquitySymbols: async () => ["SBIN", "TCS", "STALE"],
    get: async (symbol) => ({ ticker: `NSE:${symbol}-EQ` }),
  };
  const adapter = createFyersAdapter({
    auth: { authorization: () => "app:token", logout() {} },
    instruments, now: () => now, rateLimit: async () => {},
    fetchImpl: async () => json({ s: "ok", d: [
      { n: "NSE:SBIN-EQ", v: { lp: 100, volume: 50, tt: String(Math.floor(now / 1000)) } },
      { n: "NSE:TCS-EQ", v: { lp: 100, volume: 500, tt: String(Math.floor(now / 1000)) } },
      { n: "NSE:STALE-EQ", v: { lp: 100, volume: 9999, tt: String(Math.floor((now - 600_000) / 1000)) } },
    ] }),
  });
  assert.deepEqual(await adapter.getLiquidEquitySymbols(2), ["TCS", "SBIN"]);
});

test("daily and hourly scanner schedule uses Indian exchange times and runs each slot once", async () => {
  const daily = Date.parse("2026-12-21T10:15:00Z"); // 15:45 IST, Monday
  const hourly = Date.parse("2026-12-21T04:45:00Z"); // 10:15 IST, Monday
  assert.equal(dueScanSlots(daily)[0].type, "daily");
  assert.equal(dueScanSlots(hourly)[0].type, "hourly");
  assert.deepEqual(dueScanSlots(Date.parse("2026-12-20T04:00:00Z")), []);
  const runs = [];
  const scheduler = new ScanScheduler({ run: async (type) => { runs.push(type); }, now: () => hourly });
  await scheduler.tick();
  await scheduler.tick();
  assert.deepEqual(runs, ["hourly"]);
  assert.equal(scheduler.getStatus().lastRun.type, "hourly");
});
