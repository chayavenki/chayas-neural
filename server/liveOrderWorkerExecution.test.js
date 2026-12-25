import test from "node:test";
import assert from "node:assert/strict";
import { executeGuardedLiveIndexCandidate } from "./liveOrderWorkerExecution.js";

function memoryFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  return {
    docs,
    collection(name) {
      return {
        doc(id) { return { path: `${name}/${id}` }; },
      };
    },
    async runTransaction(callback) {
      const writes = [];
      const tx = {
        async get(ref) {
          const value = docs.get(ref.path);
          return { exists: value !== undefined, data: () => value };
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

const now = 1_800_000_000_000;
const env = {
  LIVE_TRADING_ENABLED: "true",
  LIVE_TRADING_AUTOMATION_ENABLED: "true",
  LIVE_TRADING_SERVER_WORKER_READY: "true",
  LIVE_TRADING_MAX_LOTS: "1",
  LIVE_TRADING_MAX_ORDER_VALUE_INR: "10000",
  LIVE_TRADING_MAX_DAILY_LOSS_INR: "2000",
  LIVE_TRADING_MAX_OPEN_POSITIONS: "1",
  UPSTOX_LIVE_TRADING_ENABLED: "true",
  UPSTOX_ALGO_COMPLIANCE_APPROVED: "true",
  UPSTOX_STATIC_IP_VERIFIED: "true",
  UPSTOX_REGISTERED_STATIC_IP: "203.0.113.10",
  UPSTOX_EGRESS_STATIC_IP: "203.0.113.10",
};
const candidate = {
  symbol: "NIFTY",
  decision: { action: "BUY_CE" },
  contract: {
    instrumentKey: "NSE_FO|OPT1", segment: "NSE_FO", optionType: "CE", lotSize: 25,
  },
  optionQuote: { lastPrice: 100, lastTradeTime: now - 1000 },
  tradePlan: { quantity: 25, riskPerUnit: 10, targetR: 3 },
};
const authorization = { uid: "user-1", liveAlgoEnabled: true, sessionExpiresAt: now + 60_000 };
const readinessEvaluator = () => ({ ready: true, reasons: [] });
const policyEvaluator = () => ({ ok: true, price: 100 });

function baseArgs(db, broker) {
  return {
    db, broker, uid: "user-1", workerId: "worker-1", fencingToken: 3,
    token: "authenticated-upstox-token-long-enough", authorization,
    cycleId: "cycle-123", sessionDate: "2026-12-28", candidate,
    funds: { equity: { available_margin: 50_000 } }, positions: [],
    dailyPnl: 0, dailyPnlVerified: true, executeEnabled: true,
    env, now: () => now, assertLease: async () => {},
    readinessEvaluator, policyEvaluator,
  };
}

test("worker execution persists a deterministic bot-owned intent before submitting Upstox order", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = {
    async placeMarketOrder(_token, payload) {
      brokerCalls += 1;
      assert.ok([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")));
      assert.equal(payload.transaction_type, "BUY");
      assert.equal(payload.quantity, 25);
      assert.equal(payload.tag.length, 20);
      return { orderId: "broker-order-1", raw: { data: { order_id: "broker-order-1" } } };
    },
  };
  const result = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  assert.equal(result.status, "SUBMITTED");
  assert.equal(result.orderSent, true);
  assert.equal(brokerCalls, 1);
  const intent = [...db.docs.entries()].find(([path]) => path.startsWith("liveOrderIntents/"))[1];
  assert.equal(intent.orderId, "broker-order-1");
  assert.equal(intent.positionEffect, "ENTRY");
  assert.equal(intent.transactionType, "BUY");
  assert.equal(intent.status, "SUBMITTED");
});

test("same strategy cycle is idempotent and never resubmits an existing intent", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = { async placeMarketOrder() { brokerCalls += 1; return { orderId: "broker-order-1" }; } };
  const first = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  const second = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  assert.equal(first.status, "SUBMITTED");
  assert.equal(second.duplicate, true);
  assert.equal(second.orderId, "broker-order-1");
  assert.equal(brokerCalls, 1);
});

test("ambiguous broker response is UNKNOWN and a later cycle retry is suppressed", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = {
    async placeMarketOrder() {
      brokerCalls += 1;
      const error = new Error("network timeout");
      error.status = 0;
      throw error;
    },
  };
  const first = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  const second = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  assert.equal(first.status, "UNKNOWN");
  assert.equal(first.orderSent, null);
  assert.equal(second.status, "UNKNOWN");
  assert.equal(second.duplicate, true);
  assert.equal(brokerCalls, 1);
});

test("production readiness lock prevents any worker order even when environment flags are set", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = { async placeMarketOrder() { brokerCalls += 1; return { orderId: "must-not-happen" }; } };
  const args = baseArgs(db, broker);
  delete args.readinessEvaluator;
  delete args.policyEvaluator;
  const result = await executeGuardedLiveIndexCandidate(args);
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.orderSent, false);
  assert.equal(brokerCalls, 0);
  assert.equal([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")), false);
});

test("worker execution refuses a stale lease before creating an order intent", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 4, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = { async placeMarketOrder() { brokerCalls += 1; return { orderId: "must-not-happen" }; } };
  await assert.rejects(() => executeGuardedLiveIndexCandidate(baseArgs(db, broker)), /lease\/fencing token is stale/);
  assert.equal(brokerCalls, 0);
  assert.equal([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")), false);
});
