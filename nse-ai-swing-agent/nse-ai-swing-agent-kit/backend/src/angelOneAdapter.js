import { validateCandles } from "./indicators.js";
import { InstrumentMaster } from "./instrumentMaster.js";
import { createRateLimiter } from "./rateLimiter.js";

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

function createAngelOneAdapter({
  auth,
  instruments = new InstrumentMaster(),
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep,
  baseUrl = API_BASE,
  cacheTtlMs = CACHE_TTL_MS,
  rateLimit = createRateLimiter(),
  maxRetries = 2,
} = {}) {
  if (!auth || typeof auth.ensureSession !== "function") {
    throw new TypeError("Angel One adapter requires an authenticated SmartAPI session.");
  }
  const cache = new Map();
  const pending = new Map();

  async function getCandles(symbol, timeframe = "1day", options = {}) {
    const normalized = typeof symbol === "string" ? symbol.trim().toUpperCase() : "";
    const range = normalizeDateRange(timeframe, options, now());
    const cacheKey = `${normalized}:${timeframe === "1w" ? "weekly" : range.interval}:${range.from}:${range.to}`;
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.createdAt < cacheTtlMs) return cached.candles;
    if (pending.has(cacheKey)) return pending.get(cacheKey);

    const request = (async () => {
      const instrument = await instruments.get(normalized);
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
              exchange: "NSE",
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

  return { getCandles, getStatus, instruments };
}

export {
  CACHE_TTL_MS,
  INTERVALS,
  aggregateWeeklyCandles,
  createAngelOneAdapter,
  formatSmartApiDate,
  normalizeDateRange,
  normalizeInterval,
  parseHistoricalCandles,
};
