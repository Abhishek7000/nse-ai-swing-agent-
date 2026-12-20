import { EventEmitter } from "node:events";

const SOCKET_URL = "wss://smartapisocket.angelone.in/smart-stream";
const HEARTBEAT_MS = 25_000;

function parseMarketPacket(data, instruments) {
  if (typeof data === "string") {
    try {
      const message = JSON.parse(data);
      const token = String(message?.token || "");
      const instrument = instruments.get(token);
      const price = Number(message?.ltp);
      const timestamp = Date.parse(message?.time);
      if (instrument && /^\d{1,20}$/.test(token) && Number.isFinite(price) && price > 0 && Number.isFinite(timestamp)) {
        return {
          symbol: instrument.symbol,
          token,
          price,
          time: new Date(timestamp).toISOString(),
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  const packet = Buffer.from(data);
  if (packet.length < 51) return null;
  const mode = packet.readUInt8(0);
  const token = packet.subarray(2, 27).toString("utf8").replace(/\0.*$/s, "").trim();
  const instrument = instruments.get(token);
  if (!instrument || !/^\d{1,20}$/.test(token)) return null;
  const timestamp = Number(packet.readBigInt64LE(35));
  const price = Number(packet.readBigInt64LE(43)) / 100;
  if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(price) || price <= 0) return null;
  const time = new Date(timestamp).toISOString();
  const tick = { symbol: instrument.symbol, token, price, time, mode };
  if (packet.length >= 123 && mode >= 2) {
    const readPrice = (offset) => Number(packet.readBigInt64LE(offset)) / 100;
    tick.volume = Number(packet.readBigInt64LE(67));
    tick.ohlc = {
      open: readPrice(91),
      high: readPrice(99),
      low: readPrice(107),
      close: readPrice(115),
    };
    if (
      !Number.isFinite(tick.volume)
      || tick.volume < 0
      || Object.values(tick.ohlc).some((value) => !Number.isFinite(value) || value <= 0)
    ) {
      delete tick.volume;
      delete tick.ohlc;
    }
  }
  return tick;
}

class AngelOneStream extends EventEmitter {
  constructor({
    auth,
    instruments,
    WebSocketImpl = globalThis.WebSocket,
    socketUrl = SOCKET_URL,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = Date.now,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30_000,
  } = {}) {
    super();
    if (!auth || !instruments) throw new TypeError("Stream requires Angel One auth and instrument services.");
    if (typeof WebSocketImpl !== "function") throw new Error("Node.js WebSocket support is unavailable.");
    this.auth = auth;
    this.instruments = instruments;
    this.WebSocketImpl = WebSocketImpl;
    this.socketUrl = socketUrl;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.desired = new Map();
    this.optionDesired = new Map();
    this.socket = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.reconnectCount = 0;
    this.lastUpdate = null;
    this.stopped = true;
    this.connection = "disconnected";
  }

  getStatus() {
    return {
      connected: this.connection === "connected",
      status: this.connection,
      lastUpdate: this.lastUpdate,
      subscriptions: [...this.#allDesired().keys()],
    };
  }

  async setSubscriptions(symbols) {
    if (!Array.isArray(symbols)) throw new TypeError("Market subscriptions must be an array of NSE symbols.");
    const next = new Map();
    for (const symbol of [...new Set(symbols)]) {
      const instrument = await this.instruments.get(symbol);
      next.set(instrument.symbol, instrument);
    }
    const previous = this.#allDesired();
    const removed = [...previous.values()].filter((item) => !next.has(item.symbol));
    const added = [...next.values()].filter((item) => !previous.has(item.symbol));
    this.desired = next;
    this.optionDesired.clear();
    if (this.connection === "connected") {
      if (removed.length) this.#sendSubscription(0, removed);
      if (added.length) this.#sendSubscription(1, added);
    }
    if (this.#allDesired().size) {
      this.stopped = false;
      if (!this.socket) await this.#connect();
    } else {
      this.stop();
    }
  }

  async setOptionSubscriptions(contracts) {
    if (!Array.isArray(contracts)) throw new TypeError("Option subscriptions must be an array.");
    const next = new Map();
    for (const contract of contracts) {
      if (
        !contract || !/^\d{1,20}$/.test(contract.token)
        || ![2, 4].includes(contract.exchangeType)
        || typeof contract.symbol !== "string"
      ) throw new TypeError("Option subscriptions must use validated NFO/BFO instrument-master records.");
      next.set(contract.symbol, contract);
    }
    const previous = this.#allDesired();
    const combined = new Map([...this.desired, ...next]);
    const removed = [...previous.values()].filter((item) => !combined.has(item.symbol));
    const added = [...combined.values()].filter((item) => !previous.has(item.symbol));
    this.optionDesired = next;
    if (this.connection === "connected") {
      if (removed.length) this.#sendSubscription(0, removed);
      if (added.length) this.#sendSubscription(1, added);
    }
    if (combined.size) {
      this.stopped = false;
      if (!this.socket) await this.#connect();
    } else {
      this.stop();
    }
  }

  #allDesired() {
    return new Map([...this.desired, ...this.optionDesired]);
  }

  async #connect() {
    if (this.stopped || this.socket) return;
    this.connection = "connecting";
    try {
      const session = await this.auth.ensureSession();
      const query = new URLSearchParams({
        clientCode: this.auth.config.clientCode,
        feedToken: session.feedToken,
        apiKey: this.auth.config.apiKey,
      });
      const socket = new this.WebSocketImpl(`${this.socketUrl}?${query}`);
      this.socket = socket;
      socket.addEventListener("open", () => {
        if (this.socket !== socket) return;
        this.connection = "connected";
        this.reconnectCount = 0;
        this.#sendSubscription(1, [...this.#allDesired().values()]);
        this.heartbeatTimer = this.setTimer(() => this.#heartbeat(), HEARTBEAT_MS);
        this.heartbeatTimer?.unref?.();
        this.emit("status", this.getStatus());
      });
      socket.addEventListener("message", (event) => {
        this.#onMessage(event.data).catch((error) => this.emit("stream-error", error));
      });
      socket.addEventListener("error", () => {
        if (this.socket === socket) this.connection = "degraded";
        this.emit("status", this.getStatus());
      });
      socket.addEventListener("close", () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.connection = "disconnected";
        this.clearTimer(this.heartbeatTimer);
        this.heartbeatTimer = null;
        this.emit("status", this.getStatus());
        this.#scheduleReconnect();
      });
    } catch (error) {
      this.connection = error.status === 401 ? "session-expired" : "disconnected";
      this.emit("status", this.getStatus());
      if (error.status === 401) this.emit("session-expired", error);
      else this.#scheduleReconnect();
    }
  }

  async #onMessage(data) {
    if (typeof data === "string" && data.toLowerCase() === "pong") return;
    const binary = data instanceof ArrayBuffer
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : typeof data?.arrayBuffer === "function"
          ? Buffer.from(await data.arrayBuffer())
          : data;
    const tokenMap = new Map([...this.#allDesired().values()].map(({ token, symbol }) => [token, { symbol }]));
    const tick = parseMarketPacket(binary, tokenMap);
    if (!tick) return;
    tick.time = new Date(tick.time).toISOString();
    this.lastUpdate = tick.time;
    this.emit("tick", tick);
    this.emit("status", this.getStatus());
  }

  #sendSubscription(action, instruments) {
    if (!instruments.length || this.socket?.readyState !== 1) return;
    const tokenList = instruments.map(({ exchangeType, token }) => ({
      exchangeType,
      tokens: [token],
    }));
    this.socket.send(JSON.stringify({
      correlationID: `nse-swing-${this.now()}`,
      action,
      params: { mode: 3, tokenList },
    }));
  }

  #heartbeat() {
    if (this.stopped || !this.socket) return;
    if (this.socket.readyState === 1) this.socket.send("ping");
    this.heartbeatTimer = this.setTimer(() => {
      this.heartbeatTimer = null;
      this.auth.ensureSession().then(
        () => this.#heartbeat(),
        (error) => {
          this.connection = "session-expired";
          this.emit("status", this.getStatus());
          this.emit("session-expired", error);
          this.stop();
          this.connection = "session-expired";
          this.emit("status", this.getStatus());
        },
      );
    }, HEARTBEAT_MS);
    this.heartbeatTimer?.unref?.();
  }

  #scheduleReconnect() {
    if (this.stopped || !this.#allDesired().size || this.reconnectTimer) return;
    const delay = Math.min(this.reconnectBaseMs * (2 ** this.reconnectCount), this.reconnectMaxMs);
    this.reconnectCount += 1;
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      this.#connect().catch((error) => this.emit("stream-error", error));
    }, delay);
    this.reconnectTimer?.unref?.();
  }

  stop() {
    this.stopped = true;
    this.clearTimer(this.reconnectTimer);
    this.clearTimer(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.connection = "disconnected";
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState < 2) socket.close();
    this.emit("status", this.getStatus());
  }
}

export { AngelOneStream, HEARTBEAT_MS, SOCKET_URL, parseMarketPacket };
