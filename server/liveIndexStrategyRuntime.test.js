import test from "node:test";
import assert from "node:assert/strict";
import { createLiveIndexStrategyRuntime } from "./liveIndexStrategyRuntime.js";

function memoryFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  return {
    docs,
    collection(name) {
      return {
        doc(id) {
          const path = `${name}/${id}`;
          return {
            path,
            async get() {
              const value = docs.get(path);
              return { exists: value !== undefined, data: () => value, get: (field) => value?.[field] };
            },
          };
        },
        where(field, operator, value) {
          return {
            limit(maximum) {
              return {
                async get() {
                  const prefix = `${name}/`;
                  const rows = [...docs.entries()].filter(([path, item]) =>
                    path.startsWith(prefix) && path.split("/").length === 2
                    && (operator !== "==" || item?.[field] === value)).slice(0, maximum);
                  return { docs: rows.map(([path, data]) => ({
                    id: path.slice(prefix.length), data: () => data,
                  })) };
                },
              };
            },
          };
        },
      };
    },
    async runTransaction(callback) {
      const writes = [];
      const tx = {
        async get(ref) {
          const value = docs.get(ref.path);
          return { exists: value !== undefined, data: () => value, get: (field) => value?.[field] };
        },
        set(ref, value) { writes.push([ref.path, structuredClone(value)]); },
        create(ref, value) {
          if (docs.has(ref.path)) throw new Error("document already exists");
          writes.push([ref.path, structuredClone(value)]);
        },
      };
      const result = await callback(tx);
      for (const [path, value] of writes) docs.set(path, value);
      return result;
    },
  };
}

function rows(count, intervalMs, now) {
  return Array.from({ length: count }, (_, index) => {
    const time = now - (count - index) * intervalMs;
    const close = 25_000 + index;
    return [new Date(time).toISOString(), close - 1, close + 2, close - 2, close, 1000, 0];
  });
}

test("live index runtime persists models, reconciled P&L and a HOLD cycle without submitting orders", async () => {
  const now = Date.parse("2026-12-28T10:00:00+05:30");
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 2, expiresAt: now + 60_000 },
  });
  const fiveMinuteRows = rows(60, 5 * 60_000, now);
  const dailyRows = rows(25, 24 * 60 * 60_000, now);
  const calls = [];
  const broker = {
    async getMarketQuotes(_token, keys) {
      calls.push("quotes");
      return Object.fromEntries(keys.map((key) => [key, {
        instrumentKey: key, lastPrice: 25_000, previousClose: 24_900, netChange: 100,
        lastTradeTime: now - 1000, receivedAt: now, volume: 100_000,
      }]));
    },
    async getIntradayCandles() { return fiveMinuteRows.slice(-3); },
    async getHistoricalCandles(_token, _key, options) {
      return options.unit === "minutes" ? fiveMinuteRows : dailyRows;
    },
    async getPositions() { return []; },
    async getOrderBook() { return []; },
    async getTradeBook() { return []; },
    async getFunds() { return { equity: { available_margin: 50_000 } }; },
    async getSessionCharges() {
      return { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } };
    },
  };
  const runtime = createLiveIndexStrategyRuntime({
    db, broker, fetchInstrumentMaster: async () => [],
    now: () => now,
  });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough", assertLease: async () => {},
  });
  assert.equal(result.status, "HOLD");
  assert.equal(result.selected.length, 0);
  assert.ok(calls.includes("quotes"));
  assert.ok([...db.docs.keys()].some((key) => key.startsWith("liveIndexModelStates/")));
  assert.ok([...db.docs.keys()].some((key) => key.startsWith("liveTradingPnl/")));
  assert.ok([...db.docs.keys()].some((key) => key.startsWith("liveStrategyCycles/")));
  assert.equal(calls.includes("placeMarketOrder"), false);
});

test("live index runtime stops before broker reads when market session is closed", async () => {
  const db = memoryFirestore();
  let brokerCalls = 0;
  const runtime = createLiveIndexStrategyRuntime({
    db, broker: { async getMarketQuotes() { brokerCalls += 1; } },
    fetchInstrumentMaster: async () => [],
    now: () => Date.parse("2026-12-26T18:00:00+05:30"),
  });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 1,
    token: "authenticated-upstox-token-long-enough", assertLease: async () => {},
  });
  assert.equal(result.status, "MARKET_CLOSED");
  assert.equal(brokerCalls, 0);
});


test("live index runtime blocks a second candidate while a bot BUY intent is unresolved", async () => {
  const now = Date.parse("2026-12-28T10:00:00+05:30");
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 2, expiresAt: now + 60_000 },
    "liveOrderIntents/pending-entry": {
      uid: "user-1", transactionType: "BUY", status: "SUBMITTED",
      requestId: "request-pending", quantity: 25,
    },
  });
  const fiveMinuteRows = rows(60, 5 * 60_000, now);
  const dailyRows = rows(25, 24 * 60 * 60_000, now);
  const broker = {
    async getMarketQuotes(_token, keys) {
      return Object.fromEntries(keys.map((key) => [key, {
        instrumentKey: key, lastPrice: 25_000, previousClose: 24_900,
        lastTradeTime: now - 1000, receivedAt: now, volume: 100_000,
      }]));
    },
    async getIntradayCandles() { return fiveMinuteRows.slice(-3); },
    async getHistoricalCandles(_token, _key, options) {
      return options.unit === "minutes" ? fiveMinuteRows : dailyRows;
    },
    async getPositions() { return []; },
    async getOrderBook() { return []; },
    async getTradeBook() { return []; },
    async getFunds() { return { equity: { available_margin: 50_000 } }; },
    async getSessionCharges() {
      return { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } };
    },
  };
  const runtime = createLiveIndexStrategyRuntime({
    db, broker, fetchInstrumentMaster: async () => [], now: () => now,
  });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough", assertLease: async () => {},
  });
  assert.equal(result.status, "POSITION_ALREADY_OPEN");
  assert.equal(result.selected.length, 0);
  assert.match(result.rejected[0].reason, /entry order is still unresolved/);
});


test("live index runtime blocks candidates while any broker order remains active", async () => {
  const now = Date.parse("2026-12-28T10:00:00+05:30");
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 2, expiresAt: now + 60_000 },
  });
  const fiveMinuteRows = rows(60, 5 * 60_000, now);
  const dailyRows = rows(25, 24 * 60 * 60_000, now);
  const broker = {
    async getMarketQuotes(_token, keys) {
      return Object.fromEntries(keys.map((key) => [key, {
        instrumentKey: key, lastPrice: 25_000, lastTradeTime: now - 1000, receivedAt: now,
      }]));
    },
    async getIntradayCandles() { return fiveMinuteRows.slice(-3); },
    async getHistoricalCandles(_token, _key, options) {
      return options.unit === "minutes" ? fiveMinuteRows : dailyRows;
    },
    async getPositions() { return []; },
    async getOrderBook() { return [{ order_id: "manual-order-1", status: "open", quantity: 25, filled_quantity: 0, pending_quantity: 25 }]; },
    async getTradeBook() { return []; },
    async getFunds() { return { equity: { available_margin: 50_000 } }; },
    async getSessionCharges() {
      return { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } };
    },
  };
  const runtime = createLiveIndexStrategyRuntime({
    db, broker, fetchInstrumentMaster: async () => [], now: () => now,
  });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough", assertLease: async () => {},
  });
  assert.equal(result.status, "BROKER_ORDER_PENDING");
  assert.equal(result.selected.length, 0);
});
