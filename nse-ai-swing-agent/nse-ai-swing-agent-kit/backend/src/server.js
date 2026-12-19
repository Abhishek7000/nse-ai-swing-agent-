import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { analyzeCandles } from "./analysis.js";
import { getMarketDataStatus } from "./marketData.js";
import { MAX_SYMBOLS, scanSymbols } from "./scanner.js";

const app = express();
const port = Number(process.env.PORT || 5000);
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

app.get("/api/health", (_, res) => {
  const marketData = getMarketDataStatus();
  res.json({
    ok: true,
    service: "nse-swing-agent-api",
    marketData: marketData.provider,
    scannerEnabled: marketData.configured,
    manualExecution: true,
  });
});

app.get("/api/config", (_, res) => {
  const marketData = getMarketDataStatus();
  res.json({
    manualExecution: true,
    scannerEnabled: marketData.configured,
    marketDataProvider: marketData.provider,
    maxSymbols: MAX_SYMBOLS,
    indicators: indicatorNames,
  });
});

app.post("/api/analyze", (req, res) => {
  try {
    const {
      candles,
      capital = 50000,
      riskPercent = 0.5,
      timeframe = "1day",
    } = req.body || {};
    res.json(analyzeCandles(candles, {
      capital: Number(capital),
      riskPercent: Number(riskPercent),
      timeframe,
    }));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/scan", async (req, res) => {
  const marketData = getMarketDataStatus();
  if (!marketData.configured) {
    return res.status(503).json({
      error: "No authorised market-data adapter is configured. Live scanning is disabled.",
      scannerEnabled: false,
    });
  }

  try {
    const {
      symbols,
      timeframe = "1day",
      capital = 50000,
      riskPercent = 0.5,
    } = req.body || {};
    const results = await scanSymbols({
      symbols,
      timeframe,
      capital: Number(capital),
      riskPercent: Number(riskPercent),
    });
    return res.json({ timeframe, results, generatedAt: new Date().toISOString() });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.use((error, _, res, __) => {
  res.status(error.status || 500).json({ error: error.message || "Internal server error" });
});

app.listen(port, () => console.log(`NSE Swing Agent API listening on ${port}`));
