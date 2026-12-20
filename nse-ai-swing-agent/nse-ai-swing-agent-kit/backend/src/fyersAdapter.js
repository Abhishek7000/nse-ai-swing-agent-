import { validateCandles } from "./indicators.js";
import { aggregateWeeklyCandles } from "./angelOneAdapter.js";
import { createRateLimiter } from "./rateLimiter.js";

const DATA_URL = "https://api-t1.fyers.in/data";
const MASTER_URL = "https://public.fyers.in/sym_details/NSE_CM_sym_master.json";
const INTERVALS = {
  "1m": ["1", 30], "5m": ["5", 60], "15m": ["15", 90], "1h": ["60", 100],
  "1d": ["D", 365], "1day": ["D", 365], daily: ["D", 365], "1w": ["D", 365],
};

function parseFyersCandles(payload) {
  if (!Array.isArray(payload?.candles) || !payload.candles.length) throw new Error("FYERS returned no historical candles.");
  const candles = payload.candles.map((row) => {
    if (!Array.isArray(row) || row.length < 6 || row.slice(0, 6).some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error("FYERS returned malformed historical candles.");
    }
    return { time: new Date(row[0] * 1000).toISOString(), open: row[1], high: row[2], low: row[3], close: row[4], volume: row[5] };
  });
  validateCandles(candles);
  return candles;
}

class FyersInstruments {
  constructor({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cache = null;
    this.pending = null;
  }

  async load() {
    if (this.cache && this.now() - this.cache.at < 86400_000) return this.cache.symbols;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const response = await this.fetchImpl(MASTER_URL, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error("FYERS symbol master is unavailable.");
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("FYERS symbol master has an invalid format.");
      const symbols = new Map();
      for (const [ticker, details] of Object.entries(data)) {
        const match = /^NSE:([A-Z0-9][A-Z0-9.&_-]{0,29})-EQ$/.exec(ticker);
        if (match && details && typeof details === "object") {
          symbols.set(match[1], { ticker, symbol: match[1], name: typeof details.symDetails === "string" ? details.symDetails : null });
        }
      }
      if (!symbols.size) throw new Error("FYERS symbol master contains no valid NSE equities.");
      this.cache = { at: this.now(), symbols };
      return symbols;
    })();
    try { return await this.pending; } finally { this.pending = null; }
  }

  async get(symbol) {
    const instrument = (await this.load()).get(String(symbol).trim().toUpperCase());
    if (!instrument) throw Object.assign(new Error("Symbol is not listed in the FYERS NSE equity master."), { status: 404 });
    return instrument;
  }

  async getEquitySymbols(limit) {
    return [...(await this.load()).keys()].slice(0, limit);
  }

  async search(query) {
    const term = String(query || "").trim().toUpperCase();
    if (!term || term.length > 30 || !/^[A-Z0-9.&_-]+$/.test(term)) throw new TypeError("Provide a valid instrument search term.");
    return [...(await this.load()).values()].filter((item) => item.symbol.includes(term)).slice(0, 50);
  }
}

function createFyersAdapter({ auth, instruments = new FyersInstruments(), fetchImpl = globalThis.fetch, now = Date.now,
  rateLimit = createRateLimiter({ limits: [{ requests: 4, windowMs: 1000 }, { requests: 45, windowMs: 60_000 }] }) }) {
  let lastSuccessfulRequestAt = null;
  let lastError = null;
  async function request(path, params) {
    const authorization = auth.authorization();
    await rateLimit();
    const url = new URL(`${DATA_URL}/${path}`);
    url.search = new URLSearchParams(params).toString();
    let response;
    try {
      response = await fetchImpl(url, { headers: { Authorization: authorization }, signal: AbortSignal.timeout(20_000) });
    } catch {
      lastError = "FYERS market-data service is unreachable.";
      throw Object.assign(new Error(lastError), { status: 502 });
    }
    let body;
    try { body = await response.json(); } catch {
      lastError = "FYERS market-data service returned invalid JSON.";
      throw Object.assign(new Error(lastError), { status: 502 });
    }
    if (!response.ok || body?.s !== "ok") {
      if (response.status === 401 || [-8, -15, -16, -17].includes(body?.code)) auth.logout();
      lastError = `FYERS market-data request failed (HTTP ${response.status}, provider code ${Number.isFinite(body?.code) ? body.code : "unavailable"}).`;
      throw Object.assign(new Error(lastError), { status: response.status === 429 ? 429 : 502 });
    }
    lastSuccessfulRequestAt = new Date(now()).toISOString();
    lastError = null;
    return body;
  }

  async function getCandles(symbol, timeframe = "1day", { from, to } = {}) {
    const interval = INTERVALS[timeframe];
    if (!interval) throw new TypeError("Unsupported FYERS timeframe.");
    const end = to ? new Date(to).getTime() : now();
    const start = from ? new Date(from).getTime() : end - interval[1] * 86400_000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > now() + 60_000
      || end - start > interval[1] * 86400_000) throw new TypeError("Invalid or unsupported FYERS history date range.");
    const instrument = await instruments.get(symbol);
    const body = await request("history", {
      symbol: instrument.ticker, resolution: interval[0], date_format: "0",
      range_from: String(Math.floor(start / 1000)), range_to: String(Math.floor(end / 1000)), cont_flag: "0",
    });
    const candles = parseFyersCandles(body);
    return timeframe === "1w" ? aggregateWeeklyCandles(candles) : candles;
  }

  async function getQuotes(symbols) {
    if (!Array.isArray(symbols) || !symbols.length || symbols.length > 50) throw new TypeError("Provide 1-50 equity symbols.");
    const tickers = await Promise.all(symbols.map(async (symbol) => (await instruments.get(symbol)).ticker));
    const body = await request("quotes", { symbols: tickers.join(",") });
    if (!Array.isArray(body.d)) throw new Error("FYERS returned malformed quotes.");
    return body.d.map((quote) => ({
      symbol: quote.n,
      ltp: Number.isFinite(quote.v?.lp) ? quote.v.lp : null,
      bid: Number.isFinite(quote.v?.bid) ? quote.v.bid : null,
      ask: Number.isFinite(quote.v?.ask) ? quote.v.ask : null,
      volume: Number.isFinite(quote.v?.volume) ? quote.v.volume : null,
      timestamp: null,
      warning: "Quote exchange timestamp is unverified; do not treat as a fresh trading opportunity.",
    }));
  }

  async function getDepth(symbol) {
    const instrument = await instruments.get(symbol);
    const body = await request("depth", { symbol: instrument.ticker, ohlcv_flag: "1" });
    const depth = body.d?.[instrument.ticker];
    if (!depth || !Array.isArray(depth.bids) || !Array.isArray(depth.ask)) {
      throw new Error("FYERS market depth is unavailable or malformed.");
    }
    return {
      symbol: instrument.ticker,
      bids: depth.bids,
      asks: depth.ask,
      timestamp: null,
      warning: "Depth exchange timestamp is unverified; do not treat as a fresh trading opportunity.",
    };
  }

  return { getCandles, getQuotes, getDepth, getStatus: () => ({ lastSuccessfulRequestAt, lastError }) };
}

export { createFyersAdapter, FyersInstruments, parseFyersCandles };
