import test from "node:test";
import assert from "node:assert/strict";
import { buildBrokerSessionPnlLedger, calculateVerifiedSessionPnl, createLiveTradingWorker, formatUpstoxSessionDate, indiaFinancialYearKey, indiaSessionDateKey } from "./liveTradingWorker.js";

test("India session date is computed in Asia/Kolkata", () => {
  assert.equal(indiaSessionDateKey(Date.parse("2026-12-25T20:00:00.000Z")), "2026-12-26");
});

test("P&L ledger fails closed when reconciliation is incomplete", () => {
  const result = calculateVerifiedSessionPnl({
    ledger: { sessionDate: "2026-12-26", reconciled: false, fills: [] },
    brokerPositions: [], brokerOrders: [], brokerTrades: [], sessionDate: "2026-12-26",
  });
  assert.equal(result.verified, false);
  assert.equal(result.pnl, null);
});

test("P&L ledger includes realized, unrealized and charges only after broker reconciliation", () => {
  const result = calculateVerifiedSessionPnl({
    sessionDate: "2026-12-26",
    ledger: { sessionDate: "2026-12-26", reconciled: true, fills: [{ fillId: "f1", realizedPnl: 500, charges: 20 }] },
    brokerPositions: [{ realised: 500, unrealised: 100 }],
    brokerOrders: [{ order_id: "ord-1" }],
    brokerTrades: [{ trade_id: "f1", order_id: "ord-1", quantity: 25, average_price: 100, transaction_type: "BUY" }],
  });
  assert.equal(result.verified, true);
  assert.equal(result.pnl, 580);
});

test("P&L reconciliation rejects broker trade IDs that do not match the persisted fill ledger", () => {
  const result = calculateVerifiedSessionPnl({
    sessionDate: "2026-12-26",
    ledger: { sessionDate: "2026-12-26", reconciled: true, fills: [{ fillId: "local-fill", realizedPnl: 10, charges: 1 }] },
    brokerPositions: [{ realised: 10, unrealised: 0 }],
    brokerOrders: [{ order_id: "ord-1" }],
    brokerTrades: [{ trade_id: "different-fill", order_id: "ord-1", quantity: 1, average_price: 100, transaction_type: "BUY" }],
  });
  assert.equal(result.verified, false);
  assert.equal(result.pnl, null);
});


function createWorkerTestDb(uid) {
  const documents = new Map();
  let transactionQueue = Promise.resolve();
  return {
    collection(name) {
      if (name === "brokerSettings") {
        return {
          where() {
            return {
              limit() {
                return {
                  async get() {
                    return { docs: [{ id: uid, data: () => ({ uid, liveAlgoEnabled: true }) }] };
                  },
                };
              },
            };
          },
        };
      }
      return {
        doc(id) { return { path: `${name}/${id}` }; },
      };
    },
    runTransaction(callback) {
      const run = transactionQueue.then(async () => {
        const writes = new Map();
        const tx = {
          async get(ref) {
            const value = documents.get(ref.path);
            return { exists: value !== undefined, data: () => value };
          },
          set(ref, value) { writes.set(ref.path, structuredClone(value)); },
        };
        const result = await callback(tx);
        for (const [path, value] of writes) documents.set(path, value);
        return result;
      });
      transactionQueue = run.catch(() => {});
      return run;
    },
  };
}

test("worker lease is not re-entrant across instances with the same worker ID", async () => {
  const db = createWorkerTestDb("account_1");
  let enteredFirstCycle;
  const firstCycleEntered = new Promise((resolve) => { enteredFirstCycle = resolve; });
  let releaseFirstCycle;
  const firstCycleGate = new Promise((resolve) => { releaseFirstCycle = resolve; });
  let callbackCount = 0;
  const processAuthorizedSession = async ({ authorization, settingsId }) => {
    assert.equal(authorization.liveAlgoEnabled, true);
    assert.equal(settingsId, "account_1");
    callbackCount += 1;
    if (callbackCount === 1) {
      enteredFirstCycle();
      await firstCycleGate;
    }
  };
  const options = { db, processAuthorizedSession, workerId: "shared-worker-id", intervalMs: 60_000, heartbeatMs: 60_000 };
  const first = createLiveTradingWorker(options);
  const second = createLiveTradingWorker(options);
  first.start();
  await firstCycleEntered;
  second.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(callbackCount, 1, "second instance must not enter an already leased account");
  releaseFirstCycle();
  await first.stop();
  await second.stop();
});


test("broker session ledger requires complete charges for all Upstox segments and reconciles broker fills", () => {
  const ledger = buildBrokerSessionPnlLedger({
    sessionDate: "2026-12-26",
    brokerPositions: [{ realised: 500, unrealised: 100 }],
    brokerOrders: [{ order_id: "ord-1", filled_quantity: 25 }],
    brokerTrades: [{ trade_id: "fill-1", order_id: "ord-1", quantity: 25, average_price: 100, transaction_type: "BUY" }],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 20 }, COM: { total: 0 }, CD: { total: 0 } },
    generatedAt: 1234,
  });
  assert.equal(ledger.realizedPnl, 500);
  assert.equal(ledger.charges.total, 20);
  assert.equal(ledger.fills[0].fillId, "fill-1");
  const result = calculateVerifiedSessionPnl({
    ledger, brokerPositions: [{ realised: 500, unrealised: 100 }],
    brokerOrders: [{ order_id: "ord-1", filled_quantity: 25 }],
    brokerTrades: [{ trade_id: "fill-1", order_id: "ord-1", quantity: 25, average_price: 100, transaction_type: "BUY" }],
    sessionDate: "2026-12-26",
  });
  assert.equal(result.verified, true);
  assert.equal(result.pnl, 580);
});

test("broker session ledger rejects missing segment charges and invalid position P&L", () => {
  const base = {
    sessionDate: "2026-12-26", brokerPositions: [], brokerOrders: [], brokerTrades: [],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } },
  };
  assert.throws(() => buildBrokerSessionPnlLedger({
    ...base, chargesBySegment: { ...base.chargesBySegment, FO: null },
  }), /charges for segment FO/);
  assert.throws(() => buildBrokerSessionPnlLedger({
    ...base, brokerPositions: [{ realised: 0 }],
  }), /realized\/unrealized P&L/);
});

test("verified P&L rejects aggregate charge totals that do not match segment breakdown", () => {
  const ledger = buildBrokerSessionPnlLedger({
    sessionDate: "2026-12-26", brokerPositions: [], brokerOrders: [], brokerTrades: [],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 10 }, COM: { total: 0 }, CD: { total: 0 } },
  });
  ledger.charges.total = 5;
  const result = calculateVerifiedSessionPnl({
    ledger, brokerPositions: [], brokerOrders: [], brokerTrades: [], sessionDate: "2026-12-26",
  });
  assert.equal(result.verified, false);
});


test("Upstox session dates and Indian financial year boundaries are formatted correctly", () => {
  assert.equal(formatUpstoxSessionDate("2026-12-26"), "26-12-2026");
  assert.equal(indiaFinancialYearKey("2026-12-26"), "2627");
  assert.equal(indiaFinancialYearKey("2026-03-31"), "2526");
  assert.equal(indiaFinancialYearKey("2026-04-01"), "2627");
});


test("broker-derived session ledger rejects null charges and cannot fall back to zero legacy charges", () => {
  const ledger = buildBrokerSessionPnlLedger({
    sessionDate: "2026-12-26", brokerPositions: [], brokerOrders: [], brokerTrades: [],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 1 }, COM: { total: 0 }, CD: { total: 0 } },
  });
  ledger.charges.total = null;
  const result = calculateVerifiedSessionPnl({
    ledger, brokerPositions: [], brokerOrders: [], brokerTrades: [], sessionDate: "2026-12-26",
  });
  assert.equal(result.verified, false);
});

test("broker-derived session ledger rejects null position P&L fields", () => {
  assert.throws(() => buildBrokerSessionPnlLedger({
    sessionDate: "2026-12-26", brokerPositions: [{ realised: null, unrealised: 0 }],
    brokerOrders: [], brokerTrades: [],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } },
  }), /realized\/unrealized P&L/);
});


test("broker-derived P&L ledger rejects order filled quantities that disagree with trade-book fills", () => {
  const base = {
    sessionDate: "2026-12-26",
    brokerPositions: [{ realised: 0, unrealised: 0 }],
    brokerOrders: [{ order_id: "ord-1", filled_quantity: 25 }],
    brokerTrades: [{ trade_id: "fill-1", order_id: "ord-1", quantity: 20, average_price: 100, transaction_type: "BUY" }],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } },
  };
  assert.throws(() => buildBrokerSessionPnlLedger(base), /filled quantities do not reconcile/);
});

test("verified broker-derived P&L rechecks order fill quantities on every snapshot", () => {
  const ledger = buildBrokerSessionPnlLedger({
    sessionDate: "2026-12-26",
    brokerPositions: [{ realised: 0, unrealised: 0 }],
    brokerOrders: [{ order_id: "ord-1", filled_quantity: 25 }],
    brokerTrades: [{ trade_id: "fill-1", order_id: "ord-1", quantity: 25, average_price: 100, transaction_type: "BUY" }],
    chargesBySegment: { EQ: { total: 0 }, FO: { total: 0 }, COM: { total: 0 }, CD: { total: 0 } },
  });
  const result = calculateVerifiedSessionPnl({
    ledger, brokerPositions: [{ realised: 0, unrealised: 0 }],
    brokerOrders: [{ order_id: "ord-1", filled_quantity: 25 }],
    brokerTrades: [{ trade_id: "fill-1", order_id: "ord-1", quantity: 20, average_price: 100, transaction_type: "BUY" }],
    sessionDate: "2026-12-26",
  });
  assert.equal(result.verified, false);
  assert.match(result.reason, /filled quantities do not reconcile/);
});
