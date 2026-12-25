import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUpstoxV3MarketOrder,
  classifyUpstoxSubmission,
  liveOrderFingerprint,
  liveOrderIntentId,
  normalizeLiveOrderRequestId,
} from "./liveOrderExecution.js";

test("live order request IDs are bounded and reject malformed values", () => {
  assert.equal(normalizeLiveOrderRequestId("cycle:2026-12-26:index-1"), "cycle:2026-12-26:index-1");
  assert.equal(normalizeLiveOrderRequestId("short"), "");
  assert.equal(normalizeLiveOrderRequestId("bad id:123456"), "");
});

test("intent IDs are deterministic and scoped to the authenticated user", () => {
  const id = liveOrderIntentId("uid-a", "cycle:2026-12-26:index-1");
  assert.equal(id, liveOrderIntentId("uid-a", "cycle:2026-12-26:index-1"));
  assert.notEqual(id, liveOrderIntentId("uid-b", "cycle:2026-12-26:index-1"));
});

test("order fingerprints ignore object key order but bind all order semantics", () => {
  const a = { instrumentKey: "NSE_FO|ABC", transactionType: "BUY", orderType: "MARKET", product: "I", quantity: 25, tag: "chayas_entry" };
  const b = { tag: "chayas_entry", quantity: 25, product: "I", orderType: "MARKET", transactionType: "BUY", instrumentKey: "NSE_FO|ABC" };
  assert.equal(liveOrderFingerprint(a), liveOrderFingerprint(b));
  assert.notEqual(liveOrderFingerprint(a), liveOrderFingerprint({ ...a, quantity: 50 }));
});

test("Upstox v3 market payload is intraday, protected and sliced", () => {
  assert.deepEqual(buildUpstoxV3MarketOrder({
    instrumentKey: "NSE_FO|ABC",
    transactionType: "BUY",
    tag: "chayas_entry",
    quantity: 25,
  }), {
    quantity: 25,
    product: "I",
    validity: "DAY",
    price: 0,
    tag: "chayas_entry",
    instrument_token: "NSE_FO|ABC",
    order_type: "MARKET",
    transaction_type: "BUY",
    disclosed_quantity: 0,
    trigger_price: 0,
    is_amo: false,
    market_protection: -1,
    slice: true,
  });
});

test("ambiguous broker responses never become a retryable rejection", () => {
  assert.equal(classifyUpstoxSubmission({ httpStatus: 504, payload: null }).status, "UNKNOWN");
  assert.equal(classifyUpstoxSubmission({ httpStatus: 200, payload: { data: {} } }).status, "UNKNOWN");
  assert.equal(classifyUpstoxSubmission({ httpStatus: 400, payload: { message: "invalid" } }).status, "REJECTED");
  assert.deepEqual(classifyUpstoxSubmission({ httpStatus: 200, payload: { data: { order_id: "order-1" } } }), {
    status: "SUBMITTED",
    orderId: "order-1",
  });
});
