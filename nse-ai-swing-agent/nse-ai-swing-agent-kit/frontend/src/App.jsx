import React, { useEffect, useState } from "react";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";
const names = [
  "VWAP", "RSI 14", "MACD 12/26/9", "SMA 20 / 50 / 100 / 200",
  "EMA 9 / 21 / 50 / 200", "ATR 14", "Bollinger Bands", "ADX / +DI / -DI",
  "Supertrend", "Stochastic", "Volume SMA 20", "Pivot levels",
];

function val(value) {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "—"
    : Number(value).toFixed(2);
}

function App() {
  const [health, setHealth] = useState("Checking API…");
  const [scannerEnabled, setScannerEnabled] = useState(false);
  const [provider, setProvider] = useState("unconfigured");
  const [marketStatus, setMarketStatus] = useState("disconnected");
  const [lastUpdate, setLastUpdate] = useState(null);
  const [livePrices, setLivePrices] = useState({});
  const [symbol, setSymbol] = useState("");
  const [capital, setCapital] = useState("50000");
  const [risk, setRisk] = useState("0.5");
  const [transactionCosts, setTransactionCosts] = useState("0.05");
  const [slippage, setSlippage] = useState("0.05");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    fetch(`${API}/api/health`)
      .then(async (response) => {
        if (!response.ok) throw new Error("API not reachable");
        return response.json();
      })
      .then((status) => {
        if (!active) return;
        const enabled = status.scannerEnabled === true;
        setScannerEnabled(enabled);
        setProvider(status.marketData || "unconfigured");
        setMarketStatus(status.marketDataStatus?.status || "disconnected");
        setLastUpdate(status.lastDataUpdate || null);
        setHealth("API online");
        fetch(`${API}/api/config`)
          .then((response) => {
            if (!response.ok) throw new Error("Unable to load scanner configuration.");
            return response.json();
          })
          .then((config) => {
            if (!active) return;
            setCapital(String(config.defaultCapital ?? 50000));
            setRisk(String(config.defaultRiskPercent ?? 0.5));
            setTransactionCosts(String(config.transactionCostPercent ?? 0.05));
            setSlippage(String(config.slippagePercent ?? 0.05));
          })
          .catch(() => {
            if (active) setHealth("API online · config unavailable");
          });
      })
      .catch(() => {
        if (!active) return;
        setScannerEnabled(false);
        setHealth("API not reachable");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const stream = new EventSource(`${API}/api/market-stream`);
    stream.addEventListener("status", (event) => {
      try {
        const status = JSON.parse(event.data);
        setMarketStatus(status.status || (status.connected ? "connected" : "disconnected"));
        if (status.lastUpdate) setLastUpdate(status.lastUpdate);
      } catch {
        setMarketStatus("unavailable");
      }
    });
    stream.addEventListener("tick", (event) => {
      try {
        const tick = JSON.parse(event.data);
        setLivePrices((current) => ({ ...current, [tick.symbol]: tick }));
        setLastUpdate(tick.time);
      } catch {
        setMarketStatus("unavailable");
      }
    });
    stream.onerror = () => setMarketStatus("reconnecting");
    return () => stream.close();
  }, []);

  async function scan() {
    setError("");
    setResult(null);
    try {
      const requestedSymbols = symbol.split(",").map((item) => item.trim()).filter(Boolean);
      const response = await fetch(`${API}/api/scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbols: requestedSymbols.length ? requestedSymbols : undefined,
          capital: Number(capital),
          riskPercent: Number(risk),
          transactionCostPercent: Number(transactionCosts),
          slippagePercent: Number(slippage),
          timeframe: "1day",
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Scan failed");
      setResult(body);
    } catch (scanError) {
      setError(scanError.message);
    }
  }

  return (
    <main className="shell">
      <header>
        <div className="brand">
          <span className="logo" aria-hidden="true">N</span>
          <div>
            <h1>NSE Swing Agent</h1>
            <small>Technical research · Manual execution</small>
          </div>
        </div>
        <div className="connection-status" role="status">
          <span>{health}</span>
          <span>{provider} · {scannerEnabled ? "authenticated" : "not authenticated"} · {marketStatus}</span>
        </div>
      </header>

      <section className="hero">
        <p className="eyebrow">MOBILE RESEARCH WORKSPACE</p>
        <h2>Scan smarter.<br />Research with a plan.</h2>
        <p>Technical confluence, risk sizing and structured levels — without automatic order placement.</p>
      </section>

      <section className="panel" aria-labelledby="scanner-title">
        <div className="section-head">
          <h3 id="scanner-title">Daily stock scanner</h3>
          <span className="tag">NSE · Swing</span>
        </div>
        <label>
          Symbols (comma separated; blank scans 100 NSE equities)
          <input
            value={symbol}
            onChange={(event) => setSymbol(event.target.value)}
            placeholder="RELIANCE, TCS, INFY"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck="false"
          />
        </label>
        <div className="two">
          <label>
            Capital (₹)
            <input
              inputMode="decimal"
              value={capital}
              onChange={(event) => setCapital(event.target.value)}
            />
          </label>
          <label>
            Risk per trade (%)
            <input
              inputMode="decimal"
              value={risk}
              onChange={(event) => setRisk(event.target.value)}
            />
          </label>
        </div>
        <div className="two">
          <label>
            Est. transaction costs (%)
            <input
              inputMode="decimal"
              value={transactionCosts}
              onChange={(event) => setTransactionCosts(event.target.value)}
            />
          </label>
          <label>
            Est. slippage (%)
            <input
              inputMode="decimal"
              value={slippage}
              onChange={(event) => setSlippage(event.target.value)}
            />
          </label>
        </div>
        <button type="button" onClick={scan} disabled={!scannerEnabled}>
          {scannerEnabled ? "Run manual research scan" : "Live scan unavailable"}
        </button>
        <p className="hint">
          {scannerEnabled
            ? "Angel One session is authenticated. Results are research estimates only."
            : "Live scanning is disabled until an authorised market-data adapter is configured. No sample prices or fake signals are shown."}
        </p>
        {error && <div className="error" role="alert">{error}</div>}
      </section>

      {result && (
        <section className="panel data-meta" aria-live="polite">
          <b>{result.symbolsScanned} symbols scanned</b>
          <span>Last scan: {new Date(result.generatedAt).toLocaleString()}</span>
          <span>Last market update: {lastUpdate ? new Date(lastUpdate).toLocaleString() : "Not received"}</span>
        </section>
      )}

      {(result?.topFive || result?.results)?.map((row) => (
        <section className="panel" key={row.symbol}>
          <div className="section-head">
            <h3>#{row.rank || "—"} {row.symbol}</h3>
            <span className="score">AI score {row.score ?? 0}/100</span>
          </div>
          {row.error ? (
            <p className="error" role="alert">{row.error}</p>
          ) : (
            <>
              <h2 className={`trend trend-${row.trend}`}>{row.trend} trend</h2>
              <p className="current-price">
                Current price <b>₹{val(livePrices[row.symbol]?.price ?? row.price)}</b>
                {livePrices[row.symbol] && <small> · live update</small>}
              </p>
              {livePrices[row.symbol]?.ohlc && (
                <p className="live-details" aria-live="polite">
                  Live OHLC: {Object.values(livePrices[row.symbol].ohlc).map(val).join(" / ")}
                  {livePrices[row.symbol].volume !== undefined
                    ? ` · Volume ${val(livePrices[row.symbol].volume)}`
                    : ""}
                </p>
              )}
              <div className="levels">
                <div><small>Entry estimate</small><b>₹{val(row.entry)}</b></div>
                <div><small>Stop loss</small><b>₹{val(row.stopLoss)}</b></div>
                <div><small>Target 1</small><b>₹{val(row.target1)}</b></div>
                <div><small>Target 2</small><b>₹{val(row.target2)}</b></div>
                <div><small>R:R (T1 / T2)</small><b>{row.riskRewardTargets
                  ? `${val(row.riskRewardTargets.target1)} / ${val(row.riskRewardTargets.target2)}`
                  : "—"}</b></div>
                <div><small>Qty by risk cap</small><b>{row.position?.quantity ?? "—"}</b></div>
                <div><small>Est. costs</small><b>₹{val(row.position?.estimatedCosts)}</b></div>
              </div>
              <h4>Indicator readings</h4>
              <div className="indicators">
                {Object.entries(row.indicators || {}).map(([key, value]) => (
                  <div key={key}>
                    <span>{key}</span>
                    <b>{typeof value === "object" ? JSON.stringify(value) : val(value)}</b>
                  </div>
                ))}
              </div>
              <h4>Analysis notes</h4>
              <ul className="readings">
                {row.readings?.map((reading) => (
                  <li key={reading.name} className={`reading-${reading.bias}`}>
                    <b>{reading.name}:</b> {reading.explanation}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      ))}

      <section className="panel">
        <div className="section-head">
          <h3>Indicator suite</h3>
          <span className="tag">Included</span>
        </div>
        <div className="chips">{names.map((name) => <span key={name}>{name}</span>)}</div>
      </section>
      <footer>
        Rule-based technical confluence score (0–100), not a probability of profit.
        Verify market data and levels independently. Manual execution only; no order placement.
      </footer>
    </main>
  );
}

export default App;
