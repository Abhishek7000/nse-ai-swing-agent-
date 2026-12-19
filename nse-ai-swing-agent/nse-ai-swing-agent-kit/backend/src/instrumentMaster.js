import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MASTER_URL = "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_REFRESH_AFTER_MS = 15 * 60 * 1000;
const TOKEN_PATTERN = /^\d{1,20}$/;

function parseInstrumentMaster(records) {
  if (!Array.isArray(records)) throw new TypeError("Angel One instrument master must be a JSON array.");
  const instruments = new Map();
  for (const record of records) {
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
    this.refreshedAt = 0;
    this.lastAttemptAt = 0;
    this.refreshing = null;
  }

  async load() {
    if (!this.cachePath || this.instruments.size) return;
    try {
      const cached = JSON.parse(await readFile(this.cachePath, "utf8"));
      this.instruments = parseInstrumentMaster(cached.records);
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
