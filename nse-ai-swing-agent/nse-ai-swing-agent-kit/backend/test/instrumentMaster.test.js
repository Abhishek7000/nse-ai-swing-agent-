import test from "node:test";
import assert from "node:assert/strict";
import {
  InstrumentMaster,
  parseInstrumentMaster,
} from "../src/instrumentMaster.js";

const officialRecords = [
  { exch_seg: "NSE", instrumenttype: "EQ", symbol: "RELIANCE-EQ", token: "2885", name: "RELIANCE" },
  { exch_seg: "NSE", instrumenttype: "EQ", symbol: "INFY-EQ", token: "1594", name: "INFOSYS" },
  { exch_seg: "BSE", instrumenttype: "EQ", symbol: "RELIANCE-EQ", token: "500325", name: "RELIANCE" },
  { exch_seg: "NSE", instrumenttype: "AMXIDX", symbol: "NIFTY", token: "99926000", name: "NIFTY" },
  { exch_seg: "BSE", instrumenttype: "AMXIDX", symbol: "SENSEX", token: "99919000", name: "SENSEX" },
  { exch_seg: "NFO", instrumenttype: "OPTIDX", symbol: "NIFTY29JAN2726000CE", token: "10001", name: "NIFTY", expiry: "29JAN2027", strike: "2600000.000000", lotsize: "25" },
  { exch_seg: "BFO", instrumenttype: "OPTIDX", symbol: "SENSEX29JAN2775000PE", token: "10002", name: "SENSEX", expiry: "29JAN2027", strike: "7500000.000000", lotsize: "20" },
  { exch_seg: "NSE", instrumenttype: "EQ", symbol: "BROKEN-EQ", token: "bad", name: "BROKEN" },
];

test("instrument mapping includes only validated NSE cash equities", () => {
  const master = parseInstrumentMaster(officialRecords);
  assert.deepEqual(master.get("RELIANCE"), {
    symbol: "RELIANCE",
    providerSymbol: "RELIANCE-EQ",
    token: "2885",
    exchange: "NSE",
    exchangeType: 1,
    name: "RELIANCE",
  });
  assert.equal(master.has("NIFTY"), false);
  assert.equal(master.has("BROKEN"), false);
  assert.throws(() => parseInstrumentMaster([]), /no valid NSE equities/);
});

test("instrument master downloads once per day, refreshes daily, and validates symbols", async () => {
  let now = 1_700_000_000_000;
  let downloads = 0;
  const instruments = new InstrumentMaster({
    now: () => now,
    fetchImpl: async () => {
      downloads += 1;
      return new Response(JSON.stringify(officialRecords));
    },
  });
  assert.equal((await instruments.get("reliance-eq")).token, "2885");
  assert.equal(await instruments.getEquitySymbols(1).then((symbols) => symbols.length), 1);
  assert.equal(downloads, 1);
  assert.equal((await instruments.getUnderlying("NIFTY", "NSE")).exchangeType, 1);
  assert.equal((await instruments.getUnderlying("SENSEX", "BSE")).exchangeType, 3);
  assert.equal((await instruments.getOptionContracts("NIFTY", "NFO"))[0].lotSize, 25);
  assert.equal((await instruments.getOptionUnderlyings()).some(({ symbol, exchange }) => (
    symbol === "SENSEX" && exchange === "BFO"
  )), true);
  await assert.rejects(instruments.get("BAD SYMBOL"), /valid NSE equity symbol/);
  now += 24 * 60 * 60 * 1000 + 1;
  await instruments.get("INFY");
  assert.equal(downloads, 2);
});
