import test from "node:test";
import assert from "node:assert/strict";
import { persistReconciledOrderFills } from "./livePositionReconciliation.js";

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

const lease = { owner: "worker-1", fencingToken: 7, expiresAt: 9999999999999 };

test("reconciled entry fills persist once and duplicate broker trades are idempotent", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  const intent = {
    positionId: "position-1", positionEffect: "ENTRY", transactionType: "BUY",
    requestId: "entry-request-1", quantity: 10,
    contract: { instrumentKey: "NSE_FO|OPT1", segment: "NSE_FO", optionType: "CE", lotSize: 25 },
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
  };
  const reconciliation = {
    status: "FILLED", terminal: true,
    fills: [
      { tradeId: "trade-entry-1", quantity: 4, price: 100 },
      { tradeId: "trade-entry-2", quantity: 6, price: 110 },
    ],
  };
  const first = await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7, intent, reconciliation,
    now: () => 1000,
  });
  const second = await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7, intent, reconciliation,
    now: () => 1000,
  });
  const position = db.docs.get("liveTradingPositions/user-1__position-1");
  assert.equal(position.quantity, 10);
  assert.equal(position.averageEntryPrice, 106);
  assert.equal(position.stopPrice, 96);
  assert.equal(position.targetPrice, 136);
  assert.equal(position.contract.instrumentKey, "NSE_FO|OPT1");
  assert.equal(first.applied.length, 2);
  assert.ok(second.applied.every((item) => item.duplicate));
});

test("partially filled then cancelled exit persists actual fills and releases unfilled reservation", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7,
    intent: { positionId: "position-2", positionEffect: "ENTRY", transactionType: "BUY", requestId: "entry-2", quantity: 10 },
    reconciliation: { status: "FILLED", terminal: true, fills: [{ tradeId: "entry-trade-2", quantity: 10, price: 100 }] },
    now: () => 1000,
  });
  await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7,
    intent: { positionId: "position-2", positionEffect: "EXIT", transactionType: "SELL", requestId: "exit-request-2", quantity: 10 },
    reconciliation: {
      status: "PARTIALLY_FILLED", terminal: true, reason: "Cancelled remainder",
      fills: [{ tradeId: "exit-trade-2", quantity: 4, price: 125 }],
    },
    now: () => 2000,
  });
  const position = db.docs.get("liveTradingPositions/user-1__position-2");
  assert.equal(position.quantity, 6);
  assert.equal(position.realizedPnl, 100);
  assert.equal(position.status, "OPEN");
  assert.equal(position.pendingExitQuantity, 0);
});


test("rejected exit releases its pending reservation without changing position quantity", async () => {
  const db = memoryFirestore();
  db.docs.set("liveTradingWorkerLeases/user-1", lease);
  await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7,
    intent: { positionId: "position-3", positionEffect: "ENTRY", transactionType: "BUY", requestId: "entry-3", quantity: 5 },
    reconciliation: { status: "FILLED", terminal: true, fills: [{ tradeId: "entry-trade-3", quantity: 5, price: 100 }] },
    now: () => 1000,
  });
  await persistReconciledOrderFills({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 7,
    intent: { positionId: "position-3", positionEffect: "EXIT", transactionType: "SELL", requestId: "exit-request-3", quantity: 5 },
    reconciliation: { status: "REJECTED", terminal: true, reason: "RMS rejected", fills: [] },
    now: () => 2000,
  });
  const position = db.docs.get("liveTradingPositions/user-1__position-3");
  assert.equal(position.quantity, 5);
  assert.equal(position.status, "OPEN");
  assert.equal(position.pendingExitQuantity, 0);
});
