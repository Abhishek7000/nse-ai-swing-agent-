import React, { useEffect, useRef, useState } from "react";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";
const names = [
  "VWAP", "RSI 14", "MACD 12/26/9", "SMA 20 / 50 / 100 / 200",
  "EMA 9 / 21 / 50 / 200", "ATR 14", "Bollinger Bands", "ADX / +DI / -DI",
  "Supertrend", "Stochastic", "Volume SMA 20", "Pivot levels",
];
const tabs = [
  "Equity Breakouts", "Intraday", "Swing", "F&O Intelligence",
  "MCX Commodities", "News", "Watchlist",
];
const unavailable = {
  "MCX Commodities": "MCX account access and commodity data have not been verified or integrated.",
  News: "No authorised news or fundamentals provider is configured.",
  Watchlist: "A persistent watchlist is not implemented.",
};
const optionSections = [
  "Index Options", "Stock Options", "Option Chain", "Greeks", "ATM Finder",
  "Option Buying Scanner", "Directional Strategies", "Non-Directional Hedging",
  "Strategy Payoff Analysis",
];
const directionalStrategies = [
  ["long-call", "Long Call"], ["bull-call-spread", "Bull Call Spread"],
  ["long-put", "Long Put"], ["bear-put-spread", "Bear Put Spread"],
];
const hedgingStrategies = [
  ["long-straddle", "Long Straddle"], ["long-strangle", "Long Strangle"],
  ["iron-condor", "Iron Condor"], ["iron-butterfly", "Iron Butterfly"],
];

function val(value) {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "—"
    : Number(value).toFixed(2);
}

function OptionContractCard({ contract, tick }) {
  const tickTimestamp = tick?.time ? Date.parse(tick.time) : Number.NaN;
  const tickAge = Date.now() - tickTimestamp;
  const liveTick = Number.isFinite(tickTimestamp) && tickAge >= 0 && tickAge <= 5 * 60_000;
  return (
    <article className="option-card">
      <div className="section-head">
        <b>{contract.symbol}</b>
        <span className="tag">{contract.optionType} · {contract.moneyness || "—"}</span>
      </div>
      <span>Strike ₹{val(contract.strike)} · Lot {contract.lotSize} · {contract.expiry}</span>
      <span>LTP ₹{val(liveTick ? tick.price : contract.ltp)} {liveTick ? `· WebSocket tick ${new Date(tickTimestamp).toLocaleTimeString()}` : ""}</span>
      <span>Bid ₹{val(contract.bid)} · Ask ₹{val(contract.ask)} · Spread {val(contract.spreadPercent)}%</span>
      <span>Volume {val(contract.volume)} · OI {val(contract.openInterest)} · ΔOI {val(contract.changeInOpenInterest)}</span>
      <span>Data: {contract.timestamp ? new Date(contract.timestamp).toLocaleString() : "timestamp unavailable"} · {contract.dataStatus}</span>
      <span>
        Delta {val(contract.greeks?.delta)} · Gamma {val(contract.greeks?.gamma)}
        · Theta/day {val(contract.greeks?.thetaPerDay)} · Vega/IV point {val(contract.greeks?.vegaPerIvPoint)}
        · IV {val(contract.greeks?.ivPercent)}%
      </span>
      <small>{contract.greeks?.source || contract.greeks?.warning || "Greeks unavailable"}</small>
      {contract.confidenceScore !== undefined && (
        <>
          <strong>Heuristic score {contract.confidenceScore}/100 · not probability of profit</strong>
          <span>Entry premium ask ₹{val(contract.entryPremium)} · illustrative premium stop ₹{val(contract.stopLossPremium)} · target ₹{val(contract.targetPremium)}</span>
          <span>{contract.selectionReason}</span>
          {contract.riskWarnings?.map((warning) => <small key={warning} className="option-warning">{warning}</small>)}
        </>
      )}
      {contract.greeks?.providerGreeksRaw && (
        <small>Raw provider Greeks (not unit-normalized): {JSON.stringify(contract.greeks.providerGreeksRaw)}</small>
      )}
      {contract.stale && <strong className="option-warning">Stale quote — excluded from live recommendations.</strong>}
    </article>
  );
}

function OptionsDashboard({ api, livePrices }) {
  const [section, setSection] = useState("Index Options");
  const [underlyings, setUnderlyings] = useState([]);
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [chain, setChain] = useState(null);
  const [expiry, setExpiry] = useState("");
  const [minVolume, setMinVolume] = useState("1");
  const [minOpenInterest, setMinOpenInterest] = useState("0");
  const [maxSpreadPercent, setMaxSpreadPercent] = useState("5");
  const [strategy, setStrategy] = useState("long-call");
  const [strategyResult, setStrategyResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [providerMessage, setProviderMessage] = useState("Checking provider access…");

  useEffect(() => {
    let active = true;
    fetch(`${api}/api/options/status`)
      .then(async (response) => {
        const status = await response.json();
        if (!response.ok) throw new Error(status.error || "Options status is unavailable.");
        if (active) setProviderMessage(status.available
          ? "Instrument master loaded; live account endpoint permissions are verified per request."
          : status.reason || "Options market data is unavailable.");
      })
      .catch((statusError) => {
        if (active) setProviderMessage(statusError.message);
      });
    fetch(`${api}/api/options/underlyings`)
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "Unable to load listed F&O underlyings.");
        if (active) {
          setUnderlyings(body.underlyings || []);
          if (!selected && body.underlyings?.length) {
            const firstIndex = body.underlyings.find(({ type }) => type === "index");
            setSelected(firstIndex
              ? `${firstIndex.exchange}:${firstIndex.symbol}`
              : `${body.underlyings[0].exchange}:${body.underlyings[0].symbol}`);
          }
        }
      })
      .catch((listError) => {
        if (active) setError(listError.message);
      });
    return () => { active = false; };
  }, [api]);

  const filteredUnderlyings = underlyings.filter(({ symbol, type }) => {
    const typeMatches = section === "Index Options" ? type === "index"
      : section === "Stock Options" ? type === "stock" : true;
    return typeMatches && symbol.toLowerCase().includes(search.trim().toLowerCase());
  });
  const [selectedExchange, selectedSymbol] = selected.split(":");

  async function loadChain() {
    if (!selectedExchange || !selectedSymbol) {
      setError("Select an underlying from the current provider instrument master.");
      return;
    }
    setLoading(true);
    setError("");
    setStrategyResult(null);
    try {
      const response = await fetch(`${api}/api/options/chain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          underlying: selectedSymbol,
          exchange: selectedExchange,
          expiry: expiry || undefined,
          minVolume: Number(minVolume),
          minOpenInterest: Number(minOpenInterest),
          maxSpreadPercent: Number(maxSpreadPercent),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Option chain is unavailable.");
      setChain(body);
      setExpiry(body.expiry);
    } catch (loadError) {
      setChain(null);
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }

  async function calculateStrategy() {
    if (!chain) return;
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`${api}/api/options/strategy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          underlying: selectedSymbol,
          exchange: selectedExchange,
          expiry: chain.expiry,
          strategy,
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Strategy analysis is unavailable.");
      setStrategyResult(body);
    } catch (strategyError) {
      setStrategyResult(null);
      setError(strategyError.message);
    } finally {
      setLoading(false);
    }
  }

  const strategyChoices = section === "Directional Strategies"
    ? directionalStrategies
    : section === "Non-Directional Hedging"
      ? hedgingStrategies
      : [...directionalStrategies, ...hedgingStrategies];
  const selectedContracts = section === "Index Options" || section === "Stock Options"
    ? (chain?.contracts || []).filter(({ optionType }) => optionType === "CE" || optionType === "PE")
    : section === "Greeks"
      ? (chain?.contracts || []).filter(({ greeks }) => Number.isFinite(greeks?.delta))
      : section === "ATM Finder" ? (chain?.atm?.contracts || [])
        : (chain?.contracts || []);

  return (
    <section className="options-workspace">
      <section className="panel">
        <div className="section-head">
          <h3>F&O Intelligence · Paper analysis</h3>
          <span className="tag">No orders</span>
        </div>
        <p className="hint">{providerMessage}</p>
        <div className="option-tabs" aria-label="Options analysis tools">
          {optionSections.map((item) => (
            <button type="button" className={section === item ? "tab-active" : ""}
              key={item} onClick={() => {
                setSection(item);
                const current = underlyings.find(({ exchange, symbol }) => `${exchange}:${symbol}` === selected);
                if (
                  (item === "Index Options" && current?.type !== "index")
                  || (item === "Stock Options" && current?.type !== "stock")
                ) {
                  setSelected("");
                  setChain(null);
                  setExpiry("");
                }
                if (item === "Non-Directional Hedging") setStrategy("long-straddle");
                else if (item === "Directional Strategies") setStrategy("long-call");
                setStrategyResult(null);
              }}>{item}</button>
          ))}
        </div>
        <label>
          Search available {section === "Index Options" ? "index" : section === "Stock Options" ? "stock" : ""} underlyings
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="NIFTY, BANKNIFTY, RELIANCE…" />
        </label>
        <label>
          Underlying and exchange (from current instrument master)
          <select value={selected} onChange={(event) => {
            setSelected(event.target.value);
            setChain(null);
            setExpiry("");
            setStrategyResult(null);
          }}>
            <option value="">Select an available underlying</option>
            {filteredUnderlyings.map((item) => (
              <option key={`${item.exchange}:${item.symbol}`} value={`${item.exchange}:${item.symbol}`}>
                {item.symbol} · {item.exchange} · {item.type}
              </option>
            ))}
          </select>
        </label>
        <div className="two">
          <label>
            Expiry (actual listed contracts)
            <select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
              <option value="">Nearest listed expiry</option>
              {(chain?.expiries || []).map((date) => <option key={date} value={date}>{date}</option>)}
            </select>
          </label>
          <label>
            Maximum bid-ask spread (%)
            <input inputMode="decimal" value={maxSpreadPercent} onChange={(event) => setMaxSpreadPercent(event.target.value)} />
          </label>
        </div>
        <div className="two">
          <label>Minimum volume<input inputMode="numeric" value={minVolume} onChange={(event) => setMinVolume(event.target.value)} /></label>
          <label>Minimum OI (when provided)<input inputMode="numeric" value={minOpenInterest} onChange={(event) => setMinOpenInterest(event.target.value)} /></label>
        </div>
        <button type="button" onClick={loadChain} disabled={loading || !selected}>
          {loading ? "Loading verified provider data…" : "Load live option chain"}
        </button>
        <p className="hint">
          Live candidates require a fresh provider timestamp, positive two-sided market,
          non-zero volume and the configured spread/liquidity filters. A missing provider
          permission or missing data is reported as unavailable; no sample values are used.
        </p>
        {error && <div className="error" role="alert">{error}</div>}
      </section>

      {chain && (
        <>
          <section className="panel data-meta" aria-live="polite">
            <b>{chain.underlying.symbol} · {chain.underlying.exchange} · {chain.expiry} · lot {chain.lotSize}</b>
            <span>Spot ₹{val(chain.spot)} · {chain.spotTimestamp ? new Date(chain.spotTimestamp).toLocaleString() : "timestamp unavailable"}</span>
            <span>Data {chain.dataStatus} · latest {chain.marketDataTimestamp ? new Date(chain.marketDataTimestamp).toLocaleString() : "unavailable"}</span>
            {chain.spotStale && <strong className="option-warning">Underlying quote is stale or unavailable; live recommendations are suppressed.</strong>}
            <span>Provider Greeks: {chain.greeksStatus.available ? "returned" : `unavailable · ${chain.greeksStatus.reason}`}</span>
            <span>WebSocket: {chain.websocket?.available ? chain.websocket.status?.status || "subscribed" : chain.websocket?.reason || "unavailable"}</span>
            <span>Rate assumption {(chain.assumptions.riskFreeRate * 100).toFixed(2)}% · dividend yield {(chain.assumptions.dividendYield * 100).toFixed(2)}% (configured assumptions, not live rates/dividends).</span>
            {chain.futures && (
              <span>Nearest listed future {chain.futures.symbol} · ₹{val(chain.futures.price)} · {chain.futures.stale ? "stale/unavailable" : chain.futures.directionVsSpot} vs spot</span>
            )}
          </section>

          {section === "Option Buying Scanner" && (
            <section className="panel">
              <h3>CE and PE buying research</h3>
              <p className="hint">Score is a selection heuristic, not probability of profit. Entry uses ask; premium stop/target are illustrative 50% loss / 50% gain levels. Verify risk and execution manually.</p>
              {["CE", "PE"].map((kind) => (
                <div key={kind}>
                  <h4>{kind} · {chain.recommendations[kind].length ? "best eligible contracts" : "no eligible contract"}</h4>
                  {chain.recommendations[kind].map((contract) => (
                    <OptionContractCard key={contract.symbol} contract={contract} tick={livePrices[contract.symbol]} />
                  ))}
                  {!chain.recommendations[kind].length && <p className="hint">{chain.recommendations.unavailableReason}</p>}
                </div>
              ))}
            </section>
          )}

          {section === "ATM Finder" && (
            <section className="panel">
              <h3>Nearest listed ATM strike: ₹{val(chain.atm.atmStrike)}</h3>
              <p className="hint">Available ITM / ATM / OTM alternatives. Delta near 0.50 is preferred for long-option analysis only when market data and liquidity pass.</p>
              <div className="option-grid">{selectedContracts.map((contract) => <OptionContractCard key={contract.symbol} contract={contract} tick={livePrices[contract.symbol]} />)}</div>
            </section>
          )}

          {["Index Options", "Stock Options", "Option Chain", "Greeks"].includes(section) && (
            <section className="panel">
              <h3>{section} · {selectedContracts.length} listed contracts</h3>
              {section === "Index Options" && <p className="hint">Only index contracts present in the current provider master are shown; expiry schedule and lot size come from listed contracts. SENSEX appears only when BFO instruments are present.</p>}
              {section === "Stock Options" && <p className="hint">Underlying search is populated from eligible OPTSTK contracts in the current master.</p>}
              <div className="option-grid">
                {selectedContracts.map((contract) => <OptionContractCard key={contract.symbol} contract={contract} tick={livePrices[contract.symbol]} />)}
              </div>
            </section>
          )}

          {["Directional Strategies", "Non-Directional Hedging", "Strategy Payoff Analysis"].includes(section) && (
            <section className="panel">
              <h3>Defined paper strategy</h3>
              <label>
                Strategy
                <select value={strategy} onChange={(event) => {
                  setStrategy(event.target.value);
                  setStrategyResult(null);
                }}>
                  {strategyChoices.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                </select>
              </label>
              <button type="button" onClick={calculateStrategy} disabled={loading || chain.spotStale}>
                Calculate from current bid/ask quotes
              </button>
              {strategyResult && (strategyResult.available ? (
                <>
                  <div className="data-meta">
                    <b>{strategyResult.strategy} · {strategyResult.riskClassification}</b>
                    <span>{strategyResult.netDebit > 0
                      ? `Net debit ₹${val(strategyResult.netDebit)}`
                      : `Net credit ₹${val(strategyResult.netCredit)}`}</span>
                    <span>Maximum profit {strategyResult.maxProfitUnlimited ? "unlimited on upside" : `₹${val(strategyResult.maxProfit)}`} · maximum loss ₹{val(strategyResult.maxLoss)}</span>
                    <span>Breakeven {strategyResult.breakeven.map((point) => `₹${val(point)}`).join(" / ")}</span>
                    <span>Delta {val(strategyResult.greeks.delta)} · Gamma {val(strategyResult.greeks.gamma)} · Theta/day {val(strategyResult.greeks.thetaPerDay)} · Vega/IV point {val(strategyResult.greeks.vegaPerIvPoint)}</span>
                    <span>Average leg IV {val(strategyResult.averageIvPercent)}% · Margin: unavailable without verified broker margin data.</span>
                    <span>Volatility: {strategyResult.volatilityConsideration}</span>
                    <span>Time decay: {strategyResult.timeDecayExposure}</span>
                  </div>
                  <h4>Legs (one actual lot per leg)</h4>
                  <div className="option-grid">
                    {strategyResult.legs.map((leg) => (
                      <article className="option-card" key={`${leg.symbol}:${leg.side}`}>
                        <b>{leg.side.toUpperCase()} {leg.optionType} ₹{val(leg.strike)}</b>
                        <span>{leg.symbol} · {leg.expiry} · {leg.quantityUnits} units</span>
                        <span>Entry premium ₹{val(leg.premium)} · quote {leg.timestamp ? new Date(leg.timestamp).toLocaleString() : "unavailable"}</span>
                      </article>
                    ))}
                  </div>
                  <h4>Expiry payoff samples (₹ underlying / ₹ total P&amp;L)</h4>
                  <div className="payoff-grid">{strategyResult.expiryPayoff.map((point) => (
                    <span key={point.underlyingPrice}>₹{val(point.underlyingPrice)} / ₹{val(point.pnl)}</span>
                  ))}</div>
                  <ul className="readings">{[...strategyResult.entryConditions, ...strategyResult.adjustmentConditions, ...strategyResult.exitConditions, ...strategyResult.warnings].map((warning) => <li key={warning}>{warning}</li>)}</ul>
                </>
              ) : (
                <p className="option-warning" role="status">{strategyResult.unavailableReason || "Required live option legs are unavailable; no strategy is recommended."}</p>
              ))}
            </section>
          )}

          {chain.underlyingAnalysis && (
            <section className="panel">
              <h3>Completed-candle underlying analysis</h3>
              <div className="data-meta">
                <b>{chain.underlyingAnalysis.structure} · {chain.underlyingAnalysis.trendAlignment}</b>
                <span>Breakout confirmation {chain.underlyingAnalysis.breakoutConfirmed ? "volume-confirmed" : "not confirmed"}</span>
                <span>Support ₹{val(chain.underlyingAnalysis.support)} · Resistance ₹{val(chain.underlyingAnalysis.resistance)}</span>
                <span>Paper suitability: {chain.underlyingAnalysis.paperAnalysisSuitability}</span>
                <span>{chain.underlyingAnalysis.warning}</span>
              </div>
              <div className="option-grid">
                {chain.underlyingAnalysis.timeframes.map((item) => (
                  <article className="option-card" key={item.timeframe}>
                    <b>{item.timeframe} · {item.unavailable ? "unavailable" : item.trend}</b>
                    {item.unavailable ? <span>{item.reason}</span> : <>
                      <span>Completed {new Date(item.latestCandleTime).toLocaleString()} · ₹{val(item.price)}</span>
                      <span>Score {item.score} · breakout {item.breakout?.direction || "none"}</span>
                      <span>Volume {item.volumeConfirmed === null ? "unavailable" : item.volumeConfirmed ? "confirmed" : "not confirmed"}</span>
                      <span>Support ₹{val(item.support)} · Resistance ₹{val(item.resistance)}</span>
                      <details>
                        <summary>Indicators</summary>
                        <div className="indicators">
                          {Object.entries(item.indicators || {}).map(([name, value]) => (
                            <div key={name}>
                              <span>{name}</span>
                              <b>{value && typeof value === "object" ? JSON.stringify(value) : val(value)}</b>
                            </div>
                          ))}
                        </div>
                      </details>
                    </>}
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}
      <footer>
        Paper research only. Greeks are estimates; provider Greek scaling is unspecified in endpoint documentation.
        IV uses actual quotes when available. Rate/dividend assumptions are configurable and are not live financial inputs.
      </footer>
    </section>
  );
}

function FyersOptionsDashboard({ api, livePrices }) {
  const [underlyings, setUnderlyings] = useState([]);
  const [selected, setSelected] = useState("");
  const [expiry, setExpiry] = useState("");
  const [chain, setChain] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    fetch(`${api}/api/options/status`)
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "FYERS options are unavailable.");
        if (active) {
          setUnderlyings(body.underlyings || []);
          if (body.underlyings?.length) setSelected(body.underlyings[0].symbol);
          if (!body.available) setError(body.reason || "FYERS options data is unavailable.");
        }
      })
      .catch((loadError) => { if (active) setError(loadError.message); });
    return () => { active = false; };
  }, [api]);

  async function loadChain(nextExpiry = expiry) {
    if (!selected) return;
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`${api}/api/options/chain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlying: selected, expiry: nextExpiry || undefined, strikeCount: 10 }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "FYERS option chain is unavailable.");
      setChain(body);
      setExpiry(body.expiry);
    } catch (loadError) {
      setChain(null);
      setError(loadError.message);
    } finally { setLoading(false); }
  }

  const contracts = chain?.contracts || [];
  return (
    <section className="options-workspace">
      <section className="panel">
        <div className="section-head"><h3>FYERS Index Options</h3><span className="tag">Paper analysis only</span></div>
        <p className="hint">Only underlyings with current FYERS cash and derivatives master entries are shown. SENSEX is included only when BSE listing data is present.</p>
        <label>Index
          <select value={selected} onChange={(event) => { setSelected(event.target.value); setChain(null); setExpiry(""); }}>
            <option value="">Select listed index options</option>
            {underlyings.map((item) => <option key={item.symbol} value={item.symbol}>{item.symbol} · {item.exchange}</option>)}
          </select>
        </label>
        <label>Expiry from provider
          <select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
            <option value="">Nearest listed expiry</option>
            {(chain?.expiries || []).map((date) => <option value={date} key={date}>{date}</option>)}
          </select>
        </label>
        <button type="button" disabled={!selected || loading} onClick={() => loadChain()}>
          {loading ? "Loading provider chain…" : "Load FYERS option chain"}
        </button>
        {error && <div className="error" role="alert">{error}</div>}
      </section>
      {chain && (
        <section className="panel">
          <div className="section-head">
            <h3>{chain.underlying.symbol} · {chain.expiry}</h3>
            <span className="tag">ATM {chain.atmStrike === null ? "unavailable" : `₹${val(chain.atmStrike)}`}</span>
          </div>
          <p>Spot ₹{val(chain.spot)} · provider timestamp {chain.timestamp ? new Date(chain.timestamp).toLocaleString() : "not returned"} · latest quote {chain.generatedAt ? new Date(chain.generatedAt).toLocaleString() : "unavailable"}</p>
          <p className="hint">{chain.warning}</p>
          {!chain.available && <strong className="option-warning">Live chain is incomplete or quotes are stale; not a live opportunity.</strong>}
          <div className="option-grid">
            {contracts.map((contract) => {
              const tick = livePrices[contract.symbol];
              const tickAt = tick?.time ? Date.parse(tick.time) : Number.NaN;
              const freshTick = Number.isFinite(tickAt) && Date.now() - tickAt <= 5 * 60_000;
              return (
                <article className="option-card" key={contract.symbol}>
                  <div className="section-head"><b>{contract.symbol}</b><span className="tag">{contract.optionType} · {contract.moneyness || "—"}</span></div>
                  <span>Strike ₹{val(contract.strike)} · lot {contract.lotSize ?? "unavailable"}</span>
                  <span>LTP ₹{val(freshTick ? tick.price : contract.ltp)} · bid ₹{val(contract.bid)} · ask ₹{val(contract.ask)}</span>
                  <span>Volume {val(contract.volume)} · OI {val(contract.openInterest)} · ΔOI {val(contract.changeInOpenInterest)}</span>
                  <span>Provider quote: {contract.timestamp ? new Date(contract.timestamp).toLocaleString() : "timestamp unavailable"}</span>
                  <span>Delta {val(contract.greeks?.delta)} · Gamma {val(contract.greeks?.gamma)} · Theta/day {val(contract.greeks?.thetaPerDay)}</span>
                  <span>Vega/IV point {val(contract.greeks?.vegaPerIvPoint)} · IV {val(contract.greeks?.ivPercent)}%</span>
                  {!contract.greeks && <small>Provider Greeks unavailable; no model values substituted.</small>}
                  {contract.stale && <strong className="option-warning">Stale or timestamp-missing quote.</strong>}
                </article>
              );
            })}
          </div>
        </section>
      )}
      <footer>FYERS strategy payoff and automatic execution are unavailable. This view does not place orders or promise outcomes.</footer>
    </section>
  );
}

function App() {
  const [health, setHealth] = useState("Checking API…");
  const [scannerEnabled, setScannerEnabled] = useState(false);
  const [provider, setProvider] = useState("unconfigured");
  const [providerError, setProviderError] = useState("");
  const [scheduledScan, setScheduledScan] = useState(null);
  const [authKey, setAuthKey] = useState("");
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
  const [tab, setTab] = useState("Equity Breakouts");
  const [timeframe, setTimeframe] = useState("1day");
  const [scanning, setScanning] = useState(false);
  const scanId = useRef(0);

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
        setProviderError(status.providerError || "");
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
        const equitySymbol = tick.symbol?.startsWith("NSE:")
          ? tick.symbol.slice(4).replace(/-EQ$/, "") : tick.symbol;
        setLivePrices((current) => ({ ...current, [tick.symbol]: tick, [equitySymbol]: tick }));
        setLastUpdate(tick.time);
      } catch {
        setMarketStatus("unavailable");
      }
    });
    stream.addEventListener("scheduled-scan", (event) => {
      try { setScheduledScan(JSON.parse(event.data)); } catch { setScheduledScan(null); }
    });
    stream.onerror = () => setMarketStatus("reconnecting");
    return () => stream.close();
  }, []);

  async function scan() {
    const requestId = ++scanId.current;
    setScanning(true);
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
          timeframe,
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Scan failed");
      if (requestId === scanId.current) setResult(body);
    } catch (scanError) {
      if (requestId === scanId.current) setError(scanError.message);
    } finally {
      if (requestId === scanId.current) setScanning(false);
    }
  }

  async function connectFyers() {
    setError("");
    try {
      const response = await fetch(`${API}/api/auth/fyers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-auth-protection-key": authKey },
        body: "{}",
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "FYERS authentication is unavailable.");
      const target = new URL(body.authorizationUrl);
      if (target.origin !== "https://api-t1.fyers.in") throw new Error("Invalid FYERS authorization URL.");
      window.location.assign(target.href);
    } catch (authError) {
      setError(authError.message);
    }
  }

  function selectTab(next) {
    scanId.current += 1;
    setScanning(false);
    setTab(next);
    if (next === "Intraday") setTimeframe("5m");
    if (next === "Swing") setTimeframe("1day");
    setResult(null);
    setError("");
    setLivePrices({});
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
          {lastUpdate && <small>Last data: {new Date(lastUpdate).toLocaleTimeString()}</small>}
          {providerError && <small className="option-warning">{providerError}</small>}
        </div>
      </header>

      <section className="hero">
        <p className="eyebrow">MOBILE RESEARCH WORKSPACE</p>
        <h2>Scan smarter.<br />Research with a plan.</h2>
        <p>Technical confluence, risk sizing and structured levels — without automatic order placement.</p>
      </section>

      {provider === "fyers" && !scannerEnabled && (
        <section className="panel">
          <h3>Connect FYERS</h3>
          <p>Broker selection is configured on the backend. FYERS credentials and access tokens remain on the backend.</p>
          <label>Backend authentication protection key
            <input type="password" autoComplete="off" value={authKey} onChange={(event) => setAuthKey(event.target.value)} />
          </label>
          <button type="button" onClick={connectFyers}>Start FYERS login</button>
          {error && <div className="error" role="alert">{error}</div>}
          <p className="hint">After the FYERS callback succeeds, return to this app and refresh. Live data access is not yet verified.</p>
        </section>
      )}

      <nav className="tabs" aria-label="Research sections">
        {tabs.map((name) => (
          <button key={name} type="button" className={tab === name ? "tab-active" : ""}
            aria-current={tab === name ? "page" : undefined} onClick={() => selectTab(name)}>
            {name}
          </button>
        ))}
      </nav>

      {unavailable[tab] ? (
        <section className="panel" role="status">
          <h3>{tab} unavailable</h3>
          <p>{unavailable[tab]}</p>
        </section>
      ) : tab === "F&O Intelligence" ? (
        provider === "fyers"
          ? <FyersOptionsDashboard api={API} livePrices={livePrices} />
          : <OptionsDashboard api={API} livePrices={livePrices} />
      ) : (
      <>
      <section className="panel" aria-labelledby="scanner-title">
        <div className="section-head">
          <h3 id="scanner-title">{tab} stock scanner</h3>
          <span className="tag">NSE · Research</span>
        </div>
        <label>
          Candle timeframe
          <select value={timeframe} onChange={(event) => {
            scanId.current += 1;
            setScanning(false);
            setTimeframe(event.target.value);
            setResult(null);
            setLivePrices({});
          }}>
            <option value="5m">5 minutes</option>
            <option value="15m">15 minutes</option>
            <option value="1h">1 hour</option>
            <option value="1day">Daily</option>
            <option value="1w">Weekly</option>
          </select>
        </label>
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
        <button type="button" onClick={scan} disabled={!scannerEnabled || scanning}>
          {scanning ? "Scanning…" : scannerEnabled ? "Run manual research scan" : "Live scan unavailable"}
        </button>
        <p className="hint">
          {scannerEnabled
            ? `${provider} session is authenticated. Results are research estimates only.`
            : "Live scanning is disabled until an authorised market-data adapter is configured. No sample prices or fake signals are shown."}
        </p>
        {tab === "Swing" && <p className="hint">A two-week holding limit and extended-swing fundamentals are not implemented.</p>}
        {error && <div className="error" role="alert">{error}</div>}
      </section>

      {result && (
        <section className="panel data-meta" aria-live="polite">
          <b>{result.symbolsScanned} symbols attempted · {result.timeframe}</b>
          {result.liquidityRanked && <span>Liquidity-ranked by fresh quote volume</span>}
          {result.rankingBasis && <span>{result.rankingBasis}</span>}
          <span>{result.results.filter((row) => row.error).length} symbols failed</span>
          <span>Last scan: {new Date(result.generatedAt).toLocaleString()}</span>
          <span>Last market update: {lastUpdate ? new Date(lastUpdate).toLocaleString() : "Not received"}</span>
        </section>
      )}
      {scheduledScan && (
        <section className="panel data-meta" aria-live="polite">
          <b>Scheduled {scheduledScan.kind} paper scan</b>
          <span>{scheduledScan.symbolsScanned} symbols · {scheduledScan.failedSymbols} unavailable</span>
          <span>{new Date(scheduledScan.at || Date.now()).toLocaleString()}</span>
        </section>
      )}

      {result && (
        <section className="panel">
          <div className="section-head">
            <h3>Breakout candidates</h3>
            <span className="tag">Top {Math.min(5, result.breakoutCandidates.length)} highlighted</span>
          </div>
          <p className="hint">
            Latest completed candle versus the previous 20. Data may be stale;
            signals can change and are not orders. Weekly bars are aggregated from available
            daily candles. Volume-confirmed moves rank first,
            then distance beyond the level in ATRs.
          </p>
          {!result.breakoutCandidates.length && <p>No breakout candidates found in successful analyses.</p>}
          {result.breakoutCandidates.map(({ symbol: ticker, breakout, signal, price, rank }) => (
            <div className="breakout-row" key={ticker}>
              <b>#{rank} {ticker} {rank <= 5 && "· Top 5"}</b>
              <span>{breakout.direction} · candle close ₹{val(price)} · level ₹{val(breakout.level)}</span>
              <span>Signal: {signal.action} · {signal.note}</span>
              {signal.action === "BUY" && (
                <span>Entry ₹{val(signal.entry)} · Stop ₹{val(signal.stopLoss)} · Targets ₹{val(signal.target1)} / ₹{val(signal.target2)}</span>
              )}
              {signal.exitConditions?.map((exit) => (
                <span key={exit.type}>Exit: {exit.type} · {exit.condition} ₹{val(exit.price)}</span>
              ))}
              <span>Distance {val(breakout.distanceAtr)} ATR · {val(breakout.distancePercent)}%</span>
              <span>Volume {breakout.volumeConfirmed === null ? "unavailable" : breakout.volumeConfirmed ? "confirmed" : "not confirmed"}
                {breakout.volumeRatio !== null && ` · ${val(breakout.volumeRatio)}× prior average`}</span>
              <span>Candle: {new Date(breakout.candleTime).toLocaleString()}</span>
            </div>
          ))}
          {result.results.some((row) => row.error) && (
            <details>
              <summary>Show symbol errors</summary>
              {result.results.filter((row) => row.error).map((row) => (
                <p className="error" key={row.symbol}>{row.symbol}: {row.error}</p>
              ))}
            </details>
          )}
        </section>
      )}

      {result && <h3>Existing confluence Top 5</h3>}
      {(result?.topFive || result?.results)?.map((row) => (
        <section className="panel" key={row.symbol}>
          <div className="section-head">
            <h3>#{row.rank || "—"} {row.symbol}{row.companyName && ` · ${row.companyName}`}</h3>
            <span className="score">Confluence {row.score ?? 0}/100</span>
          </div>
          {row.error ? (
            <p className="error" role="alert">{row.error}</p>
          ) : (
            <>
              <h2 className={`trend trend-${row.trend}`}>{row.trend} trend</h2>
              <p className="current-price">
                {livePrices[row.symbol] ? "Provider tick" : "Scan candle close"} <b>₹{val(livePrices[row.symbol]?.price ?? row.price)}</b>
                {livePrices[row.symbol] && <small> · {new Date(livePrices[row.symbol].time).toLocaleString()}</small>}
              </p>
              {livePrices[row.symbol]?.ohlc && (
                <p className="live-details" aria-live="polite">
                  Live OHLC: {Object.values(livePrices[row.symbol].ohlc).map(val).join(" / ")}
                  {livePrices[row.symbol].volume !== undefined
                    ? ` · Volume ${val(livePrices[row.symbol].volume)}`
                    : ""}
                </p>
              )}
              <h4>Confluence trend plan (separate from breakout signal)</h4>
              <p className="hint">Breakout signal: {row.signal?.action} · {row.signal?.note}</p>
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
      </>
      )}
      <footer>
        Rule-based technical confluence score (0–100), not a probability of profit.
        Verify market data and levels independently. Manual execution only; no order placement.
      </footer>
    </main>
  );
}

export default App;
