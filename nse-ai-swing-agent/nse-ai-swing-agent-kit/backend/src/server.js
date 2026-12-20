import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { createServer } from "node:http";
import { analyzeCandles } from "./analysis.js";
import { getCandles } from "./marketData.js";
import {
  getAngelOneServicesIfConfigured,
  getConfiguredProvider,
  getMarketDataStatus,
  setAngelOneStream,
  setFyersStream,
} from "./marketData.js";
import { AngelOneStream } from "./angelOneStream.js";
import { FyersStream } from "./fyersStream.js";
import { validateAuthProtectionKey } from "./smartApiAuth.js";
import { MAX_SYMBOLS, rankBreakouts, rankResults, scanSymbols } from "./scanner.js";
import {
  analyzeStrategy,
  recommendOptions,
  selectAtmAlternatives,
} from "./optionsIntelligence.js";
import { analyzeUnderlyingTimeframes } from "./optionsMarketAnalysis.js";
import { ScanScheduler } from "./scanScheduler.js";

const app = express();
const port = Number(process.env.PORT || 5000);
const host = process.env.HOST || (process.env.MARKET_DATA_PROVIDER?.trim() === "fyers" ? "127.0.0.1" : undefined);
const server = createServer(app);
const sseClients = new Set();
function readPercentSetting(name, fallback, maximum) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > maximum) {
    throw new TypeError(`${name} must be between 0 and ${maximum}.`);
  }
  return value;
}

const defaultCapital = Number(process.env.DEFAULT_CAPITAL ?? 50000);
if (!Number.isFinite(defaultCapital) || defaultCapital <= 0) {
  throw new TypeError("DEFAULT_CAPITAL must be a positive finite number.");
}
const defaultRiskPercent = readPercentSetting("DEFAULT_RISK_PERCENT", 0.5, 100);
if (defaultRiskPercent === 0) throw new TypeError("DEFAULT_RISK_PERCENT must be greater than 0.");
const defaultTransactionCostPercent = readPercentSetting("TRANSACTION_COST_PERCENT", 0.05, 5);
const defaultSlippagePercent = readPercentSetting("SLIPPAGE_PERCENT", 0.05, 5);
const optionsRiskFreeRate = Number(process.env.OPTIONS_RISK_FREE_RATE ?? 0.06);
const optionsDividendYield = Number(process.env.OPTIONS_DIVIDEND_YIELD ?? 0);
if (!Number.isFinite(optionsRiskFreeRate) || optionsRiskFreeRate < -0.5 || optionsRiskFreeRate > 1) {
  throw new TypeError("OPTIONS_RISK_FREE_RATE must be between -0.5 and 1.");
}
if (!Number.isFinite(optionsDividendYield) || optionsDividendYield < -0.5 || optionsDividendYield > 1) {
  throw new TypeError("OPTIONS_DIVIDEND_YIELD must be between -0.5 and 1.");
}

const indicatorNames = [
  "VWAP", "RSI14", "MACD12-26-9", "SMA20/50/100/200", "EMA9/21/50/200",
  "ATR14", "Bollinger20,2", "ADX14", "+DI", "-DI", "Supertrend10,3",
  "Stochastic14,3", "VolumeSMA20", "Previous-session pivots",
];

app.use(helmet());
app.use(cors({
  origin: process.env.FRONTEND_ORIGIN?.split(",") || "http://localhost:5173",
}));
app.use(express.json({ limit: "1mb" }));

function validateAnalysisRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new TypeError("Request body must be a JSON object.");
  }
  const numericFields = ["capital", "riskPercent", "transactionCostPercent", "slippagePercent"];
  for (const field of numericFields) {
    if (body[field] !== undefined && (typeof body[field] !== "number" || !Number.isFinite(body[field]))) {
      throw new TypeError(`${field} must be a finite JSON number.`);
    }
  }
}

function authProtection(req, res, next) {
  const expected = process.env.AUTH_ENDPOINT_SECRET;
  if (!validateAuthProtectionKey(expected, req.get("x-auth-protection-key"))) {
    return res.status(401).json({ error: "Authentication endpoint is protected." });
  }
  return next();
}

function emptyAuthBody(req, res, next) {
  if (req.body !== undefined && (
    !req.body
    || typeof req.body !== "object"
    || Array.isArray(req.body)
    || Object.keys(req.body).length > 0
  )) {
    return res.status(400).json({ error: "Authentication request body must be empty." });
  }
  return next();
}

function createRequestLimiter({ maximum, windowMs }) {
  const requests = new Map();
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    const recent = (requests.get(key) || []).filter((timestamp) => now - timestamp < windowMs);
    if (recent.length >= maximum) {
      res.set("Retry-After", String(Math.ceil((recent[0] + windowMs - now) / 1000)));
      return res.status(429).json({ error: "Too many requests. Try again later." });
    }
    recent.push(now);
    requests.set(key, recent);
    return next();
  };
}

const authRateLimit = createRequestLimiter({ maximum: 3, windowMs: 60_000 });
const scanRateLimit = createRequestLimiter({ maximum: 5, windowMs: 60_000 });
const optionsRateLimit = createRequestLimiter({ maximum: 10, windowMs: 60_000 });
let scheduler;

function broadcast(event, payload) {
  const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    if (!client.writableEnded) client.write(message);
  }
}

function attachStreamIfReady() {
  const services = getConfiguredProvider();
  if (!services?.auth || !services.instruments || !services.auth.getStatus().authenticated) return null;
  if (!services.stream) {
    const stream = services.name === "fyers"
      ? new FyersStream({ auth: services.auth })
      : new AngelOneStream({ auth: services.auth, instruments: services.instruments });
    stream.on("tick", (tick) => broadcast("tick", tick));
    stream.on("status", (status) => broadcast("status", status));
    stream.on("session-expired", () => broadcast("status", { connected: false, status: "session-expired" }));
    stream.on("stream-error", () => console.error("Angel One market stream error; check provider connection status."));
    if (services.name === "fyers") setFyersStream(stream);
    else setAngelOneStream(stream);
    try { stream.start?.(); } catch (error) {
      if (services.name === "fyers") setFyersStream(null);
      else setAngelOneStream(null);
      throw error;
    }
    return stream;
  }
  return services.stream;
}

async function optionsRequestServices(res) {
  const marketData = getMarketDataStatus();
  if (!marketData.authenticated) {
    res.status(503).json({ error: "Options data is unavailable for the selected provider or session.", available: false });
    return null;
  }
  const services = getAngelOneServicesIfConfigured();
  if (!services?.adapter || !services.instruments) {
    res.status(503).json({ error: "No authorised options market-data provider is configured.", available: false });
    return null;
  }
  return services;
}

app.get("/api/health", (_, res) => {
  const marketData = getMarketDataStatus();
  res.json({
    ok: true,
    service: "nse-swing-agent-api",
    marketData: marketData.provider,
    scannerEnabled: marketData.configured,
    marketDataStatus: marketData.websocket,
    authenticated: marketData.authenticated,
    lastDataUpdate: marketData.lastUpdate,
    lastSuccessfulRequestAt: marketData.lastSuccessfulRequestAt,
    providerError: marketData.error,
    scheduler: scheduler?.getStatus(),
    manualExecution: true,
  });
});

app.get("/api/scheduler/status", (_, res) => res.json(scheduler?.getStatus() || { enabled: false }));

app.get("/api/config", (_, res) => {
  const marketData = getMarketDataStatus();
  res.json({
    manualExecution: true,
    scannerEnabled: marketData.configured,
    marketDataProvider: marketData.provider,
    marketDataStatus: marketData.websocket,
    authenticated: marketData.authenticated,
    maxSymbols: MAX_SYMBOLS,
    defaultCapital,
    defaultRiskPercent,
    transactionCostPercent: defaultTransactionCostPercent,
    slippagePercent: defaultSlippagePercent,
    indicators: indicatorNames,
    optionsEnabled: marketData.configured && marketData.provider === "angelone",
    options: {
      riskFreeRate: optionsRiskFreeRate,
      dividendYield: optionsDividendYield,
      execution: "paper-analysis-only",
    },
  });
});

app.get("/api/options/status", async (_, res) => {
  if (getMarketDataStatus().provider === "fyers") {
    const services = getConfiguredProvider();
    try {
      const underlyings = await services?.instruments?.getOptionUnderlyings();
      return res.json({
        configured: Boolean(services?.adapter),
        authenticated: Boolean(services?.auth?.getStatus().authenticated),
        available: Boolean(underlyings?.length && services?.auth?.getStatus().authenticated),
        underlyings: underlyings || [],
        reason: underlyings?.length
          ? services.auth.getStatus().authenticated ? null : "Authenticate FYERS before requesting option quotes."
          : "No supported index options are confirmed in the current FYERS exchange masters.",
        greeks: "FYERS option-chain endpoint provides Delta, Gamma, Theta, Vega and IV when returned.",
        websocket: "FYERS Data Socket for streaming equity/option symbols; account entitlement is unverified.",
      });
    } catch (error) {
      return res.status(503).json({ available: false, error: error.message });
    }
  }
  const services = getAngelOneServicesIfConfigured();
  const authenticated = Boolean(services?.auth?.getStatus().authenticated);
  if (!services?.instruments || !authenticated) {
    return res.json({
      configured: Boolean(services?.adapter),
      authenticated,
      available: false,
      reason: services?.instruments ? "Authenticate the Angel One backend session to inspect F&O instruments." : "Angel One market-data provider is not configured.",
      capabilities: {
        instrumentMaster: "Unavailable until provider is configured",
        optionQuotes: "Documented SmartAPI FULL quote endpoint; account permission not verified",
        optionGreeks: "Documented for NSE; account permission and response not verified",
        historicalCandles: "Existing SmartAPI implementation; F&O entitlement not verified",
        websocket: "Existing SmartAPI WebSocket; segment entitlement not verified",
        orderPlacement: "Disabled",
      },
    });
  }
  try {
    const underlyings = await services.instruments.getOptionUnderlyings();
    return res.json({
      configured: true,
      authenticated: true,
      available: underlyings.length > 0,
      underlyings,
      capabilities: {
        instrumentMaster: "Loaded from Angel One published instrument master",
        optionQuotes: "Documented SmartAPI FULL quote endpoint; account permission verified only on successful quote",
        optionGreeks: "Documented by Angel One for NSE; endpoint access checked per chain request",
        historicalCandles: "Documented endpoint; F&O segment access not yet verified",
        websocket: "Existing SmartAPI WebSocket integration; NFO/BFO subscription access checked on connection",
        orderPlacement: "Disabled",
      },
      assumptions: { riskFreeRate: optionsRiskFreeRate, dividendYield: optionsDividendYield },
    });
  } catch (error) {
    return res.status(error.status || 503).json({ available: false, error: error.message });
  }
});

app.get("/api/options/underlyings", optionsRateLimit, async (_, res) => {
  const provider = getConfiguredProvider();
  if (provider?.name === "fyers") {
    if (!provider.auth?.getStatus().authenticated) {
      return res.status(503).json({ error: "Authenticate FYERS before inspecting option-chain availability.", available: false });
    }
    try { return res.json({ underlyings: await provider.instruments.getOptionUnderlyings() }); }
    catch (error) { return res.status(503).json({ error: error.message, available: false }); }
  }
  const services = await optionsRequestServices(res);
  if (!services) return;
  try {
    const underlyings = await services.instruments.getOptionUnderlyings();
    return res.json({ underlyings, generatedAt: new Date().toISOString() });
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.message, available: false });
  }
});

app.post("/api/options/chain", optionsRateLimit, async (req, res) => {
  const provider = getConfiguredProvider();
  if (provider?.name === "fyers") {
    if (!provider.auth?.getStatus().authenticated) {
      return res.status(503).json({ error: "Authenticate FYERS before requesting an option chain.", available: false });
    }
    const { underlying, expiry, strikeCount = 10 } = req.body || {};
    if (typeof underlying !== "string" || (expiry !== undefined && typeof expiry !== "string")
      || !Number.isInteger(strikeCount) || strikeCount < 1 || strikeCount > 50) {
      return res.status(400).json({ error: "Provide NIFTY, BANKNIFTY or listed SENSEX, optional expiry, and 1-50 strikes." });
    }
    try {
      const chain = await provider.adapter.getOptionChain(underlying, expiry || null, strikeCount);
      let websocket = { available: false, reason: "FYERS Data Socket is unavailable." };
      const stream = attachStreamIfReady();
      if (stream) {
        try {
          await stream.setSubscriptions(chain.contracts.slice()
            .sort((left, right) => Math.abs(left.strike - chain.spot) - Math.abs(right.strike - chain.spot))
            .slice(0, 100).map(({ symbol }) => symbol));
          websocket = { available: true, status: stream.getStatus() };
        } catch (error) { websocket = { available: false, reason: error.message }; }
      }
      return res.json({ ...chain, websocket, manualExecution: true });
    } catch (error) {
      return res.status(error.status || (error instanceof TypeError ? 400 : 502))
        .json({ available: false, error: error.message });
    }
  }
  const services = await optionsRequestServices(res);
  if (!services) return;
  const { underlying, exchange, expiry, minVolume = 1, minOpenInterest = 0, maxSpreadPercent = 5 } = req.body || {};
  if (
    typeof underlying !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9.&_-]{0,29}$/.test(underlying)
    || (exchange !== undefined && !["NFO", "BFO"].includes(exchange))
    || (expiry !== undefined && (typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)))
    || ![minVolume, minOpenInterest, maxSpreadPercent].every((value) => typeof value === "number" && Number.isFinite(value))
    || minVolume < 0 || minOpenInterest < 0 || maxSpreadPercent <= 0 || maxSpreadPercent > 100
  ) {
    return res.status(400).json({ error: "Provide a valid underlying, exchange, expiry and liquidity filters." });
  }
  try {
    const choices = await services.instruments.getOptionUnderlyings();
    const selected = choices.find((item) => item.symbol === underlying.toUpperCase()
      && (!exchange || item.exchange === exchange));
    if (!selected) return res.status(404).json({ error: "Underlying or exchange is not listed in the current option instrument master." });
    const chain = await services.adapter.getOptionChain(selected.symbol, selected.exchange, expiry, {
      rate: optionsRiskFreeRate,
      dividend: optionsDividendYield,
    });
    const alternatives = chain.spot === null || chain.spotStale
      ? { atmStrike: null, contracts: [] }
      : selectAtmAlternatives(chain.contracts, chain.spot);
    const recommendations = chain.spot === null || chain.spotStale
      ? { CE: [], PE: [], unavailableReason: "A fresh underlying spot quote is required." }
      : recommendOptions(chain.contracts, chain.spot, { minVolume, minOpenInterest, maxSpreadPercent });
    const timeframes = await analyzeUnderlyingTimeframes(selected.symbol, {
      fetchCandles: getCandles,
      exchange: selected.exchange === "BFO" ? "BSE" : "NSE",
    });
    let websocket = { available: false, reason: "WebSocket stream is not authenticated." };
    const stream = attachStreamIfReady();
    if (stream && alternatives.contracts.length) {
      try {
        await stream.setOptionSubscriptions(alternatives.contracts);
        websocket = { available: true, status: stream.getStatus() };
      } catch (error) {
        websocket = { available: false, reason: error.message };
      }
    }
    return res.json({
      ...chain,
      atm: alternatives,
      recommendations,
      websocket,
      filters: { minVolume, minOpenInterest, maxSpreadPercent },
      underlyingAnalysis: timeframes,
    });
  } catch (error) {
    return res.status(error.status || (error instanceof TypeError ? 400 : 502))
      .json({ available: false, error: error.message });
  }
});

app.post("/api/options/strategy", optionsRateLimit, async (req, res) => {
  if (getMarketDataStatus().provider === "fyers") {
    return res.status(503).json({ available: false, error: "FYERS strategy payoff integration is unavailable; no strategy data is fabricated." });
  }
  const services = await optionsRequestServices(res);
  if (!services) return;
  const { underlying, exchange, expiry, strategy } = req.body || {};
  if (
    typeof underlying !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9.&_-]{0,29}$/.test(underlying)
    || !["NFO", "BFO"].includes(exchange)
    || typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)
    || typeof strategy !== "string"
  ) return res.status(400).json({ error: "Provide a valid underlying, exchange, expiry and paper strategy." });
  try {
    const selected = (await services.instruments.getOptionUnderlyings()).find((item) => (
      item.symbol === underlying.toUpperCase() && item.exchange === exchange
    ));
    if (!selected) return res.status(404).json({ error: "Underlying is not present in the current option instrument master." });
    const chain = await services.adapter.getOptionChain(selected.symbol, selected.exchange, expiry, {
      rate: optionsRiskFreeRate,
      dividend: optionsDividendYield,
    });
    const result = chain.spot === null || chain.spotStale
      ? { available: false, strategy, unavailableReason: "A fresh underlying spot quote is required." }
      : analyzeStrategy(strategy, chain.contracts, chain.spot);
    return res.json({
      ...result,
      underlying: selected,
      generatedAt: chain.generatedAt,
      marketDataTimestamp: chain.marketDataTimestamp,
      manualExecution: true,
    });
  } catch (error) {
    return res.status(error.status || (error instanceof TypeError ? 400 : 502))
      .json({ available: false, error: error.message });
  }
});

app.post("/api/analyze", (req, res) => {
  try {
    validateAnalysisRequest(req.body);
    const {
      candles,
      capital = defaultCapital,
      riskPercent = defaultRiskPercent,
      timeframe = "1day",
      transactionCostPercent = defaultTransactionCostPercent,
      slippagePercent = defaultSlippagePercent,
    } = req.body || {};
    res.json(analyzeCandles(candles, {
      capital: Number(capital),
      riskPercent: Number(riskPercent),
      timeframe,
      transactionCostPercent,
      slippagePercent,
    }));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/auth/login", authRateLimit, emptyAuthBody, authProtection, async (_, res) => {
  const services = getAngelOneServicesIfConfigured();
  if (!services?.auth) return res.status(503).json({ error: "Angel One backend credentials are not configured." });
  try {
    services.stream?.stop();
    setAngelOneStream(null);
    const status = await services.auth.login();
    const stream = attachStreamIfReady();
    return res.json({ authenticated: status.authenticated, expiresAt: status.expiresAt, websocket: stream?.getStatus() });
  } catch (error) {
    return res.status(error.status || 502).json({ error: error.message });
  }
});

app.post("/api/auth/fyers/start", authRateLimit, emptyAuthBody, authProtection, (_, res) => {
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.auth) {
    return res.status(503).json({ error: services?.error || "FYERS is not configured as the active provider." });
  }
  res.set("Cache-Control", "no-store");
  return res.json({ authorizationUrl: services.auth.authorizationUrl() });
});

app.get("/api/auth/fyers/callback", authRateLimit, async (req, res) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.auth) return res.status(503).send("FYERS is not configured.");
  try {
    await services.auth.complete({ state: req.query.state, code: req.query.auth_code });
    return res.type("text").send("FYERS authentication completed. Return to the app and refresh its status.");
  } catch (error) {
    return res.status(error.status || 502).type("text").send(error.message);
  }
});

app.post("/api/auth/fyers/logout", authRateLimit, emptyAuthBody, authProtection, (_, res) => {
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.auth) return res.status(503).json({ error: "FYERS is not configured." });
  services.auth.logout();
  return res.json({ loggedOut: true });
});

app.get("/api/market/instruments", authProtection, async (req, res) => {
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.instruments) return res.status(503).json({ error: "FYERS instrument search is unavailable." });
  try { return res.json({ instruments: await services.instruments.search(req.query.q) }); }
  catch (error) { return res.status(error.status || (error instanceof TypeError ? 400 : 502)).json({ error: error.message }); }
});

app.get("/api/market/quotes", authProtection, async (req, res) => {
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.adapter) return res.status(503).json({ error: "FYERS quotes are unavailable." });
  try {
    if (typeof req.query.symbols !== "string") throw new TypeError("Provide comma-separated symbols.");
    return res.json({ quotes: await services.adapter.getQuotes(req.query.symbols.split(",")) });
  } catch (error) { return res.status(error.status || (error instanceof TypeError ? 400 : 502)).json({ error: error.message }); }
});

app.get("/api/market/depth", authProtection, async (req, res) => {
  const services = getConfiguredProvider();
  if (services?.name !== "fyers" || !services.adapter) return res.status(503).json({ error: "FYERS market depth is unavailable." });
  try {
    if (typeof req.query.symbol !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.&_-]{0,29}$/.test(req.query.symbol)) {
      throw new TypeError("Provide one valid NSE equity symbol.");
    }
    return res.json(await services.adapter.getDepth(req.query.symbol));
  } catch (error) { return res.status(error.status || (error instanceof TypeError ? 400 : 502)).json({ error: error.message }); }
});

app.post("/api/auth/logout", authRateLimit, emptyAuthBody, authProtection, async (_, res) => {
  const services = getAngelOneServicesIfConfigured();
  if (!services?.auth) return res.status(503).json({ error: "Angel One backend credentials are not configured." });
  services.stream?.stop();
  setAngelOneStream(null);
  try {
    await services.auth.logout();
    return res.json({ loggedOut: true });
  } catch (error) {
    return res.status(error.status || 502).json({ error: error.message });
  }
});

app.post("/api/scan", scanRateLimit, async (req, res) => {
  const marketData = getMarketDataStatus();
  if (!marketData.configured) {
    return res.status(503).json({
      error: "No authorised market-data adapter is configured. Live scanning is disabled.",
      scannerEnabled: false,
    });
  }

  try {
    validateAnalysisRequest(req.body);
    const {
      symbols: requestedSymbols,
      timeframe = "1day",
      capital = defaultCapital,
      riskPercent = defaultRiskPercent,
      transactionCostPercent = defaultTransactionCostPercent,
      slippagePercent = defaultSlippagePercent,
    } = req.body || {};
    const services = getConfiguredProvider();
    const symbols = requestedSymbols ?? (services.name === "fyers"
      ? await services.adapter.getLiquidEquitySymbols(MAX_SYMBOLS)
      : await services.instruments.getEquitySymbols(MAX_SYMBOLS));
    if (!requestedSymbols && symbols.length < MAX_SYMBOLS) {
      return res.status(503).json({ error: `Only ${symbols.length} verified scan symbols are available; at least ${MAX_SYMBOLS} are required.` });
    }
    let results = await scanSymbols({
      symbols,
      timeframe,
      capital: Number(capital),
      riskPercent: Number(riskPercent),
      transactionCostPercent,
      slippagePercent,
    });
    if (services.name === "fyers") {
      results = await Promise.all(results.map(async (result) => {
        try {
          const instrument = await services.instruments.get(result.symbol);
          return { ...result, companyName: instrument.name };
        } catch { return result; }
      }));
    }
    const topFive = rankResults(results, 5);
    const breakoutCandidates = rankBreakouts(results);
    const stream = attachStreamIfReady();
    if (stream) {
      const subscriptions = services.name === "fyers"
        ? await Promise.all(topFive.map(async ({ symbol }) => (await services.instruments.get(symbol)).ticker))
        : topFive.map(({ symbol }) => symbol);
      await stream.setSubscriptions(subscriptions);
    }
    return res.json({
      timeframe,
      results,
      topFive,
      breakoutCandidates,
      topFiveBreakouts: breakoutCandidates.slice(0, 5),
      symbolsScanned: results.length,
      liquidityRanked: services.name === "fyers" && !requestedSymbols,
      rankingBasis: services.name === "fyers" && !requestedSymbols
        ? "Fresh FYERS quote volume; quotes with missing or older-than-five-minute timestamps excluded."
        : "Existing provider symbol order.",
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.get("/api/market/candles", async (req, res) => {
  const { symbol, timeframe = "1day", from, to } = req.query;
  if (
    typeof symbol !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9.&_-]{0,29}$/.test(symbol)
    || (from !== undefined && (typeof from !== "string" || !Number.isFinite(Date.parse(from))))
    || (to !== undefined && (typeof to !== "string" || !Number.isFinite(Date.parse(to))))
  ) {
    return res.status(400).json({ error: "Provide a valid NSE symbol and optional valid from/to dates." });
  }
  try {
    const candles = await getCandles(symbol, timeframe, { from, to });
    return res.json({ symbol: symbol.toUpperCase(), timeframe, candles });
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
});

app.get("/api/market-stream", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  sseClients.add(res);
  res.write(`event: status\ndata: ${JSON.stringify(getMarketDataStatus().websocket)}\n\n`);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": heartbeat\n\n");
  }, 20_000);
  heartbeat.unref();
  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

app.use((error, _, res, __) => {
  res.status(error.status || 500).json({ error: error.message || "Internal server error" });
});

function startScheduledScanner() {
  scheduler = new ScanScheduler({
    run: async (kind) => {
      const services = getConfiguredProvider();
      if (!services?.adapter || !services.auth?.getStatus().authenticated) {
        return { skipped: true, reason: "Selected market-data provider is not authenticated." };
      }
      const timeframe = kind === "daily" ? "1day" : "1h";
      const symbols = services.name === "fyers"
        ? await services.adapter.getLiquidEquitySymbols(MAX_SYMBOLS)
        : await services.instruments.getEquitySymbols(MAX_SYMBOLS);
      if (symbols.length < MAX_SYMBOLS) {
        throw new Error("The provider instrument master returned fewer than 100 scan symbols.");
      }
      const results = await scanSymbols({ symbols, timeframe });
      const summary = {
        kind,
        timeframe,
        symbolsScanned: results.length,
        failedSymbols: results.filter(({ error }) => error).length,
        topFive: rankResults(results, 5).map(({ symbol, score }) => ({ symbol, score })),
        breakouts: rankBreakouts(results).slice(0, 5).map(({ symbol, breakout }) => ({ symbol, direction: breakout.direction })),
      };
      broadcast("scheduled-scan", summary);
      return summary;
    },
  });
  scheduler.on("scan-error", () => console.error("Scheduled market scan failed; inspect provider status and market data."));
  scheduler.start();
}

startScheduledScanner();
server.listen(port, host, () => console.log(`NSE Swing Agent API listening on ${port}`));
