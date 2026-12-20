import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function createSdkSocket(auth) {
  const { fyersDataSocket } = require("fyers-api-v3");
  return fyersDataSocket.getInstance(auth.authorization(), "", true);
}

function normalizeStreamMessage(message) {
  let value = message;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  const rows = Array.isArray(value) ? value : [value];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const symbol = row.symbol || row.n;
    const price = row.ltp ?? row.lp;
    if (typeof symbol !== "string" || !Number.isFinite(price)) return [];
    const seconds = Number(row.last_traded_time ?? row.exch_feed_time ?? row.fdtm);
    return [{
      symbol,
      price,
      time: Number.isFinite(seconds) && seconds > 0
        ? new Date(seconds * 1000).toISOString() : null,
      volume: Number.isFinite(row.vol_traded_today) ? row.vol_traded_today : null,
    }];
  });
}

class FyersStream extends EventEmitter {
  constructor({ auth, socketFactory = createSdkSocket, maximumSymbols = 100 }) {
    super();
    this.auth = auth;
    this.socketFactory = socketFactory;
    this.maximumSymbols = maximumSymbols;
    this.socket = null;
    this.connected = false;
    this.started = false;
    this.everConnected = false;
    this.connectionState = "disconnected";
    this.subscribed = new Set();
    this.lastUpdate = null;
    this.lastError = null;
    this.onConnect = this.onConnect.bind(this);
    this.onMessage = this.onMessage.bind(this);
    this.onError = this.onError.bind(this);
    this.onClose = this.onClose.bind(this);
  }

  start() {
    if (this.started) return this.getStatus();
    const socket = this.socketFactory(this.auth);
    if (!socket || typeof socket.on !== "function" || typeof socket.connect !== "function") {
      throw new TypeError("FYERS SDK returned an invalid data socket.");
    }
    this.socket = socket;
    this.started = true;
    this.connectionState = "connecting";
    socket.on("connect", this.onConnect);
    socket.on("message", this.onMessage);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
    if (typeof socket.autoReconnect === "function") socket.autoReconnect(10);
    socket.connect();
    this.setStatus("connecting");
    return this.getStatus();
  }

  onConnect() {
    const firstConnection = !this.everConnected;
    this.everConnected = true;
    this.connected = true;
    this.connectionState = "connected";
    this.lastError = null;
    this.setStatus("connected");
    if (firstConnection && this.subscribed.size) this.applySubscriptions([...this.subscribed]);
  }

  onMessage(message) {
    const ticks = normalizeStreamMessage(message);
    for (const tick of ticks) {
      if (tick.time) this.lastUpdate = tick.time;
      this.emit("tick", tick);
    }
  }

  onError() {
    this.lastError = "FYERS data socket reported an error.";
    this.setStatus("error");
  }

  onClose() {
    this.connected = false;
    if (this.started) {
      this.connectionState = "reconnecting";
      this.setStatus("reconnecting");
    }
  }

  setStatus(status) {
    this.emit("status", this.getStatus(status));
  }

  getStatus(status = this.connectionState) {
    return { connected: this.connected, status, lastUpdate: this.lastUpdate, error: this.lastError };
  }

  applySubscriptions(symbols) {
    if (!this.socket || !this.connected) return;
    this.socket.subscribe(symbols, false);
  }

  setSubscriptions(symbols) {
    if (!Array.isArray(symbols) || symbols.length > this.maximumSymbols
      || symbols.some((symbol) => typeof symbol !== "string" || !/^(NSE|BSE):[A-Z0-9][A-Z0-9.&_-]{0,40}$/.test(symbol))) {
      throw new TypeError(`FYERS subscriptions require at most ${this.maximumSymbols} valid exchange symbols.`);
    }
    const next = new Set(symbols);
    const removed = [...this.subscribed].filter((symbol) => !next.has(symbol));
    const added = [...next].filter((symbol) => !this.subscribed.has(symbol));
    if (this.connected && removed.length) this.socket.unsubscribe(removed, false);
    this.subscribed = next;
    if (this.connected && added.length) this.socket.subscribe(added, false);
    return this.getStatus();
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.connected = false;
    this.connectionState = "disconnected";
    this.subscribed.clear();
    if (this.socket) {
      this.socket.removeListener?.("connect", this.onConnect);
      this.socket.removeListener?.("message", this.onMessage);
      this.socket.removeListener?.("error", this.onError);
      this.socket.removeListener?.("close", this.onClose);
      this.socket.disconnect?.();
    }
    this.socket = null;
    this.setStatus("disconnected");
  }
}

export { FyersStream, normalizeStreamMessage };
