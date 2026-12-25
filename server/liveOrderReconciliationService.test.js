import test from "node:test";
import assert from "node:assert/strict";
import { reconcileAndPersistLiveOrderIntent } from "./liveOrderReconciliationService.js";

function memoryFirestore() {
  const docs = new Map();
  return {
    docs,
    collection(name) {
      return {
        doc(id) {
          const path = `${name}/${id}`;
          return {
            path,
            collection(child) {
              return { doc(childId) { return { path: `${path}/${child}/${childId}` }; } };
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

const lease = { owner: "worker-1", fencingToken: 9, expiresAt: 9999999999999 };
const baseIntent = {
  requestId: "request-0001", orderId: "broker-order-1", instrumentKey: "NSE_FO|OPT1",
  transactionType: "BUY", quantity: 10, positionId: "position-1", positionEffect: "ENTRY",
};
const order = (overrides = {}) => ({
  order_id: "broker-order-1", instrument_token: "NSE_FO|OPT1",
  transaction_type: "BUY", quantity: 10, filled_quantity: 10, pending_quantity: 0,
  status: "complete", ...overrides,
});
const trade = (overrides = {}) => ({
  trade_id: "trade-0001", order_id: "broker-order-1",
  transaction_type: "BUY", quantity: 10, average_price: 101, ...overrides,
});

test("leased reconciler applies broker fills and advances durable intent status", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  const intentRef = db.collection("liveOrderIntents").doc("intent-1");
  db.docs.set(intentRef.path, { ...baseIntent, status: "SUBMITTED" });
  const result = await reconcileAndPersistLiveOrderIntent({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 9,
    intent: baseIntent, intentRef, brokerOrders: [order()], brokerTrades: [trade()],
    now: () => 1000,
  });
  assert.equal(result.status, "FILLED");
  assert.equal(result.positionUpdated, true);
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").quantity, 10);
  assert.equal(db.docs.get(intentRef.path).filledQuantity, 10);
  assert.equal(db.docs.get(intentRef.path).status, "FILLED");
});

test("leased reconciler leaves missing broker orders unknown and does not invent a rejection", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  const intentRef = db.collection("liveOrderIntents").doc("intent-1");
  db.docs.set(intentRef.path, { ...baseIntent, status: "UNKNOWN" });
  const result = await reconcileAndPersistLiveOrderIntent({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 9,
    intent: baseIntent, intentRef, brokerOrders: [], brokerTrades: [], now: () => 1000,
  });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.positionUpdated, false);
  assert.equal(db.docs.get(intentRef.path).status, "UNKNOWN");
  assert.equal(db.docs.has("liveTradingPositions/user-1__position-1"), false);
});

test("leased reconciler refuses to attach actual broker fills to an unmapped position", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  const intent = { ...baseIntent, positionId: undefined, positionEffect: undefined };
  const result = await reconcileAndPersistLiveOrderIntent({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 9,
    intent, brokerOrders: [order()], brokerTrades: [trade()], now: () => 1000,
  });
  assert.equal(result.status, "UNMAPPED_POSITION");
  assert.equal(result.positionUpdated, false);
  assert.equal(db.docs.has("liveTradingPositions/user-1__position-1"), false);
});
