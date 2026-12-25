import test from "node:test";
import assert from "node:assert/strict";
import { calculateVerifiedSessionPnl, indiaSessionDateKey } from "./liveTradingWorker.js";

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
