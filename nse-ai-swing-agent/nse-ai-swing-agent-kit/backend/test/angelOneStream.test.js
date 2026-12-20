import test from "node:test";
import assert from "node:assert/strict";
import { AngelOneStream, parseMarketPacket } from "../src/angelOneStream.js";

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  addEventListener(name, callback) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(callback);
    this.listeners.set(name, callbacks);
  }

  dispatch(name, event = {}) {
    for (const callback of this.listeners.get(name) || []) callback(event);
  }

  open() {
    this.readyState = 1;
    this.dispatch("open");
  }

  send(message) {
    this.sent.push(message);
  }

  close() {
    this.readyState = 3;
    this.dispatch("close");
  }
}

function makeTimers() {
  const timers = [];
  return {
    timers,
    setTimer(callback) {
      const timer = { callback, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    },
  };
}

function packet() {
  const data = Buffer.alloc(123);
  data.writeUInt8(3, 0);
  data.writeUInt8(1, 1);
  data.write("2885", 2);
  data.writeBigInt64LE(1_767_225_600_000n, 35);
  data.writeBigInt64LE(10250n, 43);
  data.writeBigInt64LE(12345n, 67);
  data.writeBigInt64LE(10000n, 91);
  data.writeBigInt64LE(10500n, 99);
  data.writeBigInt64LE(9900n, 107);
  data.writeBigInt64LE(10100n, 115);
  return data;
}

test("market-data packet decodes price, available OHLCV and rejects unknown tokens", () => {
  const mapping = new Map([["2885", { symbol: "RELIANCE" }]]);
  const tick = parseMarketPacket(packet(), mapping);
  assert.equal(tick.symbol, "RELIANCE");
  assert.equal(tick.price, 102.5);
  assert.equal(tick.volume, 12345);
  assert.deepEqual(tick.ohlc, { open: 100, high: 105, low: 99, close: 101 });
  assert.equal(parseMarketPacket(packet(), new Map()), null);
});

test("stream manages subscriptions and reconnects after WebSocket close", async () => {
  FakeWebSocket.instances = [];
  const timers = makeTimers();
  const stream = new AngelOneStream({
    auth: {
      config: { clientCode: "client", apiKey: "server-key" },
      ensureSession: async () => ({ feedToken: "server-feed" }),
    },
    instruments: {
      get: async (symbol) => ({
        symbol: symbol.toUpperCase(),
        token: "2885",
        exchangeType: 1,
      }),
    },
    WebSocketImpl: FakeWebSocket,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    reconnectBaseMs: 5,
  });
  await stream.setSubscriptions(["RELIANCE"]);
  const first = FakeWebSocket.instances[0];
  assert.match(first.url, /feedToken=server-feed/);
  first.open();
  assert.equal(JSON.parse(first.sent[0]).action, 1);
  first.close();
  const reconnect = timers.timers.find((timer) => !timer.cleared);
  reconnect.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeWebSocket.instances.length, 2);
  FakeWebSocket.instances[1].open();
  assert.equal(stream.getStatus().connected, true);
  stream.stop();
});

test("stream subscribes to validated NFO options and decodes option tokens", async () => {
  FakeWebSocket.instances = [];
  const timers = makeTimers();
  const stream = new AngelOneStream({
    auth: {
      config: { clientCode: "client", apiKey: "server-key" },
      ensureSession: async () => ({ feedToken: "server-feed" }),
    },
    instruments: {
      get: async (symbol) => ({ symbol, token: "2885", exchangeType: 1 }),
    },
    WebSocketImpl: FakeWebSocket,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await stream.setOptionSubscriptions([{
    symbol: "NIFTY29JAN9926000CE", token: "101", exchangeType: 2,
  }]);
  const socket = FakeWebSocket.instances[0];
  socket.open();
  const subscription = JSON.parse(socket.sent[0]);
  assert.equal(subscription.params.tokenList[0].exchangeType, 2);
  assert.deepEqual(subscription.params.tokenList[0].tokens, ["101"]);
  const tickData = packet();
  tickData.fill(0, 2, 27);
  tickData.write("101", 2);
  let tick;
  stream.on("tick", (value) => { tick = value; });
  socket.dispatch("message", { data: tickData });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tick.symbol, "NIFTY29JAN9926000CE");
  assert.equal(stream.getStatus().subscriptions.includes("NIFTY29JAN9926000CE"), true);
  await assert.rejects(
    stream.setOptionSubscriptions([{ symbol: "BAD", token: "bad", exchangeType: 2 }]),
    /validated/,
  );
  stream.stop();
});
