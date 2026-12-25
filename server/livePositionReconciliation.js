import { persistLivePositionEvent } from "./livePositionStore.js";

/**
 * Apply reconciled broker trade-book executions to one bot-owned position.
 * The intent must carry a trusted positionId and explicit positionEffect
 * ("ENTRY" or "EXIT"); this module never infers ownership from account positions.
 */
export async function persistReconciledOrderFills({
  db, uid, workerId, fencingToken, intent, reconciliation, now = () => Date.now(),
}) {
  if (!intent || typeof intent.positionId !== "string" || !intent.positionId
    || !["ENTRY", "EXIT"].includes(intent.positionEffect)
    || !["BUY", "SELL"].includes(intent.transactionType)
    || (intent.positionEffect === "ENTRY" && intent.transactionType !== "BUY")
    || (intent.positionEffect === "EXIT" && intent.transactionType !== "SELL")
    || typeof intent.requestId !== "string" || !intent.requestId
    || !reconciliation || !Array.isArray(reconciliation.fills)
    || !["OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED", "REJECTED"].includes(reconciliation.status)) {
    throw new TypeError("A trusted bot-owned position intent and a reconciled broker result are required.");
  }
  const applied = [];
  if (intent.positionEffect === "EXIT") {
    const requestEventId = `exit-request:${intent.requestId}`;
    await persistLivePositionEvent({
      db, uid, positionId: intent.positionId, workerId, fencingToken, now,
      event: {
        type: "EXIT_REQUESTED", eventId: requestEventId,
        requestId: intent.requestId, quantity: intent.quantity,
      },
    });
  }
  for (const fill of reconciliation.fills) {
    const eventId = `broker-fill:${fill.tradeId}`;
    const event = {
      type: intent.positionEffect === "ENTRY" ? "ENTRY_FILL" : "EXIT_FILL",
      eventId,
      brokerTradeId: fill.tradeId,
      quantity: fill.quantity,
      averagePrice: fill.price,
      contract: intent.contract ?? null,
      strategyPlan: intent.strategyPlan ?? null,
      occurredAt: now(),
    };
    const result = await persistLivePositionEvent({
      db, uid, positionId: intent.positionId, workerId, fencingToken, event, now,
    });
    applied.push({ tradeId: fill.tradeId, duplicate: result.duplicate });
  }
  if (intent.positionEffect === "EXIT" && reconciliation.terminal
    && reconciliation.status !== "FILLED") {
    await persistLivePositionEvent({
      db, uid, positionId: intent.positionId, workerId, fencingToken, now,
      event: {
        type: "EXIT_CANCELLED",
        eventId: `exit-cancel:${intent.requestId}`,
        reason: reconciliation.reason || "Broker did not execute the remaining exit quantity.",
        occurredAt: now(),
      },
    });
  }
  return { applied, status: reconciliation.status };
}
