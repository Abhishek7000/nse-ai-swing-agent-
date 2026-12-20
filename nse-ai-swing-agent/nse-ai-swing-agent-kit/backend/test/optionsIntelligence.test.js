import test from "node:test";
import assert from "node:assert/strict";
import { parseInstrumentMaster } from "../src/instrumentMaster.js";
import {
  analyzeStrategy,
  blackScholes,
  contractGreeks,
  expiryTimestamp,
  impliedVolatility,
  isTradableQuote,
  normalizeOptionQuote,
  parseMarketTimestamp,
  recommendOptions,
  selectAtmAlternatives,
} from "../src/optionsIntelligence.js";

const now = Date.UTC(2026, 0, 1, 10);
const expiry = "2026-01-29";
const quoteTime = new Date(now).toISOString();

test("instrument master maps eligible NFO/BFO options from actual contract fields", () => {
  const parsed = parseInstrumentMaster([
    { exch_seg: "NSE", instrumenttype: "EQ", symbol: "ABC-EQ", token: "1", name: "ABC" },
    { exch_seg: "NSE", instrumenttype: "AMXIDX", symbol: "NIFTY", token: "999", name: "NIFTY" },
    { exch_seg: "NFO", instrumenttype: "OPTIDX", symbol: "NIFTY29JAN2626000CE", name: "NIFTY", token: "22", expiry: "29JAN2026", strike: "2600000.000000", lotsize: "25" },
    { exch_seg: "NFO", instrumenttype: "OPTSTK", symbol: "ABC29JAN261000CE", name: "ABC", token: "23", expiry: "2026-01-29", strike: "100000.000000", lotsize: "75" },
    { exch_seg: "BFO", instrumenttype: "OPTIDX", symbol: "SENSEX29JAN2675000PE", name: "SENSEX", token: "24", expiry: "29JAN2026", strike: "7500000.000000", lotsize: "20" },
    { exch_seg: "NFO", instrumenttype: "OPTIDX", symbol: "NIFTYINVALID", name: "NIFTY", token: "25", expiry: "2026-02-31", strike: "2600000", lotsize: "25" },
    { exch_seg: "NSE", instrumenttype: "OPTIDX", symbol: "BAD", name: "NIFTY", token: "bad", expiry: "29JAN2026", strike: "2600000", lotsize: "25" },
  ]);
  assert.equal(parsed.get("ABC").token, "1");
  assert.equal(parsed.indexInstruments.get("NSE:NIFTY").token, "999");
  assert.deepEqual(parsed.optionContracts.map(({ exchange, optionType, strike, expiry: date, lotSize }) => (
    [exchange, optionType, strike, date, lotSize]
  )), [
    ["NFO", "CE", 26000, expiry, 25],
    ["NFO", "CE", 1000, expiry, 75],
    ["BFO", "PE", 75000, expiry, 20],
  ]);
  assert.deepEqual(parsed.optionUnderlyings.map(({ symbol, exchange }) => [symbol, exchange]), [
    ["NIFTY", "NFO"], ["ABC", "NFO"], ["SENSEX", "BFO"],
  ]);
});

test("quote normalization preserves missing values and rejects stale or invalid depth", () => {
  const contract = { symbol: "NIFTYCE", token: "9", optionType: "CE" };
  const normalized = normalizeOptionQuote(contract, {
    ltp: "100", tradeVolume: "50", openInterest: "200",
    depth: { buy: [{ price: "99" }], sell: [{ price: "101" }] },
    exchTradeTime: quoteTime,
  }, { now });
  assert.equal(normalized.bid, 99);
  assert.equal(normalized.ask, 101);
  assert.equal(normalized.spreadPercent, 2);
  assert.equal(normalized.stale, false);
  assert.equal(normalizeOptionQuote(contract, {}, { now }).timestamp, null);
  assert.equal(normalizeOptionQuote(contract, {
    ltp: 0, openInterest: null,
    depth: { buy: [{ price: 0 }], sell: [{ price: 1 }] },
    exchFeedTime: quoteTime,
  }, { now }).bidAskValid, false);
  assert.equal(parseMarketTimestamp("01-Jan-2026 15:30:00"), Date.parse("2026-01-01T10:00:00Z"));
});

test("Black-Scholes handles CE/PE signs, theta decay, and IV inversion", () => {
  const call = blackScholes({ spot: 100, strike: 100, timeYears: 30 / 365, volatility: 0.25, rate: 0.06, dividend: 0, optionType: "CE" });
  const put = blackScholes({ spot: 100, strike: 100, timeYears: 30 / 365, volatility: 0.25, rate: 0.06, dividend: 0, optionType: "PE" });
  assert.ok(call.delta > 0 && call.delta < 1);
  assert.ok(put.delta < 0 && put.delta > -1);
  assert.ok(call.gamma > 0 && put.gamma > 0);
  assert.ok(call.thetaPerDay < 0 && put.thetaPerDay < 0);
  assert.ok(call.vegaPerIvPoint > 0 && put.vegaPerIvPoint > 0);
  assert.ok(Math.abs((call.price - put.price) - (100 - 100 * Math.exp(-0.06 * 30 / 365))) < 0.01);
  const iv = impliedVolatility({
    premium: call.price, spot: 100, strike: 100, timeYears: 30 / 365,
    rate: 0.06, dividend: 0, optionType: "CE",
  });
  assert.ok(Math.abs(iv - 0.25) < 1e-6);
  assert.equal(impliedVolatility({
    premium: 0, spot: 100, strike: 100, timeYears: 1 / 365, optionType: "PE",
  }), null);
  assert.equal(blackScholes({
    spot: 100, strike: 100, timeYears: 0, volatility: 0.2, optionType: "PE",
  }), null);
});

test("Greeks disclose source, units, and suppress near-expiry or unavailable inputs", () => {
  const contract = {
    strike: 100, expiry, optionType: "CE", bid: 4, ask: 4.2,
    bidAskValid: true, stale: false,
  };
  const result = contractGreeks(contract, { spot: 100, now, rate: 0.06, dividend: 0 });
  assert.equal(result.source, "Black-Scholes model from live bid/ask midpoint");
  assert.ok(result.ivPercent > 0);
  const provider = contractGreeks(contract, {
    spot: 100, now, providerGreeks: {
      delta: "0.5", gamma: "0.02", theta: "-0.1", vega: "0.2", impliedVolatility: "25",
    },
  });
  assert.equal(provider.source, "Black-Scholes model using Angel One IV");
  assert.equal(provider.ivPercent, 25);
  assert.equal(provider.providerGreeksRaw.theta, -0.1);
  assert.equal(provider.providerGreeksRaw.vega, 0.2);
  assert.match(provider.providerGreeksRaw.note, /does not specify/);
  assert.equal(expiryTimestamp(expiry), Date.parse("2026-01-29T10:00:00Z"));
  const nearExpiry = contractGreeks(contract, {
    spot: 100, now: expiryTimestamp(expiry) - 30 * 60_000,
  });
  assert.equal(nearExpiry.delta, null);
  assert.match(nearExpiry.warning, /within one hour/);
  assert.equal(contractGreeks(contract, { spot: null, now }).ivPercent, null);
  assert.equal(contractGreeks({ ...contract, stale: true }, { spot: 100, now }).delta, null);
});

test("ATM finder uses listed strikes and categorizes calls and puts", () => {
  const contracts = [
    { strike: 90, optionType: "CE" }, { strike: 90, optionType: "PE" },
    { strike: 100, optionType: "CE" }, { strike: 100, optionType: "PE" },
    { strike: 110, optionType: "CE" }, { strike: 110, optionType: "PE" },
  ];
  const result = selectAtmAlternatives(contracts, 104, { strikesEachSide: 1 });
  assert.equal(result.atmStrike, 100);
  assert.deepEqual(result.contracts.map(({ strike, optionType, moneyness }) => [strike, optionType, moneyness]), [
    [90, "CE", "ITM"], [90, "PE", "OTM"], [100, "CE", "ITM"],
    [100, "PE", "OTM"], [110, "CE", "OTM"], [110, "PE", "ITM"],
  ]);
});

function liveContracts() {
  const strikes = [80, 85, 90, 95, 100, 105, 110, 115, 120];
  return strikes.flatMap((strike) => ["CE", "PE"].map((optionType) => {
    const intrinsic = optionType === "CE" ? Math.max(0, 100 - strike) : Math.max(0, strike - 100);
    const premium = intrinsic + Math.max(2, 8 - Math.abs(100 - strike) * 0.08);
    const bid = premium - 0.1;
    const ask = premium + 0.1;
    const contract = {
      symbol: `OPT${strike}${optionType}`,
      strike,
      optionType,
      expiry,
      lotSize: 25,
      ltp: premium,
      bid,
      ask,
      bidAskValid: true,
      spreadPercent: 200 * (ask - bid) / (ask + bid),
      volume: 500,
      openInterest: 2000,
      timestamp: quoteTime,
      stale: false,
      greeks: {
        delta: optionType === "CE" ? 0.5 : -0.5,
        gamma: 0.01,
        thetaPerDay: -0.1,
        vegaPerIvPoint: 0.2,
        ivPercent: 25,
      },
    };
    return contract;
  }));
}

test("recommendations reject stale, zero-bid and illiquid options and separate CE/PE", () => {
  const contracts = liveContracts();
  const stale = { ...contracts[0], stale: true };
  const noBid = { ...contracts[1], bid: 0, bidAskValid: false };
  const illiquid = { ...contracts[2], volume: 0 };
  assert.equal(isTradableQuote(stale, { now }), false);
  assert.equal(isTradableQuote(noBid, { now }), false);
  assert.equal(isTradableQuote(illiquid, { now }), false);
  const recommendations = recommendOptions(
    [...contracts, stale, noBid, illiquid],
    100,
    { now, minVolume: 10, minOpenInterest: 100, maxSpreadPercent: 5 },
  );
  assert.ok(recommendations.CE.length > 0);
  assert.ok(recommendations.PE.length > 0);
  assert.ok(recommendations.CE.every(({ optionType, confidenceLabel }) => (
    optionType === "CE" && confidenceLabel.includes("not probability")
  )));
});

test("all paper strategies calculate legs, payoffs, loss limits, breakeven and combined Greeks", () => {
  const contracts = liveContracts();
  for (const strategy of [
    "long-call", "long-put", "bull-call-spread", "bear-put-spread",
    "long-straddle", "long-strangle", "iron-condor", "iron-butterfly",
  ]) {
    const result = analyzeStrategy(strategy, contracts, 100, { now });
    assert.equal(result.available, true, `${strategy}: ${result.unavailableReason}`);
    assert.equal(
      result.legs.length,
      ["long-call", "long-put"].includes(strategy) ? 1
        : ["bull-call-spread", "bear-put-spread", "long-straddle", "long-strangle"].includes(strategy) ? 2 : 4,
    );
    assert.ok(result.maxLoss > 0);
    assert.ok(result.breakeven.length > 0);
    assert.equal(result.expiryPayoff.length, 41);
    assert.equal(result.greeks.delta, result.legs.reduce(
      (sum, leg) => sum + (contracts.find(({ symbol }) => symbol === leg.symbol).greeks.delta) * (leg.side === "buy" ? 25 : -25),
      0,
    ));
    assert.equal(result.marginEstimate, null);
  }
  for (const strategy of ["long-straddle", "long-strangle"]) {
    const result = analyzeStrategy(strategy, contracts, 100, { now });
    assert.equal(result.legs.length, 2);
    assert.ok(result.maxLoss > 0);
  }
  const call = analyzeStrategy("long-call", contracts, 100, { now });
  assert.equal(call.maxProfitUnlimited, true);
  assert.equal(call.maxProfit, null);
});

test("strategies refuse missing, stale, illiquid and naked-risk inputs", () => {
  const contracts = liveContracts();
  for (const contract of contracts) contract.stale = true;
  const result = analyzeStrategy("iron-condor", contracts, 100, { now });
  assert.equal(result.available, false);
  assert.match(result.unavailableReason, /fresh, liquid/);
  assert.throws(() => analyzeStrategy("short-call", liveContracts(), 100, { now }), /Unsupported/);
  assert.equal(analyzeStrategy("iron-condor", liveContracts().filter(({ optionType }) => optionType === "CE"), 100, { now }).available, false);
});
