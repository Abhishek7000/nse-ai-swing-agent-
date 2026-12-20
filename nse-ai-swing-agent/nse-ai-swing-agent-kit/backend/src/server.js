import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { createServer } from "node:http";
import { analyzeCandles } from "./analysis.js";
import { getCandles } from "./marketData.js";
import {
  getAngelOneServicesIfConfigured,
  getMarketDataStatus,
  setAngelOneStream,
} from "./marketData.js";
import { AngelOneStream } from "./angelOneStream.js";
import { validateAuthProtectionKey } from "./smartApiAuth.js";
import { MAX_SYMBOLS, rankBreakouts, rankResults, scanSymbols } from "./scanner.js";

const app = express();
const port = Number(process.env.PORT || 5000);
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

function broadcast(event, payload) {
  const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    if (!client.writableEnded) client.write(message);
  }
}

function attachStreamIfReady() {
  const services = getAngelOneServicesIfConfigured();
  if (!services?.auth || !services.instruments || !services.auth.getStatus().authenticated) return null;
  if (!services.stream) {
    const stream = new AngelOneStream({ auth: services.auth, instruments: services.instruments });
    stream.on("tick", (tick) => broadcast("tick", tick));
    stream.on("status", (status) => broadcast("status", status));
    stream.on("session-expired", () => broadcast("status", { connected: false, status: "session-expired" }));
    stream.on("stream-error", (error) => console.error("Angel One market stream error:", error.message));
    setAngelOneStream(stream);
    return stream;
  }
  return services.stream;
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
    lastDataUpdate: marketData.websocket.lastUpdate,
    manualExecution: true,
  });
});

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
  });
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
    const services = getAngelOneServicesIfConfigured();
    const symbols = requestedSymbols ?? await services.instruments.getEquitySymbols(MAX_SYMBOLS);
    const results = await scanSymbols({
      symbols,
      timeframe,
      capital: Number(capital),
      riskPercent: Number(riskPercent),
      transactionCostPercent,
      slippagePercent,
    });
    const topFive = rankResults(results, 5);
    const breakoutCandidates = rankBreakouts(results);
    const stream = attachStreamIfReady();
    if (stream) await stream.setSubscriptions(topFive.map(({ symbol }) => symbol));
    return res.json({
      timeframe,
      results,
      topFive,
      breakoutCandidates,
      topFiveBreakouts: breakoutCandidates.slice(0, 5),
      symbolsScanned: results.length,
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

server.listen(port, () => console.log(`NSE Swing Agent API listening on ${port}`));
