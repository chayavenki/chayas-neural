const finitePositive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;

/**
 * Reconcile one durable intent against Upstox's order book and daily trade book.
 * The trade book is the source of fill events; order filled_quantity is a
 * cross-check only. Missing or contradictory broker evidence stays UNKNOWN.
 */
export function reconcileLiveOrderIntent({ intent, brokerOrders, brokerTrades }) {
  const unknown = (reason) => ({ status: "UNKNOWN", terminal: false, fills: [], filledQuantity: 0, averagePrice: 0, reason });
  if (!intent || typeof intent.orderId !== "string" || !intent.orderId
    || typeof intent.instrumentKey !== "string" || !intent.instrumentKey
    || !["BUY", "SELL"].includes(intent.transactionType)
    || !Number.isSafeInteger(intent.quantity) || intent.quantity <= 0
    || !Array.isArray(brokerOrders) || !Array.isArray(brokerTrades)) {
    return unknown("Intent or broker reconciliation inputs are incomplete.");
  }

  const matches = brokerOrders.filter((order) => order?.order_id === intent.orderId);
  if (matches.length !== 1) return unknown(matches.length ? "Broker order ID is duplicated." : "Broker order is not visible yet.");
  const order = matches[0];
  const brokerInstrument = order.instrument_token ?? order.instrument_key;
  const requestedQuantity = Number(order.quantity);
  const filledQuantity = Number(order.filled_quantity);
  const pendingQuantity = Number(order.pending_quantity);
  const status = String(order.status ?? "").trim().toLowerCase();
  const terminalStatus = ["complete", "cancelled", "rejected"].includes(status);
  const quantitiesConsistent = terminalStatus
    ? pendingQuantity === 0
    : filledQuantity + pendingQuantity === intent.quantity;
  if (brokerInstrument !== intent.instrumentKey
    || String(order.transaction_type ?? "").toUpperCase() !== intent.transactionType
    || requestedQuantity !== intent.quantity
    || !Number.isSafeInteger(filledQuantity) || filledQuantity < 0 || filledQuantity > intent.quantity
    || !Number.isSafeInteger(pendingQuantity) || pendingQuantity < 0
    || !quantitiesConsistent) {
    return unknown("Broker order details do not match the saved intent.");
  }

  const orderTrades = brokerTrades.filter((trade) => trade?.order_id === intent.orderId);
  const seenTradeIds = new Set();
  const fills = [];
  for (const trade of orderTrades) {
    const tradeInstrument = trade.instrument_token ?? trade.instrument_key;
    const quantity = Number(trade.quantity);
    const price = Number(trade.average_price);
    const tradeId = trade.trade_id;
    if (typeof tradeId !== "string" || !tradeId || seenTradeIds.has(tradeId)
      || tradeInstrument !== intent.instrumentKey
      || String(trade.transaction_type ?? "").toUpperCase() !== intent.transactionType
      || !Number.isSafeInteger(quantity) || quantity <= 0 || !finitePositive(price)) {
      return unknown("Broker trade fills are malformed, duplicated, or inconsistent with the intent.");
    }
    seenTradeIds.add(tradeId);
    fills.push({ tradeId, orderId: intent.orderId, instrumentKey: intent.instrumentKey,
      transactionType: intent.transactionType, quantity, price });
  }
  const tradeFilledQuantity = fills.reduce((sum, fill) => sum + fill.quantity, 0);
  if (tradeFilledQuantity !== filledQuantity) {
    return unknown("Trade-book fill quantity does not reconcile to the broker order.");
  }
  const weightedValue = fills.reduce((sum, fill) => sum + fill.quantity * fill.price, 0);
  const averagePrice = tradeFilledQuantity ? weightedValue / tradeFilledQuantity : 0;
  const terminal = terminalStatus;
  if (status === "complete" && (filledQuantity !== intent.quantity || pendingQuantity !== 0)) {
    return unknown("Broker marks the order complete but the quantities are inconsistent.");
  }
  if (status === "rejected" && filledQuantity > 0) {
    return unknown("Broker reports a rejected order with executed quantity; manual reconciliation is required.");
  }
  if (status === "rejected") return { status: "REJECTED", terminal: true, fills, filledQuantity, averagePrice, reason: order.status_message ?? "" };
  if (status === "cancelled" && filledQuantity === 0) return { status: "CANCELLED", terminal: true, fills, filledQuantity, averagePrice, reason: order.status_message ?? "" };
  if (filledQuantity === intent.quantity && status === "complete") return { status: "FILLED", terminal: true, fills, filledQuantity, averagePrice, reason: "" };
  if (filledQuantity > 0) return { status: "PARTIALLY_FILLED", terminal, fills, filledQuantity, averagePrice, reason: order.status_message ?? "" };
  if (["open", "open pending", "validation pending", "put order req received", "trigger pending", "cancel pending"].includes(status)) {
    return { status: "OPEN", terminal: false, fills, filledQuantity, averagePrice, reason: "" };
  }
  if (status === "cancelled") return { status: "CANCELLED", terminal: true, fills, filledQuantity, averagePrice, reason: order.status_message ?? "" };
  return unknown("Broker order has an unrecognized or unsupported status.");
}
