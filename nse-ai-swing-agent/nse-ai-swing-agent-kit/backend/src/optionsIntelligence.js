const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const MODEL_GREEK_UNITS = Object.freeze({
  delta: "₹ option value per ₹1 underlying move",
  gamma: "Delta change per ₹1 underlying move",
  thetaPerDay: "₹ option value per calendar day",
  vegaPerIvPoint: "₹ option value per 1 percentage-point IV move",
  ivPercent: "annualized volatility percent",
});

function expiryTimestamp(expiry) {
  if (typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return null;
  const timestamp = Date.parse(`${expiry}T15:30:00+05:30`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function parseMarketTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const match = /^(\d{1,2})-([A-Z]{3})-(\d{4})[ T](\d{2}):(\d{2}):(\d{2})$/i.exec(value.trim());
  if (match) {
    const month = new Map([
      ["JAN", "01"], ["FEB", "02"], ["MAR", "03"], ["APR", "04"],
      ["MAY", "05"], ["JUN", "06"], ["JUL", "07"], ["AUG", "08"],
      ["SEP", "09"], ["OCT", "10"], ["NOV", "11"], ["DEC", "12"],
    ]).get(match[2].toUpperCase());
    if (!month) return null;
    return Date.parse(`${match[3]}-${month}-${match[1].padStart(2, "0")}T${match[4]}:${match[5]}:${match[6]}+05:30`);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeOptionQuote(contract, quote, { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const depth = quote?.depth || {};
  const bid = finite(depth.buy?.[0]?.price ?? quote?.bestBuyPrice);
  const ask = finite(depth.sell?.[0]?.price ?? quote?.bestSellPrice);
  const timestamp = parseMarketTimestamp(
    quote?.exchTradeTime ?? quote?.exchangeTradeTime ?? quote?.exchFeedTime ?? quote?.exchangeFeedTime,
  );
  const ltp = finite(quote?.ltp);
  const volume = finite(quote?.tradeVolume ?? quote?.totalTradedVolume);
  const openInterest = finite(quote?.openInterest);
  const stale = timestamp === null || timestamp > now + 30_000 || now - timestamp > maxAgeMs;
  const bidAskValid = bid !== null && ask !== null && bid > 0 && ask >= bid;
  return {
    ...contract,
    ltp: ltp !== null && ltp > 0 ? ltp : null,
    bid: bid !== null && bid >= 0 ? bid : null,
    ask: ask !== null && ask > 0 ? ask : null,
    volume: volume !== null && volume >= 0 ? volume : null,
    openInterest: openInterest !== null && openInterest >= 0 ? openInterest : null,
    changeInOpenInterest: finite(quote?.changeInOpenInterest ?? quote?.changeinOpenInterest),
    timestamp: timestamp === null ? null : new Date(timestamp).toISOString(),
    stale,
    dataStatus: stale ? (timestamp === null ? "timestamp-unavailable" : "stale") : "current",
    bidAskValid,
    spread: bidAskValid ? ask - bid : null,
    spreadPercent: bidAskValid && (bid + ask) > 0 ? 200 * (ask - bid) / (ask + bid) : null,
  };
}

function normalCdf(value) {
  const absolute = Math.abs(value);
  const t = 1 / (1 + 0.2316419 * absolute);
  const density = 0.3989422804014327 * Math.exp(-absolute * absolute / 2);
  const tail = density * t * (
    0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))
  );
  return value >= 0 ? 1 - tail : tail;
}

function normalPdf(value) {
  return 0.3989422804014327 * Math.exp(-value * value / 2);
}

function blackScholes({ spot, strike, timeYears, volatility, rate = 0.06, dividend = 0, optionType }) {
  if (
    ![spot, strike, timeYears, volatility, rate, dividend].every(Number.isFinite)
    || spot <= 0 || strike <= 0 || timeYears <= 0 || volatility <= 0
    || rate < -0.5 || rate > 1 || dividend < -0.5 || dividend > 1
    || !["CE", "PE"].includes(optionType)
  ) return null;
  const rootTime = Math.sqrt(timeYears);
  const sigmaRoot = volatility * rootTime;
  const d1 = (Math.log(spot / strike) + (rate - dividend + volatility ** 2 / 2) * timeYears) / sigmaRoot;
  const d2 = d1 - sigmaRoot;
  const discountSpot = spot * Math.exp(-dividend * timeYears);
  const discountStrike = strike * Math.exp(-rate * timeYears);
  const call = optionType === "CE";
  const price = call
    ? discountSpot * normalCdf(d1) - discountStrike * normalCdf(d2)
    : discountStrike * normalCdf(-d2) - discountSpot * normalCdf(-d1);
  const delta = Math.exp(-dividend * timeYears) * (call ? normalCdf(d1) : normalCdf(d1) - 1);
  const gamma = Math.exp(-dividend * timeYears) * normalPdf(d1) / (spot * sigmaRoot);
  const thetaYear = (
    -discountSpot * normalPdf(d1) * volatility / (2 * rootTime)
    + (call
      ? rate * strike * Math.exp(-rate * timeYears) * normalCdf(d2)
        - dividend * discountSpot * normalCdf(d1)
      : -rate * strike * Math.exp(-rate * timeYears) * normalCdf(-d2)
        + dividend * discountSpot * normalCdf(-d1))
  );
  const vega = discountSpot * normalPdf(d1) * rootTime;
  return {
    price,
    delta,
    gamma,
    thetaPerDay: thetaYear / 365,
    vegaPerIvPoint: vega / 100,
  };
}

function impliedVolatility({ premium, spot, strike, timeYears, rate = 0.06, dividend = 0, optionType }) {
  if (![premium, spot, strike, timeYears, rate, dividend].every(Number.isFinite)
    || premium <= 0 || spot <= 0 || strike <= 0 || timeYears <= 0
    || !["CE", "PE"].includes(optionType)) return null;
  const discountedSpot = spot * Math.exp(-dividend * timeYears);
  const discountedStrike = strike * Math.exp(-rate * timeYears);
  const intrinsic = optionType === "CE"
    ? Math.max(0, discountedSpot - discountedStrike)
    : Math.max(0, discountedStrike - discountedSpot);
  const upperBound = optionType === "CE" ? discountedSpot : discountedStrike;
  if (premium <= intrinsic || premium >= upperBound) return null;

  let low = 0.0001;
  let high = 5;
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const volatility = (low + high) / 2;
    const estimate = blackScholes({ spot, strike, timeYears, volatility, rate, dividend, optionType });
    if (!estimate) return null;
    if (estimate.price > premium) high = volatility;
    else low = volatility;
  }
  const result = (low + high) / 2;
  return result >= 0.0001 && result <= 5 ? result : null;
}

function contractGreeks(contract, {
  spot,
  now = Date.now(),
  rate = 0.06,
  dividend = 0,
  providerGreeks = null,
} = {}) {
  const expiry = expiryTimestamp(contract.expiry);
  const timeMs = expiry === null ? null : expiry - now;
  const timeYears = timeMs === null ? null : timeMs / (365 * DAY_MS);
  if (contract.stale === true) {
    return {
      delta: null, gamma: null, thetaPerDay: null, vegaPerIvPoint: null,
      ivPercent: null, source: null, units: MODEL_GREEK_UNITS, providerGreeksRaw: null,
      warning: "Quote is stale or has no provider timestamp; Greeks and IV are suppressed.",
    };
  }
  if (!Number.isFinite(spot) || spot <= 0 || timeYears === null || timeYears <= 1 / (365 * 24)) {
    return {
      delta: null, gamma: null, thetaPerDay: null, vegaPerIvPoint: null,
      ivPercent: null, source: null,
      units: MODEL_GREEK_UNITS,
      providerGreeksRaw: null,
      warning: timeYears !== null && timeYears <= 1 / (365 * 24) ? "Expiry is within one hour; Greeks are suppressed." : "Valid spot or expiry is unavailable.",
    };
  }
  const marketPremium = contract.bidAskValid && !contract.stale
    ? (contract.bid + contract.ask) / 2
    : null;
  const calculatedIv = marketPremium === null ? null : impliedVolatility({
    premium: marketPremium,
    spot,
    strike: contract.strike,
    timeYears,
    rate,
    dividend,
    optionType: contract.optionType,
  });
  const providerIv = finite(providerGreeks?.impliedVolatility);
  const iv = providerIv !== null && providerIv > 0 && providerIv <= 500
    ? providerIv / 100
    : calculatedIv;
  if (iv === null) {
    return {
      delta: null, gamma: null, thetaPerDay: null, vegaPerIvPoint: null,
      ivPercent: null, source: null,
      units: MODEL_GREEK_UNITS,
      providerGreeksRaw: null,
      warning: "IV and Greeks unavailable: a valid fresh two-sided premium or provider Greek response is required.",
    };
  }
  const greeks = blackScholes({ spot, strike: contract.strike, timeYears, volatility: iv, rate, dividend, optionType: contract.optionType });
  const providerValues = providerGreeks && ["delta", "gamma", "theta", "vega"].every(
    (key) => finite(providerGreeks[key]) !== null,
  );
  return {
    delta: greeks.delta,
    gamma: greeks.gamma,
    thetaPerDay: greeks.thetaPerDay,
    vegaPerIvPoint: greeks.vegaPerIvPoint,
    ivPercent: iv * 100,
    source: providerIv !== null && providerIv > 0 && providerIv <= 500
      ? "Black-Scholes model using Angel One IV"
      : "Black-Scholes model from live bid/ask midpoint",
    units: MODEL_GREEK_UNITS,
    providerGreeksRaw: providerValues ? {
      delta: finite(providerGreeks.delta),
      gamma: finite(providerGreeks.gamma),
      theta: finite(providerGreeks.theta),
      vega: finite(providerGreeks.vega),
      note: "Raw provider values are not normalized because endpoint documentation does not specify their units/scaling.",
    } : null,
    warning: null,
  };
}

function withMoneyness(contract, spot) {
  const atmDifference = contract.strike - spot;
  const moneyness = Math.abs(atmDifference) < 1e-8
    ? "ATM"
    : (contract.optionType === "CE" ? atmDifference < 0 : atmDifference > 0) ? "ITM" : "OTM";
  return { ...contract, moneyness };
}

function selectAtmAlternatives(contracts, spot, { strikesEachSide = 2 } = {}) {
  if (!Number.isFinite(spot) || spot <= 0 || !Number.isInteger(strikesEachSide) || strikesEachSide < 1) {
    throw new TypeError("A positive spot and a positive strike window are required.");
  }
  const strikes = [...new Set(contracts.map(({ strike }) => strike).filter(
    (strike) => Number.isFinite(strike) && strike > 0,
  ))].sort((a, b) => a - b);
  if (!strikes.length) return { atmStrike: null, contracts: [] };
  const atmStrike = strikes.reduce((best, strike) => (
    Math.abs(strike - spot) < Math.abs(best - spot) ? strike : best
  ), strikes[0]);
  const atmIndex = strikes.indexOf(atmStrike);
  const allowed = new Set(strikes.slice(
    Math.max(0, atmIndex - strikesEachSide),
    Math.min(strikes.length, atmIndex + strikesEachSide + 1),
  ));
  const selected = contracts.filter(({ strike }) => allowed.has(strike))
    .map((contract) => withMoneyness(contract, spot))
    .sort((a, b) => a.strike - b.strike || a.optionType.localeCompare(b.optionType));
  return { atmStrike, contracts: selected };
}

function isTradableQuote(contract, {
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  minVolume = 1,
  minOpenInterest = 0,
  maxSpreadPercent = 5,
} = {}) {
  const timestamp = contract.timestamp ? Date.parse(contract.timestamp) : null;
  return contract.stale === false
    && timestamp !== null
    && now - timestamp <= maxAgeMs
    && contract.bidAskValid === true
    && Number.isFinite(contract.ltp) && contract.ltp > 0
    && Number.isFinite(contract.volume) && contract.volume >= minVolume
    && (contract.openInterest === null
      ? minOpenInterest === 0
      : contract.openInterest >= minOpenInterest)
    && Number.isFinite(contract.spreadPercent) && contract.spreadPercent <= maxSpreadPercent
    && Number.isFinite(contract.greeks?.ivPercent)
    && Number.isFinite(contract.greeks?.delta);
}

function recommendOptions(contracts, spot, {
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  minVolume = 1,
  minOpenInterest = 0,
  maxSpreadPercent = 5,
  limit = 5,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError("Recommendation limit must be positive.");
  const eligible = contracts.filter((contract) => isTradableQuote(contract, {
    now, maxAgeMs, minVolume, minOpenInterest, maxSpreadPercent,
  }));
  const byType = (optionType) => eligible
    .filter((contract) => contract.optionType === optionType)
    .map((contract) => {
      const deltaDistance = Math.abs(Math.abs(contract.greeks.delta) - 0.5);
      const thetaPenalty = Math.max(0, -contract.greeks.thetaPerDay) / Math.max(contract.ltp, 0.01);
      const spreadPenalty = contract.spreadPercent / Math.max(maxSpreadPercent, 0.01);
      const ivPenalty = Math.max(0, contract.greeks.ivPercent - 60) / 100;
      const gammaReward = Math.min(1, Math.max(0, contract.greeks.gamma * spot)) * 4;
      const vegaReward = Math.min(1, Math.max(0, contract.greeks.vegaPerIvPoint / Math.max(contract.ltp * 0.1, 0.01))) * 3;
      const volumeReward = Math.min(1, Math.log10(contract.volume + 1) / 5) * 3;
      const openInterestReward = contract.openInterest === null
        ? 0 : Math.min(1, Math.log10(contract.openInterest + 1) / 6) * 2;
      const premiumPenalty = Math.max(0, contract.ltp / spot * 100 - 5) * 0.25;
      const score = Math.max(0, Math.min(100, Math.round(
        100 - 45 * deltaDistance - 12 * spreadPenalty - 15 * Math.min(thetaPenalty, 1)
        - 10 * ivPenalty - premiumPenalty + gammaReward + vegaReward + volumeReward + openInterestReward,
      )));
      return {
        ...contract,
        confidenceScore: score,
        confidenceLabel: "heuristic score, not probability of profit",
        selectionReason: `Absolute delta is ${deltaDistance.toFixed(2)} from 0.50; score considers premium, IV, Gamma, Vega, daily Theta, ${contract.volume} traded, OI ${contract.openInterest ?? "unavailable"} and ${contract.spreadPercent.toFixed(2)}% spread.`,
        riskWarnings: [
          "Long options can lose the entire premium.",
          "Theta is per calendar day; Greeks and IV can change rapidly.",
          "Entry uses the ask; slippage, gaps and fills are not modeled.",
        ],
        entryPremium: contract.ask,
        stopLossPremium: Math.max(0, contract.ask * 0.5),
        targetPremium: contract.ask * 1.5,
        exitConditions: [
          { type: "premium stop", condition: "bid at or below", value: Math.max(0, contract.ask * 0.5) },
          { type: "premium target", condition: "bid at or above", value: contract.ask * 1.5 },
          { type: "expiry", condition: "exit or reassess before", value: contract.expiry },
        ],
      };
    })
    .sort((a, b) => (
      b.confidenceScore - a.confidenceScore
      || Math.abs(Math.abs(a.greeks.delta) - 0.5) - Math.abs(Math.abs(b.greeks.delta) - 0.5)
      || b.volume - a.volume
      || a.spreadPercent - b.spreadPercent
      || a.symbol.localeCompare(b.symbol)
    ))
    .slice(0, limit);
  return {
    CE: byType("CE"),
    PE: byType("PE"),
    unavailableReason: eligible.length ? null : "No fresh, liquid, two-sided option quotes passed the configured filters.",
  };
}

function strategyLeg(contract, side) {
  return { contract, side, quantityLots: 1 };
}

function strategyLegs(strategy, contracts, spot) {
  const calls = contracts.filter(({ optionType }) => optionType === "CE")
    .sort((a, b) => a.strike - b.strike);
  const puts = contracts.filter(({ optionType }) => optionType === "PE")
    .sort((a, b) => a.strike - b.strike);
  const strikeList = [...new Set(contracts.map(({ strike }) => strike))].sort((a, b) => a - b);
  if (!calls.length || !puts.length || !strikeList.length) return null;
  const atm = strikeList.reduce((best, strike) => (
    Math.abs(strike - spot) < Math.abs(best - spot) ? strike : best
  ), strikeList[0]);
  const callAt = (strike) => calls.find((contract) => contract.strike === strike);
  const putAt = (strike) => puts.find((contract) => contract.strike === strike);
  const below = (strike) => strikeList.filter((item) => item < strike).sort((a, b) => b - a);
  const above = (strike) => strikeList.filter((item) => item > strike).sort((a, b) => a - b);
  const firstCallAbove = above(spot).map(callAt).find(Boolean);
  const firstPutBelow = below(spot).map(putAt).find(Boolean);
  const nextCallAboveAtm = above(atm).map(callAt).find(Boolean);
  const nextPutBelowAtm = below(atm).map(putAt).find(Boolean);
  const widerCall = nextCallAboveAtm
    ? above(nextCallAboveAtm.strike).map(callAt).find(Boolean) : null;
  const widerPut = nextPutBelowAtm
    ? below(nextPutBelowAtm.strike).map(putAt).find(Boolean) : null;

  switch (strategy) {
    case "long-call": return callAt(atm) ? [strategyLeg(callAt(atm), "buy")] : null;
    case "long-put": return putAt(atm) ? [strategyLeg(putAt(atm), "buy")] : null;
    case "bull-call-spread": {
      const short = above(atm).map(callAt).find(Boolean);
      return short && callAt(atm) ? [strategyLeg(callAt(atm), "buy"), strategyLeg(short, "sell")] : null;
    }
    case "bear-put-spread": {
      const long = above(atm).map(putAt).find(Boolean);
      return long && putAt(atm) ? [strategyLeg(long, "buy"), strategyLeg(putAt(atm), "sell")] : null;
    }
    case "long-straddle":
      return callAt(atm) && putAt(atm)
        ? [strategyLeg(callAt(atm), "buy"), strategyLeg(putAt(atm), "buy")] : null;
    case "long-strangle":
      return firstCallAbove && firstPutBelow
        ? [strategyLeg(firstCallAbove, "buy"), strategyLeg(firstPutBelow, "buy")] : null;
    case "iron-condor": {
      if (!firstCallAbove || !firstPutBelow) return null;
      const shortCall = above(firstCallAbove.strike).map(callAt).find(Boolean);
      const longCall = shortCall ? above(shortCall.strike).map(callAt).find(Boolean) : null;
      const shortPut = below(firstPutBelow.strike).map(putAt).find(Boolean);
      const longPut = shortPut ? below(shortPut.strike).map(putAt).find(Boolean) : null;
      return longCall && shortCall && shortPut && longPut ? [
        strategyLeg(longPut, "buy"), strategyLeg(shortPut, "sell"),
        strategyLeg(shortCall, "sell"), strategyLeg(longCall, "buy"),
      ] : null;
    }
    case "iron-butterfly":
      return widerPut && putAt(atm) && callAt(atm) && widerCall ? [
        strategyLeg(widerPut, "buy"), strategyLeg(putAt(atm), "sell"),
        strategyLeg(callAt(atm), "sell"), strategyLeg(widerCall, "buy"),
      ] : null;
    default: throw new TypeError("Unsupported paper options strategy.");
  }
}

function analyzeStrategy(strategy, contracts, spot, { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const allowed = new Set([
    "long-call", "long-put", "bull-call-spread", "bear-put-spread",
    "long-straddle", "long-strangle", "iron-condor", "iron-butterfly",
  ]);
  if (!allowed.has(strategy)) throw new TypeError("Unsupported paper options strategy.");
  if (!Number.isFinite(spot) || spot <= 0) throw new TypeError("A positive live underlying spot is required.");
  const legs = strategyLegs(strategy, contracts, spot);
  if (!legs) return { available: false, strategy, unavailableReason: "Required CE/PE strikes are absent from this live expiry." };
  if (legs.some(({ contract }) => !isTradableQuote(contract, {
    now, maxAgeMs, minVolume: 1, minOpenInterest: 0, maxSpreadPercent: 10,
  }))) {
    return { available: false, strategy, unavailableReason: "A required leg lacks fresh, liquid, valid two-sided market data." };
  }
  const lotSizes = new Set(legs.map(({ contract }) => contract.lotSize));
  if (lotSizes.size !== 1 || [...lotSizes][0] < 1) {
    return { available: false, strategy, unavailableReason: "Leg lot sizes are missing or inconsistent." };
  }
  const lotSize = [...lotSizes][0];
  const cashFlow = legs.reduce((sum, { contract, side }) => (
    sum + (side === "buy" ? -contract.ask : contract.bid) * lotSize
  ), 0);
  const netDebit = -cashFlow;
  if (netDebit <= 0 && ["long-call", "long-put", "bull-call-spread", "bear-put-spread", "long-straddle", "long-strangle"].includes(strategy)) {
    return { available: false, strategy, unavailableReason: "Executable ask/bid quotes do not produce a valid debit." };
  }
  if (netDebit >= 0 && ["iron-condor", "iron-butterfly"].includes(strategy)) {
    return { available: false, strategy, unavailableReason: "Executable quotes do not produce a net credit; short premium is not recommended." };
  }
  const payoffAt = (underlyingAtExpiry) => legs.reduce((sum, { contract, side }) => {
    const intrinsic = contract.optionType === "CE"
      ? Math.max(0, underlyingAtExpiry - contract.strike)
      : Math.max(0, contract.strike - underlyingAtExpiry);
    const signedQuantity = (side === "buy" ? 1 : -1) * lotSize;
    return sum + signedQuantity * intrinsic;
  }, cashFlow);
  const strikes = [...new Set(legs.map(({ contract }) => contract.strike))].sort((a, b) => a - b);
  const lower = Math.max(0, Math.min(spot * 0.6, strikes[0] * 0.8));
  const upper = Math.max(spot * 1.4, strikes.at(-1) * 1.2);
  const samples = Array.from({ length: 41 }, (_, index) => {
    const price = lower + (upper - lower) * index / 40;
    return { underlyingPrice: price, pnl: payoffAt(price) };
  });
  const critical = [0, ...strikes, ...strikes.slice(1).map((strike, index) => (strike + strikes[index]) / 2), upper * 10];
  const values = critical.map(payoffAt);
  const maximumProfitUnlimited = legs.some(
    ({ contract, side }) => contract.optionType === "CE" && side === "buy",
  ) && strategy.startsWith("long-");
  const maxProfit = maximumProfitUnlimited ? null : Math.max(...values);
  const maxLoss = Math.max(0, -Math.min(...values));
  const signedDebitPerUnit = netDebit / lotSize;
  const allCall = legs.every(({ contract }) => contract.optionType === "CE");
  const allPut = legs.every(({ contract }) => contract.optionType === "PE");
  let breakeven = [];
  if (strategy === "long-call") breakeven = [legs[0].contract.strike + signedDebitPerUnit];
  else if (strategy === "long-put") breakeven = [legs[0].contract.strike - signedDebitPerUnit];
  else if (strategy === "long-straddle") breakeven = [legs[0].contract.strike - signedDebitPerUnit, legs[0].contract.strike + signedDebitPerUnit];
  else if (strategy === "long-strangle") breakeven = [legs[1].contract.strike - signedDebitPerUnit, legs[0].contract.strike + signedDebitPerUnit];
  else if (allCall && strategy === "bull-call-spread") breakeven = [legs[0].contract.strike + signedDebitPerUnit];
  else if (allPut && strategy === "bear-put-spread") breakeven = [legs[0].contract.strike - signedDebitPerUnit];
  else if (strategy === "iron-condor") {
    const credit = -signedDebitPerUnit;
    breakeven = [legs[1].contract.strike - credit, legs[2].contract.strike + credit];
  } else if (strategy === "iron-butterfly") {
    const credit = -signedDebitPerUnit;
    breakeven = [legs[1].contract.strike - credit, legs[2].contract.strike + credit];
  }
  const greeks = legs.reduce((total, { contract, side }) => {
    const multiplier = (side === "buy" ? 1 : -1) * lotSize;
    total.delta += (contract.greeks?.delta || 0) * multiplier;
    total.gamma += (contract.greeks?.gamma || 0) * multiplier;
    total.thetaPerDay += (contract.greeks?.thetaPerDay || 0) * multiplier;
    total.vegaPerIvPoint += (contract.greeks?.vegaPerIvPoint || 0) * multiplier;
    return total;
  }, { delta: 0, gamma: 0, thetaPerDay: 0, vegaPerIvPoint: 0 });
  const ivValues = legs.map(({ contract }) => contract.greeks.ivPercent);
  return {
    available: true,
    strategy,
    expiry: legs[0].contract.expiry,
    spot,
    lotSize,
    legs: legs.map(({ contract, side }) => ({
      symbol: contract.symbol,
      optionType: contract.optionType,
      strike: contract.strike,
      expiry: contract.expiry,
      side,
      quantityLots: 1,
      quantityUnits: lotSize,
      premium: side === "buy" ? contract.ask : contract.bid,
      timestamp: contract.timestamp,
    })),
    netDebit,
    netCredit: netDebit < 0 ? -netDebit : 0,
    maxProfit,
    maxProfitUnlimited: maximumProfitUnlimited,
    maxLoss,
    breakeven,
    expiryPayoff: samples,
    greeks,
    averageIvPercent: ivValues.reduce((sum, value) => sum + value, 0) / ivValues.length,
    volatilityConsideration: strategy.startsWith("long-")
      ? "Long-premium value is exposed to IV contraction; no volatility forecast is made."
      : "Defined-risk credit structure is exposed to volatility expansion; no volatility forecast is made.",
    timeDecayExposure: greeks.thetaPerDay < 0
      ? "Negative theta: estimated time decay reduces position value, all else equal."
      : "Non-negative theta under the current model assumptions.",
    riskClassification: strategy.startsWith("iron-") || strategy.endsWith("-spread")
      ? "defined risk"
      : "long premium; loss limited to debit",
    marginEstimate: null,
    marginUnavailableReason: "Verified broker margin data is unavailable; no margin estimate is shown.",
    entryConditions: ["All legs have current provider timestamps and valid bid/ask quotes."],
    adjustmentConditions: strategy.startsWith("iron-")
      ? ["Reassess if spot approaches a short strike; adjustment is manual paper analysis only."]
      : ["Reassess if the thesis changes, premium stop is reached, or expiry approaches."],
    exitConditions: ["Exit or reassess at the defined maximum-loss threshold, target, thesis invalidation, or before expiry."],
    warnings: [
      "Paper analysis only; no order is placed.",
      "Payoff is at expiry and excludes fees, taxes, slippage and early exercise effects.",
      "Short option legs are included only with protective long wings.",
      "Provider Greeks are estimates; model inputs and market conditions may change.",
    ],
  };
}

export {
  DAY_MS,
  DEFAULT_MAX_AGE_MS,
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
  withMoneyness,
};
