import test from "node:test";
import assert from "node:assert/strict";
import { createAuthorizedSessionReconciliationProcessor } from "./liveSessionReconciliationWorker.js";

function memoryFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  let queue = Promise.resolve();
  return {
    docs,
    collection(name) {
      return {
        doc(id) {
          const path = `${name}/${id}`;
          return {
            id, path,
            collection(child) {
              return { doc(childId) { return { path: `${path}/${child}/${childId}` }; } };
            },
          };
        },
        where(field, operator, value) {
          return {
            limit() {
              return {
                async get() {
                  const prefix = `${name}/`;
                  const rows = [...docs.entries()]
                    .filter(([path, item]) => path.startsWith(prefix) && path.split("/").length === 2
                      && (operator !== "==" || item?.[field] === value));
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
    runTransaction(callback) {
      const run = queue.then(async () => {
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
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

const settings = {
  uid: "user-1", liveAlgoEnabled: true, liveExitEnabled: true,
  sessionExpiresAt: 5000, brokerUserId: "upstox-1",
};
const intent = {
  uid: "user-1", requestId: "request-0001", orderId: "order-1",
  instrumentKey: "NSE_FO|OPT1", transactionType: "BUY", quantity: 10,
  positionId: "position-1", positionEffect: "ENTRY", status: "SUBMITTED",
};
const broker = {
  async getProfile() { return { user_id: "upstox-1" }; },
  async getOrderBook() {
    return [{
      order_id: "order-1", instrument_token: "NSE_FO|OPT1",
      transaction_type: "BUY", quantity: 10, filled_quantity: 10,
      pending_quantity: 0, status: "complete",
    }];
  },
  async getTradeBook() {
    return [{
      trade_id: "trade-0001", order_id: "order-1",
      transaction_type: "BUY", quantity: 10, average_price: 100,
    }];
  },
};

test("authorized-session processor verifies identity and reconciles broker fills under lease", async () => {
  const settingsId = "settings-1";
  const db = memoryFirestore({
    [`brokerSettings/${settingsId}`]: settings,
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: 9000 },
    "liveOrderIntents/intent-1": intent,
  });
  let leaseAssertions = 0;
  let strategyCalls = 0;
  const callbackOrder = [];
  const process = createAuthorizedSessionReconciliationProcessor({
    db, broker, loadToken: async () => ({ token: "valid-upstox-token-long-enough", userId: "upstox-1", expiresAt: 4000 }),
    runExitCycle: async () => { callbackOrder.push("exit"); return { status: "EXIT_HOLD" }; },
    runStrategyCycle: async ({ token }) => { strategyCalls += 1; callbackOrder.push("strategy"); assert.equal(token, "valid-upstox-token-long-enough"); return { status: "HOLD" }; },
    now: () => 1000, logger: { error() {} },
  });
  const result = await process({
    uid: "user-1", authorization: settings, settingsId, workerId: "worker-1", fencingToken: 3,
    assertLease: async () => { leaseAssertions += 1; },
  });
  assert.equal(result.status, "RECONCILED");
  assert.equal(result.strategyCycle.status, "HOLD");
  assert.equal(result.exitCycle.status, "EXIT_HOLD");
  assert.deepEqual(callbackOrder, ["exit", "strategy"]);
  assert.equal(strategyCalls, 1);
  assert.equal(result.reconciledIntents, 1);
  assert.equal(leaseAssertions, 5, "lease is revalidated around broker reads, intent reconciliation, and both strategy cycles");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").quantity, 10);
  assert.equal(db.docs.get("liveOrderIntents/intent-1").status, "FILLED");
});

test("authorized-session processor revokes stale or mismatched stored broker credentials", async () => {
  const settingsId = "settings-1";
  const db = memoryFirestore({ [`brokerSettings/${settingsId}`]: settings });
  const process = createAuthorizedSessionReconciliationProcessor({
    db, broker, loadToken: async () => ({ token: "other-account-token-long-enough", userId: "wrong-user", expiresAt: 4000 }),
    now: () => 1000, logger: { error() {} },
  });
  const result = await process({
    uid: "user-1", authorization: settings, settingsId, workerId: "worker-1", fencingToken: 3,
    assertLease: async () => {},
  });
  assert.equal(result.status, "REVOKED");
  assert.equal(db.docs.get(`brokerSettings/${settingsId}`).liveAlgoEnabled, false);
  assert.equal(db.docs.get(`brokerSettings/${settingsId}`).liveExitEnabled, false);
});

test("authorized-session processor revokes app sessions after expiry", async () => {
  const settingsId = "settings-1";
  const db = memoryFirestore({ [`brokerSettings/${settingsId}`]: settings });
  const process = createAuthorizedSessionReconciliationProcessor({
    db, broker, loadToken: async () => { throw new Error("must not load token"); },
    now: () => 6000, logger: { error() {} },
  });
  const result = await process({
    uid: "user-1", authorization: settings, settingsId, workerId: "worker-1", fencingToken: 3,
    assertLease: async () => {},
  });
  assert.equal(result.status, "REVOKED");
  assert.equal(db.docs.get(`brokerSettings/${settingsId}`).liveAlgoEnabled, false);
});


test("exit-only authorization does not evaluate new index entry candidates", async () => {
  const settingsId = "settings-exit-only";
  const exitOnly = { ...settings, liveAlgoEnabled: false, liveExitEnabled: true };
  const db = memoryFirestore({ [`brokerSettings/${settingsId}`]: exitOnly });
  let strategyCalls = 0;
  let exitCalls = 0;
  const process = createAuthorizedSessionReconciliationProcessor({
    db, broker, loadToken: async () => ({ token: "valid-upstox-token-long-enough", userId: "upstox-1", expiresAt: 4000 }),
    runExitCycle: async () => { exitCalls += 1; return { status: "EXIT_HOLD" }; },
    runStrategyCycle: async () => { strategyCalls += 1; return { status: "SHOULD_NOT_RUN" }; },
    now: () => 1000, logger: { error() {} },
  });
  const result = await process({
    uid: "user-1", authorization: exitOnly, settingsId, workerId: "worker-1", fencingToken: 3,
    assertLease: async () => {},
  });
  assert.equal(result.status, "RECONCILED");
  assert.equal(result.strategyCycle, null);
  assert.equal(result.exitCycle.status, "EXIT_HOLD");
  assert.equal(exitCalls, 1);
  assert.equal(strategyCalls, 0);
});


test("session processor recovers an ambiguous submission using its unique broker tag", async () => {
  const settingsId = "settings-tagged";
  const taggedIntent = {
    ...intent, orderId: undefined, brokerTag: "a1234567890123456789", status: "UNKNOWN",
  };
  const db = memoryFirestore({
    [`brokerSettings/${settingsId}`]: settings,
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 3, expiresAt: 9000 },
    "liveOrderIntents/intent-tagged": taggedIntent,
  });
  const taggedBroker = {
    ...broker,
    async getOrderBook() { return [{ ...await broker.getOrderBook().then((items) => items[0]), tag: "a1234567890123456789" }]; },
  };
  const process = createAuthorizedSessionReconciliationProcessor({
    db, broker: taggedBroker,
    loadToken: async () => ({ token: "valid-upstox-token-long-enough", userId: "upstox-1", expiresAt: 4000 }),
    now: () => 1000, logger: { error() {} },
  });
  const result = await process({
    uid: "user-1", authorization: settings, settingsId, workerId: "worker-1", fencingToken: 3,
    assertLease: async () => {},
  });
  assert.equal(result.reconciledIntents, 1);
  assert.equal(db.docs.get("liveOrderIntents/intent-tagged").orderId, "order-1");
  assert.equal(db.docs.get("liveOrderIntents/intent-tagged").status, "FILLED");
  assert.equal(db.docs.get("liveTradingPositions/user-1__position-1").quantity, 10);
});
