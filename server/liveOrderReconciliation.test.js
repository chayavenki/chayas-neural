import test from "node:test";
import assert from "node:assert/strict";
import { reconcileLiveOrderIntent } from "./liveOrderReconciliation.js";

const intent = { orderId: "order-1", instrumentKey: "NSE_FO|OPT1", transactionType: "BUY", quantity: 50 };
const order = (overrides = {}) => ({
  order_id: "order-1", instrument_token: intent.instrumentKey, transaction_type: "BUY",
  quantity: 50, filled_quantity: 0, pending_quantity: 50, status: "open", ...overrides,
});
const trade = (tradeId, quantity, averagePrice, overrides = {}) => ({
  trade_id: tradeId, order_id: "order-1", instrument_token: intent.instrumentKey,
  transaction_type: "BUY", quantity, average_price: averagePrice, ...overrides,
});

test("missing broker order remains UNKNOWN and is never treated as rejected", () => {
  const result = reconcileLiveOrderIntent({ intent, brokerOrders: [], brokerTrades: [] });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.terminal, false);
});

test("partial fills use broker trade IDs and weighted average execution price even when trade API returns its numeric instrument token", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ filled_quantity: 30, pending_quantity: 20 })],
    brokerTrades: [trade("t1", 10, 100, { instrument_token: "151064324" }), trade("t2", 20, 103, { instrument_token: "151064324" })],
  });
  assert.equal(result.status, "PARTIALLY_FILLED");
  assert.equal(result.filledQuantity, 30);
  assert.equal(result.averagePrice, 102);
  assert.deepEqual(result.fills.map((fill) => fill.tradeId), ["t1", "t2"]);
});

test("complete order requires full quantity and reconciled trades", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ status: "complete", filled_quantity: 50, pending_quantity: 0 })],
    brokerTrades: [trade("t1", 50, 101)],
  });
  assert.equal(result.status, "FILLED");
  assert.equal(result.terminal, true);
  assert.equal(result.averagePrice, 101);
});

test("broker order/intent mismatch fails closed", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ instrument_token: "NSE_FO|OTHER" })], brokerTrades: [],
  });
  assert.equal(result.status, "UNKNOWN");
});

test("trade-book quantity mismatch fails closed", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ filled_quantity: 20, pending_quantity: 30 })],
    brokerTrades: [trade("t1", 10, 100)],
  });
  assert.equal(result.status, "UNKNOWN");
});

test("duplicate trade IDs fail closed", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ filled_quantity: 20, pending_quantity: 30 })],
    brokerTrades: [trade("same", 10, 100), trade("same", 10, 101)],
  });
  assert.equal(result.status, "UNKNOWN");
});

test("cancelled order with partial execution preserves fills for lifecycle accounting", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ status: "cancelled", filled_quantity: 10, pending_quantity: 40 })],
    brokerTrades: [trade("t1", 10, 99)],
  });
  assert.equal(result.status, "PARTIALLY_FILLED");
  assert.equal(result.terminal, true);
  assert.equal(result.filledQuantity, 10);
});

test("rejected order is terminal only when no execution occurred", () => {
  const result = reconcileLiveOrderIntent({
    intent, brokerOrders: [order({ status: "rejected", pending_quantity: 0, status_message: "RMS rejected" })],
    brokerTrades: [],
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.terminal, true);
});
