import { createHash } from "node:crypto";

export function normalizeLiveOrderRequestId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(id) ? id : "";
}

export function liveOrderIntentId(uid, requestId) {
  return createHash("sha256").update(`chayas-live-order:v1:${uid}:${requestId}`).digest("hex");
}

export function liveOrderFingerprint(order) {
  const canonical = {
    instrumentKey: String(order.instrumentKey ?? ""),
    transactionType: String(order.transactionType ?? "").toUpperCase(),
    orderType: String(order.orderType ?? "").toUpperCase(),
    product: String(order.product ?? "").toUpperCase(),
    quantity: Number(order.quantity),
    tag: String(order.tag ?? ""),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function buildUpstoxV3MarketOrder(order) {
  return {
    quantity: order.quantity,
    product: "I",
    validity: "DAY",
    price: 0,
    tag: order.tag,
    instrument_token: order.instrumentKey,
    order_type: "MARKET",
    transaction_type: order.transactionType,
    disclosed_quantity: 0,
    trigger_price: 0,
    is_amo: false,
    market_protection: -1,
    slice: true,
  };
}

export function classifyUpstoxSubmission({ httpStatus, payload }) {
  if (httpStatus >= 200 && httpStatus < 300 && typeof payload?.data?.order_id === "string" && payload.data.order_id) {
    return { status: "SUBMITTED", orderId: payload.data.order_id };
  }
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) {
    const message = payload?.errors?.[0]?.message ?? payload?.message ?? `Upstox rejected the order (${httpStatus}).`;
    return { status: "REJECTED", message: String(message).slice(0, 240) };
  }
  return {
    status: "UNKNOWN",
    message: "The broker response does not prove whether the order was accepted. Reconcile with Upstox before any further action.",
  };
}
