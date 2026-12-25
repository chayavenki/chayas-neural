import test from "node:test";
import assert from "node:assert/strict";
import { executeGuardedLiveIndexCandidate, executeGuardedLiveIndexExit, upstoxStaticIpMatchesEgress } from "./liveOrderWorkerExecution.js";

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
            collection(child) { return { doc(childId) { return { path: `${path}/${child}/${childId}` }; } }; },
          };
        },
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
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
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
  const broker = {
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
    async placeMarketOrder() { brokerCalls += 1; return { orderId: "broker-order-1" }; },
  };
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
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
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
  const broker = {
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
    async placeMarketOrder() { brokerCalls += 1; return { orderId: "must-not-happen" }; },
  };
  await assert.rejects(() => executeGuardedLiveIndexCandidate(baseArgs(db, broker)), /lease\/fencing token is stale/);
  assert.equal(brokerCalls, 0);
  assert.equal([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")), false);
});



test("guarded worker exit atomically reserves the position and submits SELL despite unavailable daily P&L", async () => {
  const position = {
    uid: "user-1", positionId: "position-1", status: "OPEN", quantity: 25,
    averageEntryPrice: 100, stopPrice: 90, targetPrice: 130,
    contract: {
      instrumentKey: "NSE_FO|OPT1", underlyingKey: "NSE_INDEX|Nifty 50",
      optionType: "CE", segment: "NSE_FO", lotSize: 25,
    },
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
  };
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
    "liveTradingPositions/user-1__position-1": position,
  });
  let brokerCalls = 0;
  const broker = {
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
    async placeMarketOrder(_token, payload) {
      brokerCalls += 1;
      assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").status, "EXIT_PENDING");
      assert.ok([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")));
      assert.equal(payload.transaction_type, "SELL");
      assert.equal(payload.quantity, 25);
      return { orderId: "exit-order-1", raw: { data: { order_id: "exit-order-1" } } };
    },
  };
  const result = await executeGuardedLiveIndexExit({
    db, broker, uid: "user-1", workerId: "worker-1", fencingToken: 3,
    token: "authenticated-upstox-token-long-enough",
    authorization: { uid: "user-1", liveExitEnabled: true, sessionExpiresAt: now + 60_000 },
    cycleId: "exit-cycle-1", sessionDate: "2026-12-28",
    position: { ...position, exitReason: "STOP_LOSS" },
    quote: { instrumentKey: "NSE_FO|OPT1", lastPrice: 80, lastTradeTime: now - 1000 },
    funds: null,
    brokerPositions: [{ instrument_token: "NSE_FO|OPT1", net_quantity: 25 }],
    dailyPnl: null, dailyPnlVerified: false,
    executeEnabled: true, env, now: () => now,
    assertLease: async () => {},
    readinessEvaluator: () => ({ ready: true, reasons: [] }),
  });
  assert.equal(result.status, "SUBMITTED");
  assert.equal(result.orderSent, true);
  assert.equal(brokerCalls, 1);
  const intent = [...db.docs.entries()].find(([path]) => path.startsWith("liveOrderIntents/"))[1];
  assert.equal(intent.positionEffect, "EXIT");
  assert.equal(intent.positionId, "position-1");
  assert.equal(intent.status, "SUBMITTED");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").pendingExitQuantity, 25);
});

test("guarded worker exit refuses a stale or mismatched option quote before reserving the position", async () => {
  const position = {
    uid: "user-1", positionId: "position-1", status: "OPEN", quantity: 25,
    contract: { instrumentKey: "NSE_FO|OPT1", optionType: "CE", segment: "NSE_FO", lotSize: 25 },
  };
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
    "liveTradingPositions/user-1__position-1": position,
  });
  const result = await executeGuardedLiveIndexExit({
    db, broker: { async placeMarketOrder() { throw new Error("must not submit"); } },
    uid: "user-1", workerId: "worker-1", fencingToken: 3,
    token: "authenticated-upstox-token-long-enough",
    authorization: { uid: "user-1", liveExitEnabled: true, sessionExpiresAt: now + 60_000 },
    cycleId: "exit-cycle-2", sessionDate: "2026-12-28",
    position, quote: { instrumentKey: "NSE_FO|OPT2", lastPrice: 80, lastTradeTime: now - 1000 },
    brokerPositions: [{ instrument_token: "NSE_FO|OPT1", net_quantity: 25 }],
    executeEnabled: true, env, now: () => now, assertLease: async () => {},
    readinessEvaluator: () => ({ ready: true, reasons: [] }),
    policyEvaluator: () => ({ ok: true }),
  });
  assert.equal(result.status, "BLOCKED");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").status, "OPEN");
  assert.equal([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")), false);
});


test("Upstox static-IP response must match the configured egress and supports documented masked prefixes", () => {
  assert.equal(upstoxStaticIpMatchesEgress({
    response: { status: "success", data: { primary_ip: "203.0.113.10" } },
    registeredIp: "203.0.113.10", egressIp: "203.0.113.10",
  }), true);
  assert.equal(upstoxStaticIpMatchesEgress({
    response: { status: "success", data: { primary_ip: "203.0.*.*" } },
    registeredIp: "203.0.113.10", egressIp: "203.0.113.10",
  }), true);
  assert.equal(upstoxStaticIpMatchesEgress({
    response: { status: "success", data: { primary_ip: "203.0.*.*" } },
    registeredIp: "203.0.113.10", egressIp: "198.51.100.20",
  }), false);
  assert.equal(upstoxStaticIpMatchesEgress({
    response: { status: "error", data: { primary_ip: "203.0.113.10" } },
    registeredIp: "203.0.113.10", egressIp: "203.0.113.10",
  }), false);
});

test("worker order submission blocks when Upstox registered static IP differs from egress", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
  });
  let brokerCalls = 0;
  const broker = {
    async getStaticIp() { return { status: "success", data: { primary_ip: "198.51.100.20" } }; },
    async placeMarketOrder() { brokerCalls += 1; return { orderId: "must-not-happen" }; },
  };
  const result = await executeGuardedLiveIndexCandidate(baseArgs(db, broker));
  assert.equal(result.status, "BLOCKED");
  assert.match(result.reason, /static IP does not match/);
  assert.equal(brokerCalls, 0);
  assert.equal([...db.docs.keys()].some((path) => path.startsWith("liveOrderIntents/")), false);
});


test("definite Upstox SELL rejection releases EXIT_PENDING position for a later protective cycle", async () => {
  const position = {
    uid: "user-1", positionId: "position-rejected", status: "OPEN", quantity: 25,
    averageEntryPrice: 100, stopPrice: 90, targetPrice: 130,
    contract: {
      instrumentKey: "NSE_FO|OPT1", underlyingKey: "NSE_INDEX|Nifty 50",
      optionType: "CE", segment: "NSE_FO", lotSize: 25,
    },
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
  };
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: now + 30_000 },
    "liveTradingPositions/user-1__position-rejected": position,
  });
  const broker = {
    async getStaticIp() { return { status: "success", data: { primary_ip: env.UPSTOX_REGISTERED_STATIC_IP } }; },
    async placeMarketOrder() {
      const error = new Error("RMS rejected order");
      error.status = 400;
      error.payload = { errors: [{ message: "RMS rejected order" }] };
      throw error;
    },
  };
  const result = await executeGuardedLiveIndexExit({
    db, broker, uid: "user-1", workerId: "worker-1", fencingToken: 3,
    token: "authenticated-upstox-token-long-enough",
    authorization: { uid: "user-1", liveExitEnabled: true, sessionExpiresAt: now + 60_000 },
    cycleId: "exit-cycle-rejected", sessionDate: "2026-12-28",
    position: { ...position, exitReason: "STOP_LOSS" },
    quote: { instrumentKey: "NSE_FO|OPT1", lastPrice: 80, lastTradeTime: now - 1000 },
    brokerPositions: [{ instrument_token: "NSE_FO|OPT1", net_quantity: 25 }],
    executeEnabled: true, env, now: () => now, assertLease: async () => {},
    readinessEvaluator: () => ({ ready: true, reasons: [] }),
    policyEvaluator: () => ({ ok: true }),
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-rejected").status, "OPEN");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-rejected").pendingExitQuantity, 0);
  assert.equal(db.docs.get("liveOrderIntents/" + Object.keys(Object.fromEntries(db.docs)).find((key) => key.startsWith("liveOrderIntents/")).split("/")[1]).status, "REJECTED");
});
