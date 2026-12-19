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
  await assert.rejects(instruments.get("BAD SYMBOL"), /valid NSE equity symbol/);
  now += 24 * 60 * 60 * 1000 + 1;
  await instruments.get("INFY");
  assert.equal(downloads, 2);
});
