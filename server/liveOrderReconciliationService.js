import { reconcileLiveOrderIntent } from "./liveOrderReconciliation.js";
import { persistReconciledOrderFills } from "./livePositionReconciliation.js";

/**
 * Reconcile a saved intent with current broker snapshots, apply actual fills
 * to its explicitly mapped bot-owned position, and advance the durable intent.
 * The caller must run this inside a currently leased worker cycle.
 */
export async function reconcileAndPersistLiveOrderIntent({
  db, uid, workerId, fencingToken, intent, intentRef, brokerOrders, brokerTrades, now = () => Date.now(),
}) {
  if (!db || !intent || typeof intent.requestId !== "string" || !intent.requestId
    || typeof intent.orderId !== "string" || !intent.orderId
    || typeof intent.instrumentKey !== "string" || !intent.instrumentKey
    || !["BUY", "SELL"].includes(intent.transactionType)
    || !Number.isSafeInteger(intent.quantity) || intent.quantity <= 0
    || (Boolean(intent.positionId) !== Boolean(intent.positionEffect))
    || (intent.positionId && !/^[A-Za-z0-9_-]{1,128}$/.test(intent.positionId))
    || (intent.positionEffect && !["ENTRY", "EXIT"].includes(intent.positionEffect))
    || (intent.positionEffect === "ENTRY" && intent.transactionType !== "BUY")
    || (intent.positionEffect === "EXIT" && intent.transactionType !== "SELL")) {
    throw new TypeError("A complete durable broker order intent is required.");
  }
  const reconciliation = reconcileLiveOrderIntent({
    intent: {
      orderId: intent.orderId,
      instrumentKey: intent.instrumentKey,
      transactionType: intent.transactionType,
      quantity: intent.quantity,
    },
    brokerOrders,
    brokerTrades,
  });
  if (reconciliation.status === "UNKNOWN") {
    return { status: "UNKNOWN", terminal: false, reason: reconciliation.reason, positionUpdated: false };
  }
  if (reconciliation.filledQuantity > 0 && (!intent.positionId || !intent.positionEffect)) {
    return {
      status: "UNMAPPED_POSITION", terminal: false, reason: "Broker fills exist but this intent has no trusted bot-owned position mapping.",
      positionUpdated: false, reconciliation,
    };
  }
  if (intent.positionId && intent.positionEffect) {
    await persistReconciledOrderFills({
      db, uid, workerId, fencingToken,
      intent: {
        ...intent,
        quantity: intent.quantity,
      },
      reconciliation,
      now,
    });
  } else if (reconciliation.status === "OPEN" && intent.positionEffect === "EXIT") {
    throw new Error("An exit intent requires a bot-owned position mapping.");
  }

  if (intentRef) {
    await db.runTransaction(async (tx) => {
      const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
      const [leaseSnap, intentSnap] = await Promise.all([tx.get(leaseRef), tx.get(intentRef)]);
      const lease = leaseSnap.exists ? leaseSnap.data() : {};
      if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now()) {
        throw new Error("Worker lease/fencing token is stale; order intent was not advanced.");
      }
      if (!intentSnap.exists) throw new Error("Durable order intent disappeared during reconciliation.");
      tx.set(intentRef, {
        ...intentSnap.data(),
        orderId: intent.orderId,
        status: reconciliation.status,
        reconciliationTerminal: reconciliation.terminal === true,
        filledQuantity: reconciliation.filledQuantity,
        averagePrice: reconciliation.averagePrice,
        reconciledAt: now(),
        updatedAt: now(),
        reconciliationReason: reconciliation.reason || null,
      });
    });
  }
  return {
    status: reconciliation.status,
    terminal: reconciliation.terminal,
    filledQuantity: reconciliation.filledQuantity,
    averagePrice: reconciliation.averagePrice,
    positionUpdated: Boolean(intent.positionId && intent.positionEffect),
    reconciliation,
  };
}
