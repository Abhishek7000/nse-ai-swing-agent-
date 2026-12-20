import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MASTER_URL = "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_REFRESH_AFTER_MS = 15 * 60 * 1000;
const TOKEN_PATTERN = /^\d{1,20}$/;
const OPTION_SEGMENTS = new Set(["NFO", "BFO"]);

function expiryDate(value) {
  if (typeof value !== "string") return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) {
    const parsed = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
    return parsed.toISOString().slice(0, 10) === value ? value : null;
  }
  const named = /^(\d{1,2})([A-Z]{3})(\d{4})$/i.exec(value);
  if (!named) return null;
  const month = new Map([
    ["JAN", "01"], ["FEB", "02"], ["MAR", "03"], ["APR", "04"],
    ["MAY", "05"], ["JUN", "06"], ["JUL", "07"], ["AUG", "08"],
    ["SEP", "09"], ["OCT", "10"], ["NOV", "11"], ["DEC", "12"],
  ]).get(named[2].toUpperCase());
  if (!month) return null;
  const formatted = `${named[3]}-${month}-${named[1].padStart(2, "0")}`;
  const parsed = new Date(`${formatted}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === formatted
    ? formatted : null;
}

function parseOptionInstrument(record) {
  if (
    !record
    || !OPTION_SEGMENTS.has(record.exch_seg)
    || !["OPTIDX", "OPTSTK", "FUTIDX", "FUTSTK"].includes(record.instrumenttype)
    || typeof record.name !== "string"
    || typeof record.symbol !== "string"
    || typeof record.token !== "string"
    || !TOKEN_PATTERN.test(record.token)
  ) return null;
  const name = record.name.trim().toUpperCase();
  const expiry = expiryDate(record.expiry);
  const lotSize = Number(record.lotsize);
  const strikeRaw = Number(record.strike);
  const isOption = record.instrumenttype.startsWith("OPT");
  const optionType = record.instrumenttype === "OPTIDX" || record.instrumenttype === "OPTSTK"
    ? record.symbol.match(/(CE|PE)$/)?.[1] : null;
  const strike = isOption ? strikeRaw / 100 : null;
  if (
    !/^[A-Z0-9][A-Z0-9._&-]{0,29}$/.test(name)
    || !expiry
    || !Number.isInteger(lotSize)
    || lotSize < 1
    || (isOption && (!optionType || !Number.isFinite(strike) || strike <= 0))
  ) return null;
  return Object.freeze({
    symbol: record.symbol,
    token: record.token,
    name,
    exchange: record.exch_seg,
    exchangeType: record.exch_seg === "NFO" ? 2 : 4,
    instrumentType: record.instrumenttype,
    optionType,
    strike,
    expiry,
    lotSize,
  });
}

function parseInstrumentMaster(records) {
  if (!Array.isArray(records)) throw new TypeError("Angel One instrument master must be a JSON array.");
  const instruments = new Map();
  const contracts = [];
  const underlyings = new Map();
  const indexInstruments = new Map();
  for (const record of records) {
    const contract = parseOptionInstrument(record);
    if (contract) {
      contracts.push(contract);
      if (contract.instrumentType.startsWith("OPT")) {
        const key = `${contract.exchange}:${contract.name}`;
        const underlying = underlyings.get(key) || {
          symbol: contract.name,
          exchange: contract.exchange,
          type: contract.instrumentType === "OPTIDX" ? "index" : "stock",
          exchanges: [contract.exchange],
        };
        underlyings.set(key, underlying);
      }
    }
    if (
      ["NSE", "BSE"].includes(record?.exch_seg)
      && record?.instrumenttype === "AMXIDX"
      && typeof record?.symbol === "string"
      && typeof record?.token === "string"
      && TOKEN_PATTERN.test(record.token)
    ) {
      const exchangeType = record.exch_seg === "NSE" ? 1 : 3;
      const index = Object.freeze({
        symbol: record.symbol.toUpperCase(),
        providerSymbol: record.symbol,
        token: record.token,
        exchange: record.exch_seg,
        exchangeType,
        name: record.name || record.symbol,
        type: "index",
      });
      indexInstruments.set(`${record.exch_seg}:${index.symbol}`, index);
    }
    if (
      record?.exch_seg !== "NSE"
      || record?.instrumenttype !== "EQ"
      || typeof record?.symbol !== "string"
      || !record.symbol.endsWith("-EQ")
      || typeof record?.token !== "string"
      || !TOKEN_PATTERN.test(record.token)
    ) continue;
    const symbol = record.symbol.slice(0, -3).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.&_-]{0,29}$/.test(symbol)) continue;
    instruments.set(symbol, Object.freeze({
      symbol,
      providerSymbol: record.symbol,
      token: record.token,
      exchange: "NSE",
      exchangeType: 1,
      name: typeof record.name === "string" ? record.name : symbol,
    }));
  }
  if (instruments.size === 0) throw new TypeError("Angel One instrument master contained no valid NSE equities.");
  instruments.optionContracts = Object.freeze(contracts);
  instruments.optionUnderlyings = Object.freeze([...underlyings.values()]);
  instruments.indexInstruments = indexInstruments;
  return instruments;
}

class InstrumentMaster {
  constructor({
    fetchImpl = globalThis.fetch,
    now = Date.now,
    cachePath = null,
    refreshIntervalMs = REFRESH_INTERVAL_MS,
    masterUrl = MASTER_URL,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cachePath = cachePath;
    this.refreshIntervalMs = refreshIntervalMs;
    this.masterUrl = masterUrl;
    this.instruments = new Map();
    this.optionContracts = [];
    this.optionUnderlyings = [];
    this.indexInstruments = new Map();
    this.refreshedAt = 0;
    this.lastAttemptAt = 0;
    this.refreshing = null;
  }

  async load() {
    if (!this.cachePath || this.instruments.size) return;
    try {
      const cached = JSON.parse(await readFile(this.cachePath, "utf8"));
      this.instruments = parseInstrumentMaster(cached.records);
      this.optionContracts = this.instruments.optionContracts;
      this.optionUnderlyings = this.instruments.optionUnderlyings;
      this.indexInstruments = this.instruments.indexInstruments;
      this.refreshedAt = Number.isFinite(cached.refreshedAt) ? cached.refreshedAt : 0;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
  }

  async refresh({ force = false } = {}) {
    await this.load();
    if (!force && this.instruments.size && this.now() - this.refreshedAt < this.refreshIntervalMs) {
      return this.instruments.size;
    }
    if (!force && this.instruments.size && this.now() - this.lastAttemptAt < RETRY_REFRESH_AFTER_MS) {
      return this.instruments.size;
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      this.lastAttemptAt = this.now();
      let response;
      try {
        response = await this.fetchImpl(this.masterUrl, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        if (this.instruments.size) return this.instruments.size;
        throw new Error("Unable to download the Angel One NSE instrument master.");
      }
      if (!response.ok) {
        if (this.instruments.size) return this.instruments.size;
        throw new Error(`Angel One instrument master download failed (${response.status}).`);
      }
      let records;
      try {
        records = await response.json();
      } catch {
        throw new Error("Angel One instrument master returned invalid JSON.");
      }
      const parsed = parseInstrumentMaster(records);
      const refreshedAt = this.now();
      this.instruments = parsed;
      this.optionContracts = parsed.optionContracts;
      this.optionUnderlyings = parsed.optionUnderlyings;
      this.indexInstruments = parsed.indexInstruments;
      this.refreshedAt = refreshedAt;
      this.lastAttemptAt = refreshedAt;
      if (this.cachePath) {
        await mkdir(dirname(this.cachePath), { recursive: true });
        await writeFile(this.cachePath, JSON.stringify({ refreshedAt, records }), { mode: 0o600 });
      }
      return parsed.size;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  async get(symbol) {
    const normalized = typeof symbol === "string" ? symbol.trim().toUpperCase().replace(/-EQ$/, "") : "";
    if (!/^[A-Z0-9][A-Z0-9.&_-]{0,29}$/.test(normalized)) {
      throw new TypeError("A valid NSE equity symbol is required.");
    }
    await this.refresh();
    const instrument = this.instruments.get(normalized);
    if (!instrument || !TOKEN_PATTERN.test(instrument.token) || instrument.exchangeType !== 1) {
      throw new Error(`No valid NSE equity instrument mapping exists for ${normalized}.`);
    }
    return instrument;
  }

  async getUnderlying(symbol, exchange = "NSE") {
    const normalized = typeof symbol === "string" ? symbol.trim().toUpperCase().replace(/-EQ$/, "") : "";
    if (!/^[A-Z0-9][A-Z0-9.&_-]{0,29}$/.test(normalized)) {
      throw new TypeError("A valid NSE F&O underlying is required.");
    }
    await this.refresh();
    const instrument = this.instruments.get(normalized);
    if (instrument && exchange === "NSE") return { ...instrument, type: "stock" };
    const index = this.indexInstruments?.get(`${exchange}:${normalized}`);
    if (index) return index;
    throw new Error(`No live ${exchange} index or equity instrument mapping exists for ${normalized}.`);
  }

  async getOptionUnderlyings() {
    await this.refresh();
    return this.optionUnderlyings.map((item) => ({ ...item }));
  }

  async getOptionContracts(symbol, exchange) {
    const normalized = typeof symbol === "string" ? symbol.trim().toUpperCase() : "";
    await this.refresh();
    return this.optionContracts.filter((contract) => (
      contract.name === normalized && (!exchange || contract.exchange === exchange)
    ));
  }

  async getEquitySymbols(limit = 100) {
    if (!Number.isInteger(limit) || limit < 1) throw new TypeError("Instrument limit must be a positive integer.");
    await this.refresh();
    return [...this.instruments.keys()].slice(0, limit);
  }
}

export {
  InstrumentMaster,
  MASTER_URL,
  REFRESH_INTERVAL_MS,
  RETRY_REFRESH_AFTER_MS,
  parseInstrumentMaster,
};
