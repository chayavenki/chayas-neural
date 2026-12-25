import test from "node:test";
import assert from "node:assert/strict";
import { reduceLivePosition, persistLiveExitIntentAndRequest } from "./livePositionStore.js";

const entry = (eventId, quantity, averagePrice) => ({
  type: "ENTRY_FILL", eventId, brokerTradeId: "broker-" + eventId, quantity, averagePrice,
});
const exit = (eventId, quantity, averagePrice) => ({
  type: "EXIT_FILL", eventId, brokerTradeId: "broker-" + eventId, quantity, averagePrice,
});

test("position reducer aggregates partial entry fills using weighted average price", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, entry("entry-0002", 5, 130)).position;
  assert.equal(p.quantity, 15);
  assert.equal(p.averageEntryPrice, 110);
  assert.equal(p.status, "OPEN");
});

test("position reducer makes repeated event IDs idempotent", () => {
  const event = entry("entry-0001", 10, 100);
  const first = reduceLivePosition(null, event).position;
  const duplicate = reduceLivePosition(first, event);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.position.quantity, 10);
});

test("position reducer tracks partial exits and realized P&L from actual fill prices", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, { type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 10, requestId: "exit-req-001" }).position;
  p = reduceLivePosition(p, exit("exitfill-001", 4, 125)).position;
  assert.equal(p.quantity, 6);
  assert.equal(p.realizedPnl, 100);
  assert.equal(p.status, "EXIT_PENDING");
  p = reduceLivePosition(p, exit("exitfill-002", 6, 90)).position;
  assert.equal(p.quantity, 0);
  assert.equal(p.realizedPnl, 40);
  assert.equal(p.status, "CLOSED");
});

test("position reducer rejects over-exits and entry fills after exit begins", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 5, 100)).position;
  p = reduceLivePosition(p, { type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 5 }).position;
  assert.throws(() => reduceLivePosition(p, entry("entry-0002", 1, 100)), /after an exit/);
  assert.throws(() => reduceLivePosition(p, exit("exitfill-001", 6, 110)), /exceeds/);
});

test("position reducer deduplicates a broker trade even if a new event ID is supplied", () => {
  const first = reduceLivePosition(null, {
    type: "ENTRY_FILL", eventId: "entry-event-001", brokerTradeId: "broker-trade-unique",
    quantity: 5, averagePrice: 100,
  }).position;
  const duplicate = reduceLivePosition(first, {
    type: "ENTRY_FILL", eventId: "entry-event-002", brokerTradeId: "broker-trade-unique",
    quantity: 5, averagePrice: 100,
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.position.quantity, 5);
});

test("position reducer does not permit replacing an outstanding exit request", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, {
    type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 5, requestId: "exit-req-001",
  }).position;
  assert.throws(() => reduceLivePosition(p, {
    type: "EXIT_REQUESTED", eventId: "request-0002", quantity: 10, requestId: "exit-req-002",
  }), /only be requested for an open position/);
});


test("cancelling the unfilled remainder of an exit reopens the remaining position", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, {
    type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 10, requestId: "exit-req-001",
  }).position;
  p = reduceLivePosition(p, exit("exitfill-001", 4, 120)).position;
  assert.equal(p.status, "EXIT_PENDING");
  p = reduceLivePosition(p, {
    type: "EXIT_CANCELLED", eventId: "cancel-0001", reason: "Broker cancelled remainder",
  }).position;
  assert.equal(p.status, "OPEN");
  assert.equal(p.quantity, 6);
  assert.equal(p.pendingExitQuantity, 0);
});


test("entry fills persist the option contract and recompute stop/target from actual weighted fill price", () => {
  const contract = {
    instrumentKey: "NSE_FO|OPT1", underlyingKey: "NSE_INDEX|Nifty 50",
    optionType: "CE", segment: "NSE_FO", lotSize: 25,
  };
  const strategyPlan = { riskPerUnit: 10, targetR: 3 };
  let position = reduceLivePosition(null, {
    ...entry("entry-0001", 10, 100), contract, strategyPlan,
  }).position;
  assert.equal(position.stopPrice, 90);
  assert.equal(position.targetPrice, 130);
  position = reduceLivePosition(position, {
    ...entry("entry-0002", 5, 120), contract, strategyPlan,
  }).position;
  assert.equal(position.averageEntryPrice, 106.66666666666667);
  assert.equal(position.stopPrice, 96.65);
  assert.equal(position.targetPrice, 136.65);
  assert.equal(position.contract.instrumentKey, "NSE_FO|OPT1");
});

test("entry fills cannot replace the original contract or risk plan", () => {
  let position = reduceLivePosition(null, {
    ...entry("entry-0001", 10, 100),
    contract: { instrumentKey: "NSE_FO|OPT1" },
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
  }).position;
  assert.throws(() => reduceLivePosition(position, {
    ...entry("entry-0002", 5, 100),
    contract: { instrumentKey: "NSE_FO|OPT2" },
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
  }), /cannot change its option contract/);
  assert.throws(() => reduceLivePosition(position, {
    ...entry("entry-0003", 5, 100),
    contract: { instrumentKey: "NSE_FO|OPT1" },
    strategyPlan: { riskPerUnit: 12, targetR: 3 },
  }), /original risk plan cannot be replaced/);
});


function exitIntentDb(initial = {}) {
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

test("exit intent and EXIT_PENDING reservation are created atomically and idempotently", async () => {
  const db = exitIntentDb({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 7, expiresAt: 9000 },
    "liveTradingPositions/user-1__position-1": {
      uid: "user-1", positionId: "position-1", status: "OPEN",
      quantity: 25, averageEntryPrice: 100, appliedEventIds: [], appliedBrokerTradeIds: [],
    },
  });
  const intentRef = db.collection("liveOrderIntents").doc("intent-1");
  const intent = {
    uid: "user-1", requestId: "exit-request-1", fingerprint: "fingerprint-1",
    positionId: "position-1", positionEffect: "EXIT", transactionType: "SELL", quantity: 25,
  };
  const event = {
    type: "EXIT_REQUESTED", eventId: "exit-request:exit-request-1",
    requestId: "exit-request-1", quantity: 25,
  };
  const args = {
    db, uid: "user-1", positionId: "position-1", workerId: "worker-1",
    fencingToken: 7, intent, intentRef, event, now: () => 1000,
  };
  const first = await persistLiveExitIntentAndRequest(args);
  const second = await persistLiveExitIntentAndRequest(args);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").status, "EXIT_PENDING");
  assert.ok(db.docs.has("liveOrderIntents/intent-1"));
  assert.ok(db.docs.has("liveTradingPositions/user-1__position-1/events/exit-request:exit-request-1"));
});

test("atomic exit intent creation refuses stale leases and over-exit quantities", async () => {
  const basePosition = {
    uid: "user-1", positionId: "position-1", status: "OPEN",
    quantity: 10, averageEntryPrice: 100, appliedEventIds: [], appliedBrokerTradeIds: [],
  };
  const intent = {
    uid: "user-1", requestId: "exit-request-2", fingerprint: "fingerprint-2",
    positionId: "position-1", positionEffect: "EXIT", transactionType: "SELL", quantity: 15,
  };
  const event = {
    type: "EXIT_REQUESTED", eventId: "exit-request:exit-request-2",
    requestId: "exit-request-2", quantity: 15,
  };
  const staleDb = exitIntentDb({
    "liveTradingWorkerLeases/user-1": { owner: "other-worker", fencingToken: 7, expiresAt: 9000 },
    "liveTradingPositions/user-1__position-1": basePosition,
  });
  await assert.rejects(() => persistLiveExitIntentAndRequest({
    db: staleDb, uid: "user-1", positionId: "position-1", workerId: "worker-1",
    fencingToken: 7, intent, intentRef: staleDb.collection("liveOrderIntents").doc("intent-2"), event, now: () => 1000,
  }), /lease\/fencing token is stale/);
  const validDb = exitIntentDb({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 7, expiresAt: 9000 },
    "liveTradingPositions/user-1__position-1": basePosition,
  });
  await assert.rejects(() => persistLiveExitIntentAndRequest({
    db: validDb, uid: "user-1", positionId: "position-1", workerId: "worker-1",
    fencingToken: 7, intent, intentRef: validDb.collection("liveOrderIntents").doc("intent-2"), event, now: () => 1000,
  }), /exceeds the open bot-owned position/);
  assert.equal(validDb.docs.has("liveOrderIntents/intent-2"), false);
});
