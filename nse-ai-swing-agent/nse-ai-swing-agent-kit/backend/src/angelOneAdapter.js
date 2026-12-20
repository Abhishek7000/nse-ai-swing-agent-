import { validateCandles } from "./indicators.js";
import { InstrumentMaster } from "./instrumentMaster.js";
import { createRateLimiter } from "./rateLimiter.js";
import {
  contractGreeks,
  expiryTimestamp,
  normalizeOptionQuote,
  parseMarketTimestamp,
  withMoneyness,
} from "./optionsIntelligence.js";

const API_BASE = "https://apiconnect.angelone.in";
const INTERVALS = Object.freeze({
  "1m": { api: "ONE_MINUTE", maxDays: 30, defaultDays: 10 },
  "5m": { api: "FIVE_MINUTE", maxDays: 100, defaultDays: 60 },
  "15m": { api: "FIFTEEN_MINUTE", maxDays: 200, defaultDays: 100 },
  "1h": { api: "ONE_HOUR", maxDays: 400, defaultDays: 200 },
  "1d": { api: "ONE_DAY", maxDays: 2000, defaultDays: 400 },
  "1day": { api: "ONE_DAY", maxDays: 2000, defaultDays: 400 },
  "daily": { api: "ONE_DAY", maxDays: 2000, defaultDays: 400 },
  "1w": { api: "ONE_DAY", maxDays: 2000, defaultDays: 1800 },
});
const CACHE_TTL_MS = 60_000;
const MAX_QUOTE_TOKENS = 50;

function normalizeInterval(timeframe) {
  const interval = INTERVALS[timeframe];
  if (!interval) throw new TypeError("Timeframe must be one of 1m, 5m, 15m, 1h, 1day, or 1w.");
  return interval;
}

function normalizeDateRange(timeframe, { from, to }, now = Date.now()) {
  const interval = normalizeInterval(timeframe);
  const end = to ? new Date(to) : new Date(now);
  const start = from ? new Date(from) : new Date(end.getTime() - interval.defaultDays * 86400_000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
    throw new TypeError("Historical date range must contain valid dates with from before to.");
  }
  if (end.getTime() > now + 60_000) throw new TypeError("Historical end date cannot be in the future.");
  if (end.getTime() - start.getTime() > interval.maxDays * 86400_000) {
    throw new TypeError(`The ${timeframe} interval supports at most ${interval.maxDays} calendar days per request.`);
  }
  return { interval: interval.api, from: formatSmartApiDate(start), to: formatSmartApiDate(end) };
}

function formatSmartApiDate(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function parseHistoricalCandles(payload) {
  const rows = Array.isArray(payload) ? payload : payload?.data;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new TypeError("Angel One returned no historical market candles.");
  }
  const candles = rows.map((row) => {
    if (!Array.isArray(row) || row.length < 6) {
      throw new TypeError("Angel One returned a malformed historical candle.");
    }
    const [time, open, high, low, close, volume] = row;
    if (
      !(typeof time === "string" && time.trim())
      && !(typeof time === "number" && Number.isFinite(time))
    ) {
      throw new TypeError("Angel One returned a candle with an invalid timestamp.");
    }
    const timestamp = typeof time === "number" && Math.abs(time) < 1e11 ? time * 1000 : time;
    const numeric = (value) => {
      if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return Number.NaN;
      return Number(value);
    };
    const candle = {
      time: new Date(timestamp).toISOString(),
      open: numeric(open),
      high: numeric(high),
      low: numeric(low),
      close: numeric(close),
      volume: numeric(volume),
    };
    if (Object.values(candle).slice(1).some((value) => !Number.isFinite(value))) {
      throw new TypeError("Angel One returned a candle with missing or invalid OHLCV values.");
    }
    return candle;
  });
  validateCandles(candles);
  return candles;
}

function aggregateWeeklyCandles(candles) {
  validateCandles(candles);
  const weeks = [];
  let currentWeek;
  for (const candle of candles) {
    const time = typeof candle.time === "number" && Math.abs(candle.time) < 1e11
      ? candle.time * 1000 : candle.time;
    const localDate = new Date(new Date(time).getTime() + 330 * 60_000);
    const day = Date.UTC(localDate.getUTCFullYear(), localDate.getUTCMonth(), localDate.getUTCDate());
    const week = day - ((localDate.getUTCDay() + 6) % 7) * 86400_000;
    if (week !== currentWeek) {
      weeks.push({ ...candle });
      currentWeek = week;
    } else {
      const aggregate = weeks.at(-1);
      aggregate.high = Math.max(aggregate.high, candle.high);
      aggregate.low = Math.min(aggregate.low, candle.low);
      aggregate.close = candle.close;
      aggregate.volume += candle.volume;
    }
  }
  return weeks;
}

function parseOptionGreekRows(payload) {
  const rows = Array.isArray(payload) ? payload : payload?.data;
  if (!Array.isArray(rows)) throw new TypeError("Angel One option Greeks response was unavailable.");
  return rows.map((row) => ({
    name: String(row?.name || "").toUpperCase(),
    expiry: row?.expiry,
    strike: Number(row?.strikePrice),
    optionType: row?.optionType,
    delta: row?.delta,
    gamma: row?.gamma,
    theta: row?.theta,
    vega: row?.vega,
    impliedVolatility: row?.impliedVolatility,
    tradeVolume: row?.tradeVolume,
  }));
}

function formatGreekExpiry(expiry) {
  const timestamp = Date.parse(`${expiry}T00:00:00Z`);
  if (!Number.isFinite(timestamp)) throw new TypeError("Option expiry is invalid.");
  const date = new Date(timestamp);
  const month = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][date.getUTCMonth()];
  return `${String(date.getUTCDate()).padStart(2, "0")}${month}${date.getUTCFullYear()}`;
}

function greekExpiryKey(expiry) {
  if (typeof expiry !== "string") return "";
  return /^\d{4}-\d{2}-\d{2}$/.test(expiry) ? formatGreekExpiry(expiry) : expiry.toUpperCase();
}

function createAngelOneAdapter({
  auth,
  instruments = new InstrumentMaster(),
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep,
  baseUrl = API_BASE,
  cacheTtlMs = CACHE_TTL_MS,
  rateLimit = createRateLimiter(),
  quoteRateLimit = createRateLimiter({ limits: [{ requests: 10, windowMs: 1000 }] }),
  greekRateLimit = createRateLimiter({ limits: [{ requests: 1, windowMs: 1000 }] }),
  maxRetries = 2,
} = {}) {
  if (!auth || typeof auth.ensureSession !== "function") {
    throw new TypeError("Angel One adapter requires an authenticated SmartAPI session.");
  }
  const cache = new Map();
  const pending = new Map();

  async function providerPost(path, body, limiter = quoteRateLimit) {
    await limiter();
    const session = await auth.ensureSession();
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-PrivateKey": auth.config.apiKey,
          "X-UserType": "USER",
          "X-SourceID": "WEB",
          "X-ClientLocalIP": auth.config.localIp,
          "X-ClientPublicIP": auth.config.publicIp,
          "X-MACAddress": auth.config.macAddress,
          Authorization: `Bearer ${session.jwtToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw Object.assign(new Error("Unable to reach the Angel One market-data service."), { status: 503 });
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw Object.assign(new Error("Angel One market-data service returned invalid JSON."), { status: 502 });
    }
    if (!response.ok || result?.status === false) {
      if (response.status === 401) auth.invalidateSession?.();
      const error = new Error(
        response.status === 401 || response.status === 403
          ? "Angel One rejected this market-data request; verify session and account permissions."
          : `Angel One market-data request failed (${response.status || "provider error"}).`,
      );
      error.status = response.status >= 400 ? response.status : 502;
      throw error;
    }
    return result;
  }

  async function getMarketQuotes(items) {
    const quotes = new Map();
    for (let offset = 0; offset < items.length; offset += MAX_QUOTE_TOKENS) {
      const batch = items.slice(offset, offset + MAX_QUOTE_TOKENS);
      const exchangeTokens = {};
      for (const item of batch) {
        (exchangeTokens[item.exchange] ||= []).push(item.token);
      }
      const result = await providerPost("/rest/secure/angelbroking/market/v1/quote", {
        mode: "FULL",
        exchangeTokens,
      });
      for (const quote of result?.data?.fetched || []) {
        const token = String(quote.symbolToken || quote.symboltoken || "");
        if (token) quotes.set(token, quote);
      }
    }
    return quotes;
  }

  async function getProviderGreeks(name, expiry, exchange) {
    if (exchange !== "NFO") return { available: false, reason: "Angel One Option Greeks are documented for NSE instruments only." };
    try {
      const result = await providerPost(
        "/rest/secure/angelbroking/marketData/v1/optionGreek",
        { name, expirydate: formatGreekExpiry(expiry) },
        greekRateLimit,
      );
      const rows = parseOptionGreekRows(result);
      return rows.length
        ? { available: true, rows }
        : { available: false, reason: "Angel One returned no Greek rows for this expiry." };
    } catch (error) {
      if (error.status === 404 || error.status === 405) {
        try {
          const result = await providerPost(
            "/rest/secure/angelbroking/order/v1/optionGreek",
            { name, expirydate: formatGreekExpiry(expiry) },
            greekRateLimit,
          );
          const rows = parseOptionGreekRows(result);
          return rows.length
            ? { available: true, rows }
            : { available: false, reason: "Angel One returned no Greek rows for this expiry." };
        } catch (fallbackError) {
          return { available: false, reason: fallbackError.message, status: fallbackError.status };
        }
      }
      return { available: false, reason: error.message, status: error.status };
    }
  }

  async function getOptionChain(symbol, exchange, requestedExpiry, {
    now = Date.now(),
    maxAgeMs = 5 * 60_000,
    rate = 0.06,
    dividend = 0,
  } = {}) {
    const allContracts = await instruments.getOptionContracts(symbol, exchange);
    const options = allContracts.filter(({ instrumentType }) => instrumentType.startsWith("OPT"));
    if (!options.length) {
      throw Object.assign(new Error(`No current option contracts are listed for ${symbol} on ${exchange}.`), { status: 404 });
    }
    const expiries = [...new Set(options.map(({ expiry }) => expiry))]
      .filter((expiry) => expiryTimestamp(expiry) >= now)
      .sort();
    if (!expiries.length) {
      throw Object.assign(new Error(`No unexpired contracts are listed for ${symbol} on ${exchange}.`), { status: 404 });
    }
    const expiry = requestedExpiry || expiries[0];
    if (!expiries.includes(expiry)) throw new TypeError("Expiry must match a current expiry in the instrument master.");
    const underlyingExchange = exchange === "BFO" ? "BSE" : "NSE";
    const underlying = typeof instruments.getUnderlying === "function"
      ? await instruments.getUnderlying(symbol, underlyingExchange)
      : await instruments.get(symbol);
    const contracts = options.filter((item) => item.expiry === expiry)
      .sort((a, b) => a.strike - b.strike || a.optionType.localeCompare(b.optionType));
    const future = allContracts.filter((item) => item.instrumentType.startsWith("FUT"))
      .filter((item) => expiryTimestamp(item.expiry) >= now)
      .sort((a, b) => a.expiry.localeCompare(b.expiry))[0];
    const quotes = await getMarketQuotes([
      underlying,
      ...contracts.map((item) => ({ ...item, exchange: item.exchange })),
      ...(future ? [future] : []),
    ]);
    const spotQuote = quotes.get(underlying.token);
    const spot = Number(spotQuote?.ltp);
    const spotTimestamp = parseMarketTimestamp(
      spotQuote?.exchTradeTime ?? spotQuote?.exchangeTradeTime
      ?? spotQuote?.exchFeedTime ?? spotQuote?.exchangeFeedTime,
    );
    const spotStale = !Number.isFinite(spot) || spot <= 0 || spotTimestamp === null
      || spotTimestamp > now + 30_000 || now - spotTimestamp > maxAgeMs;
    const providerGreekResult = await getProviderGreeks(symbol, expiry, exchange);
    const greekByContract = new Map((providerGreekResult.rows || []).map((row) => (
      [`${row.name}:${greekExpiryKey(row.expiry)}:${row.optionType}:${Number(row.strike).toFixed(4)}`, row]
    )));
    const chain = contracts.map((contract) => {
      const normalized = normalizeOptionQuote(contract, quotes.get(contract.token), { now, maxAgeMs });
      const greek = greekByContract.get(
        `${symbol.toUpperCase()}:${formatGreekExpiry(expiry)}:${contract.optionType}:${contract.strike.toFixed(4)}`,
      );
      const greeks = contractGreeks(normalized, {
        spot,
        now,
        rate,
        dividend,
        providerGreeks: greek,
      });
      return {
        ...normalized,
        moneyness: Number.isFinite(spot) && spot > 0 ? withMoneyness(normalized, spot).moneyness : null,
        greeks,
      };
    });
    const futureQuote = future ? normalizeOptionQuote(future, quotes.get(future.token), { now, maxAgeMs }) : null;
    const optionQuotesAvailable = chain.some((item) => item.dataStatus === "current");
    return {
      available: !spotStale && optionQuotesAvailable,
      underlying: { symbol, exchange, type: contracts[0].instrumentType === "OPTIDX" ? "index" : "stock" },
      spot: Number.isFinite(spot) && spot > 0 ? spot : null,
      spotTimestamp: spotTimestamp === null ? null : new Date(spotTimestamp).toISOString(),
      spotStale,
      expiries,
      expiry,
      lotSize: contracts[0].lotSize,
      contracts: chain,
      futures: futureQuote ? {
        symbol: futureQuote.symbol,
        expiry: futureQuote.expiry,
        price: futureQuote.ltp,
        timestamp: futureQuote.timestamp,
        stale: futureQuote.stale,
        directionVsSpot: !futureQuote.stale && !spotStale
          ? futureQuote.ltp > spot ? "above spot" : futureQuote.ltp < spot ? "below spot" : "at spot"
          : null,
      } : null,
      greeksStatus: providerGreekResult.available
        ? { provider: "Angel One Option Greeks", available: true }
        : { provider: "Angel One Option Greeks", available: false, reason: providerGreekResult.reason },
      dataStatus: spotStale ? "underlying-spot-stale-or-unavailable"
        : optionQuotesAvailable ? "live-provider-quotes" : "option-quotes-unavailable-or-stale",
      generatedAt: new Date(now).toISOString(),
      marketDataTimestamp: chain.reduce((latest, item) => (
        item.timestamp && (!latest || item.timestamp > latest) ? item.timestamp : latest
      ), futureQuote?.timestamp || (spotTimestamp === null ? null : new Date(spotTimestamp).toISOString())),
      assumptions: { riskFreeRate: rate, dividendYield: dividend },
      providerNote: "Quote availability and freshness depend on the authenticated account and provider response.",
    };
  }

  async function getCandles(symbol, timeframe = "1day", options = {}) {
    const normalized = typeof symbol === "string" ? symbol.trim().toUpperCase() : "";
    const { exchange = "NSE", ...dateOptions } = options;
    if (!["NSE", "BSE"].includes(exchange)) throw new TypeError("Historical exchange must be NSE or BSE.");
    const range = normalizeDateRange(timeframe, dateOptions, now());
    const cacheKey = `${exchange}:${normalized}:${timeframe === "1w" ? "weekly" : range.interval}:${range.from}:${range.to}`;
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.createdAt < cacheTtlMs) return cached.candles;
    if (pending.has(cacheKey)) return pending.get(cacheKey);

    const request = (async () => {
      const instrument = typeof instruments.getUnderlying === "function"
        ? await instruments.getUnderlying(normalized, exchange)
        : { ...(await instruments.get(normalized)), exchange };
      let lastError;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        await rateLimit();
        const session = await auth.ensureSession();
        try {
          let response;
          try {
            response = await fetchImpl(`${baseUrl}/rest/secure/angelbroking/historical/v1/getCandleData`, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              "X-PrivateKey": auth.config.apiKey,
              "X-SourceID": "WEB",
              "X-ClientLocalIP": auth.config.localIp,
              "X-ClientPublicIP": auth.config.publicIp,
              "X-MACAddress": auth.config.macAddress,
              Authorization: `Bearer ${session.jwtToken}`,
            },
            body: JSON.stringify({
              exchange: instrument.exchange,
              symboltoken: instrument.token,
              interval: range.interval,
              fromdate: range.from,
              todate: range.to,
            }),
            signal: AbortSignal.timeout(15_000),
          });
          } catch (error) {
            error.retryable = true;
            throw error;
          }
          let result;
          try {
            result = await response.json();
          } catch {
            throw new Error("Angel One historical service returned invalid JSON.");
          }
          if (!response.ok || result?.status === false) {
            const error = new Error(`Angel One historical request failed (${response.status || "provider error"}).`);
            error.status = response.status;
            const retryAfter = response.headers?.get?.("retry-after");
            if (retryAfter) error.retryAfter = retryAfter;
            if (response.status === 401) auth.invalidateSession?.();
            throw error;
          }
          const dailyCandles = parseHistoricalCandles(result);
          const candles = timeframe === "1w" ? aggregateWeeklyCandles(dailyCandles) : dailyCandles;
          cache.set(cacheKey, { candles, createdAt: now() });
          return candles;
        } catch (error) {
          lastError = error;
          const retryable = error.status === 429 || error.status >= 500 || error.retryable === true;
          if (!retryable || attempt === maxRetries) break;
          const retryAfter = Number(error.retryAfter);
          const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30_000)
            : Math.min(500 * (2 ** attempt), 5000);
          await (sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(delay);
        }
      }
      throw lastError;
    })();
    pending.set(cacheKey, request);
    try {
      return await request;
    } finally {
      pending.delete(cacheKey);
    }
  }

  function getStatus() {
    return { connected: false, lastUpdate: null, cacheEntries: cache.size };
  }

  return { getCandles, getMarketQuotes, getOptionChain, getProviderGreeks, getStatus, instruments };
}

export {
  CACHE_TTL_MS,
  INTERVALS,
  MAX_QUOTE_TOKENS,
  aggregateWeeklyCandles,
  createAngelOneAdapter,
  formatGreekExpiry,
  formatSmartApiDate,
  normalizeDateRange,
  normalizeInterval,
  parseHistoricalCandles,
  parseOptionGreekRows,
};
