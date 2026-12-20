import { validateCandles } from "./indicators.js";
import { aggregateWeeklyCandles } from "./angelOneAdapter.js";
import { createRateLimiter } from "./rateLimiter.js";

const DATA_URL = "https://api-t1.fyers.in/data";
const MASTER_URL = "https://public.fyers.in/sym_details/NSE_CM_sym_master.json";
const MASTER_FILES = {
  NSE_CM: "NSE_CM_sym_master.json",
  BSE_CM: "BSE_CM_sym_master.json",
  NSE_FO: "NSE_FO_sym_master.json",
  BSE_FO: "BSE_FO_sym_master.json",
};
const OPTIONS_UNDERLYINGS = {
  NIFTY: { ticker: "NSE:NIFTY50-INDEX", exchange: "NFO" },
  BANKNIFTY: { ticker: "NSE:NIFTYBANK-INDEX", exchange: "NFO" },
  SENSEX: { ticker: "BSE:SENSEX-INDEX", exchange: "BFO" },
};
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
    this.masterCache = new Map();
    this.masterPending = new Map();
  }

  async loadMaster(segment) {
    const cached = this.masterCache.get(segment);
    if (cached && this.now() - cached.at < 86400_000) return cached.symbols;
    if (this.masterPending.has(segment)) return this.masterPending.get(segment);
    const file = MASTER_FILES[segment];
    if (!file) throw new TypeError("Unsupported FYERS symbol-master segment.");
    const pending = (async () => {
      const response = await this.fetchImpl(`https://public.fyers.in/sym_details/${file}`, {
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`FYERS ${segment} symbol master is unavailable.`);
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error(`FYERS ${segment} symbol master has an invalid format.`);
      }
      const symbols = new Map();
      for (const [key, details] of Object.entries(data)) {
        const ticker = typeof details?.symTicker === "string" ? details.symTicker : key;
        if (typeof ticker === "string" && ticker.includes(":") && details && typeof details === "object") {
          symbols.set(ticker, details);
        }
      }
      if (!symbols.size) throw new Error(`FYERS ${segment} symbol master contains no valid instruments.`);
      this.masterCache.set(segment, { at: this.now(), symbols });
      return symbols;
    })();
    this.masterPending.set(segment, pending);
    try { return await pending; } finally { this.masterPending.delete(segment); }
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

  async getOptionUnderlyings() {
    const [nseIndices, bseIndices, nseOptions, bseOptions] = await Promise.all([
      this.loadMaster("NSE_CM"),
      this.loadMaster("BSE_CM").catch(() => new Map()),
      this.loadMaster("NSE_FO").catch(() => new Map()),
      this.loadMaster("BSE_FO").catch(() => new Map()),
    ]);
    return Object.entries(OPTIONS_UNDERLYINGS).flatMap(([symbol, item]) => {
      const indices = item.exchange === "NFO" ? nseIndices : bseIndices;
      const contracts = item.exchange === "NFO" ? nseOptions : bseOptions;
      if (!indices.has(item.ticker)) return [];
      const listed = [...contracts.entries()].some(([ticker, row]) => (
        row.optionType === "CE" || row.optionType === "PE"
      ) && `${row.symDetails || ""} ${ticker}`.toUpperCase().includes(symbol));
      if (!listed) return [];
      return [{ symbol, type: "index", exchange: item.exchange, underlyingSymbol: item.ticker }];
    });
  }

  async getListedOptionContracts(exchange) {
    if (!["NFO", "BFO"].includes(exchange)) throw new TypeError("Options exchange must be NFO or BFO.");
    const segment = exchange === "NFO" ? "NSE_FO" : "BSE_FO";
    return this.loadMaster(segment);
  }
}

function createFyersAdapter({ auth, instruments = new FyersInstruments(), fetchImpl = globalThis.fetch, now = Date.now,
  rateLimit = createRateLimiter({ limits: [{ requests: 4, windowMs: 1000 }, { requests: 45, windowMs: 60_000 }] }) }) {
  let lastSuccessfulRequestAt = null;
  let lastError = null;
  let liquidCache = null;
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
    return getRawQuotes(tickers);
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

  function parseQuote(quote) {
    const timestamp = Number(quote.v?.tt);
    const time = Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e9
      ? new Date(timestamp * 1000).toISOString() : null;
    return {
      symbol: quote.n,
      ltp: Number.isFinite(quote.v?.lp) ? quote.v.lp : null,
      bid: Number.isFinite(quote.v?.bid) ? quote.v.bid : null,
      ask: Number.isFinite(quote.v?.ask) ? quote.v.ask : null,
      volume: Number.isFinite(quote.v?.volume) ? quote.v.volume : null,
      timestamp: time,
    };
  }

  async function getRawQuotes(tickers) {
    const body = await request("quotes", { symbols: tickers.join(",") });
    if (!Array.isArray(body.d)) throw new Error("FYERS returned malformed quotes.");
    return body.d.map(parseQuote);
  }

  async function getOptionChain(underlying, expiry = null, strikeCount = 10) {
    const symbol = String(underlying || "").trim().toUpperCase();
    const item = OPTIONS_UNDERLYINGS[symbol];
    if (!item) throw new TypeError("FYERS option chain supports only listed NIFTY, BANKNIFTY or SENSEX index options.");
    if (!Number.isInteger(strikeCount) || strikeCount < 1 || strikeCount > 50) {
      throw new TypeError("Option strike count must be between 1 and 50.");
    }
    const underlyings = await instruments.getOptionUnderlyings();
    if (!underlyings.some((candidate) => candidate.symbol === symbol)) {
      throw Object.assign(new Error(`${symbol} options are not listed in the current FYERS instrument masters.`), { status: 404 });
    }
    const master = await instruments.getListedOptionContracts(item.exchange);
    async function fetchChain(timestamp = "") {
      const body = await request("options-chain-v3", {
        symbol: item.ticker,
        strikecount: String(strikeCount),
        timestamp: String(timestamp),
        greeks: "1",
      });
      if (!body.d || !Array.isArray(body.d.optionsChain) || !Array.isArray(body.d.expiryData)) {
        throw new Error("FYERS returned an incomplete option-chain response.");
      }
      return body.d;
    }
    const initial = await fetchChain();
    const expiries = initial.expiryData.map((value) => ({
      date: typeof value.date === "string" ? value.date : null,
      timestamp: Number(value.expiry),
    })).filter((value) => value.date && Number.isFinite(value.timestamp) && value.timestamp > 0);
    if (!expiries.length) throw new Error("FYERS returned no supported option expiries.");
    let response = initial;
    let selectedExpiry = expiries[0];
    if (expiry) {
      const requested = String(expiry);
      selectedExpiry = expiries.find(({ date, timestamp }) => date === requested || String(timestamp) === requested);
      if (!selectedExpiry) throw new TypeError("Expiry must match an expiry returned by the FYERS option-chain API.");
      if (selectedExpiry.timestamp !== expiries[0].timestamp) response = await fetchChain(selectedExpiry.timestamp);
    }
    const chainRows = response.optionsChain;
    const underlyingRow = chainRows.find((row) => row.strike_price === -1);
    const spot = Number.isFinite(underlyingRow?.ltp) && underlyingRow.ltp > 0 ? underlyingRow.ltp : null;
    const validRows = chainRows.filter((row) => (
      (row.option_type === "CE" || row.option_type === "PE")
      && Number.isFinite(row.strike_price) && row.strike_price > 0
      && typeof row.symbol === "string"
      && master.has(row.symbol)
    ));
    if (!validRows.length) throw new Error("No option contracts matched the current exchange instrument master.");
    const strikes = [...new Set(validRows.map(({ strike_price: strike }) => strike))].sort((a, b) => a - b);
    const atmStrike = spot === null ? null : strikes.reduce((nearest, strike) => (
      Math.abs(strike - spot) < Math.abs(nearest - spot) ? strike : nearest
    ), strikes[0]);
    const tickers = [...new Set(validRows.map(({ symbol: ticker }) => ticker))];
    const quoteChunks = [];
    for (let index = 0; index < tickers.length; index += 50) {
      quoteChunks.push(...await getRawQuotes(tickers.slice(index, index + 50)));
    }
    const quoteMap = new Map(quoteChunks.map((quote) => [quote.symbol, quote]));
    const contracts = validRows.map((row) => {
      const contract = master.get(row.symbol);
      const quote = quoteMap.get(row.symbol);
      const expiryDate = Number(contract.expiryDate);
      const strike = row.strike_price;
      return {
        symbol: row.symbol,
        optionType: row.option_type,
        strike,
        expiry: selectedExpiry.date,
        expiryTimestamp: selectedExpiry.timestamp,
        lotSize: Number(contract.minLotSize) || null,
        ltp: Number.isFinite(quote?.ltp) ? quote.ltp : Number.isFinite(row.ltp) ? row.ltp : null,
        bid: quote?.bid ?? null,
        ask: quote?.ask ?? null,
        volume: Number.isFinite(row.volume) ? row.volume : null,
        openInterest: Number.isFinite(row.oi) ? row.oi : null,
        changeInOpenInterest: Number.isFinite(row.oich) ? row.oich : null,
        timestamp: quote?.timestamp || null,
        stale: !quote?.timestamp || now() - Date.parse(quote.timestamp) > 5 * 60_000 || Date.parse(quote.timestamp) > now() + 30_000,
        moneyness: atmStrike === null ? null : strike === atmStrike ? "ATM"
          : row.option_type === "CE" ? strike < spot ? "ITM" : "OTM"
            : strike > spot ? "ITM" : "OTM",
        greeks: row.greeks && ["delta", "gamma", "theta", "vega", "iv"].every((key) => Number.isFinite(row.greeks[key]))
          ? {
            delta: row.greeks.delta,
            gamma: row.greeks.gamma,
            thetaPerDay: row.greeks.theta,
            vegaPerIvPoint: row.greeks.vega,
            ivPercent: row.greeks.iv,
            source: "FYERS provider Greeks",
            units: "Theta per day; Vega per 1 percentage-point IV change; IV annualized percent.",
          } : null,
        providerExpiryTimestamp: Number.isFinite(expiryDate) ? expiryDate : selectedExpiry.timestamp,
      };
    });
    return {
      available: spot !== null && contracts.length > 0 && contracts.every((contract) => !contract.stale),
      underlying: { symbol, exchange: item.exchange, ticker: item.ticker },
      spot,
      atmStrike: Number.isFinite(atmStrike) ? atmStrike : null,
      expiry: selectedExpiry.date,
      expiries: expiries.map(({ date }) => date),
      contracts,
      timestamp: Number.isFinite(Number(response.timestamp)) && Number(response.timestamp) > 0
        ? new Date(Number(response.timestamp) * 1000).toISOString() : null,
      generatedAt: new Date(now()).toISOString(),
      warning: "Option chain and provider Greeks depend on FYERS account entitlements. Missing timestamps, quotes or Greeks are not inferred.",
    };
  }

  async function getLiquidEquitySymbols(limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("Liquid scan size must be between 1 and 100.");
    if (liquidCache && now() - liquidCache.at < 60_000 && liquidCache.symbols.length >= limit) {
      return liquidCache.symbols.slice(0, limit);
    }
    const symbols = await instruments.getEquitySymbols(Number.MAX_SAFE_INTEGER);
    const timestampLimit = now() - 5 * 60_000;
    const ranked = [];
    for (let index = 0; index < symbols.length; index += 50) {
      const quotes = await getQuotes(symbols.slice(index, index + 50));
      for (const quote of quotes) {
        const timestamp = quote.timestamp ? Date.parse(quote.timestamp) : Number.NaN;
        if (Number.isFinite(quote.volume) && quote.volume > 0
          && Number.isFinite(timestamp) && timestamp >= timestampLimit && timestamp <= now() + 30_000) {
          ranked.push({ symbol: quote.symbol.replace(/^NSE:/, "").replace(/-EQ$/, ""), volume: quote.volume });
        }
      }
    }
    const symbolsByLiquidity = ranked.sort((left, right) => right.volume - left.volume || left.symbol.localeCompare(right.symbol))
      .map(({ symbol }) => symbol);
    liquidCache = { at: now(), symbols: symbolsByLiquidity };
    if (symbolsByLiquidity.length < limit) {
      throw Object.assign(
        new Error(`FYERS returned only ${symbolsByLiquidity.length} fresh liquid symbols; at least ${limit} are required for this scan.`),
        { status: 503 },
      );
    }
    return symbolsByLiquidity.slice(0, limit);
  }

  return {
    getCandles, getQuotes, getDepth, getOptionChain, getLiquidEquitySymbols,
    getStatus: () => ({ lastSuccessfulRequestAt, lastError }),
  };
}

export { createFyersAdapter, FyersInstruments, OPTIONS_UNDERLYINGS, parseFyersCandles };
