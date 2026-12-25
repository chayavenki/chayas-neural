const EVENT_TYPES = new Set(["ENTRY_FILL", "EXIT_REQUESTED", "EXIT_FILL", "EXIT_CANCELLED"]);

function finitePositive(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

export function reduceLivePosition(position, event) {
  if (!event || typeof event.eventId !== "string" || !/^[A-Za-z0-9._:-]{8,120}$/.test(event.eventId)) {
    throw new Error("A stable eventId is required for every position event.");
  }
  if (!EVENT_TYPES.has(event.type)) throw new Error("Unsupported live-position event.");
  const current = position ?? {
    status: "PENDING_ENTRY",
    quantity: 0,
    entryQuantity: 0,
    exitQuantity: 0,
    entryNotional: 0,
    averageEntryPrice: null,
    realizedPnl: 0,
    appliedEventIds: [],
    appliedBrokerTradeIds: [],
  };
  if (current.appliedEventIds?.includes(event.eventId)
    || (event.brokerTradeId && current.appliedBrokerTradeIds?.includes(event.brokerTradeId))) {
    return { position: current, duplicate: true };
  }
  const next = {
    ...current,
    appliedEventIds: [...(current.appliedEventIds ?? []), event.eventId],
    appliedBrokerTradeIds: [...(current.appliedBrokerTradeIds ?? [])],
  };

  if (event.type === "ENTRY_FILL") {
    if (current.status !== "PENDING_ENTRY" && current.status !== "OPEN") {
      throw new Error("Entry fills are not accepted after an exit has begun.");
    }
    if (!finitePositive(event.quantity) || !finitePositive(event.averagePrice) || !event.brokerTradeId) {
      throw new Error("Entry fill requires broker trade ID, positive quantity and average price.");
    }
    const quantity = Number(event.quantity);
    next.entryQuantity = Number(current.entryQuantity ?? 0) + quantity;
    next.quantity = Number(current.quantity ?? 0) + quantity;
    next.entryNotional = Number(current.entryNotional ?? 0) + quantity * Number(event.averagePrice);
    next.averageEntryPrice = next.entryNotional / next.entryQuantity;
    if (event.contract) {
      if (current.contract && current.contract.instrumentKey !== event.contract.instrumentKey) {
        throw new Error("A bot-owned position cannot change its option contract.");
      }
      next.contract = { ...event.contract };
    }
    if (event.strategyPlan) {
      const riskPerUnit = Number(event.strategyPlan.riskPerUnit);
      const targetR = Number(event.strategyPlan.targetR);
      if (!finitePositive(riskPerUnit) || !finitePositive(targetR)) {
        throw new Error("Entry strategy plan requires positive per-unit risk and target R.");
      }
      if (current.strategyPlan && (Number(current.strategyPlan.riskPerUnit) !== riskPerUnit
        || Number(current.strategyPlan.targetR) !== targetR)) {
        throw new Error("A position's original risk plan cannot be replaced by a later fill.");
      }
      next.strategyPlan = { riskPerUnit, targetR };
      next.stopPrice = Math.max(0.05, Math.round((next.averageEntryPrice - riskPerUnit) * 20) / 20);
      next.targetPrice = Math.max(0.05, Math.round((next.averageEntryPrice + riskPerUnit * targetR) * 20) / 20);
    }
    next.status = "OPEN";
    next.lastEntryTradeId = event.brokerTradeId;
    next.appliedBrokerTradeIds.push(event.brokerTradeId);
  }

  if (event.type === "EXIT_REQUESTED") {
    if (current.status !== "OPEN") {
      throw new Error("An exit can only be requested for an open position.");
    }
    if (!finitePositive(event.quantity) || Number(event.quantity) > Number(current.quantity)) {
      throw new Error("Exit request quantity exceeds the open bot-owned position.");
    }
    next.status = "EXIT_PENDING";
    next.pendingExitQuantity = Number(event.quantity);
    next.pendingExitRequestId = event.requestId ?? null;
  }

  if (event.type === "EXIT_CANCELLED") {
    if (current.status !== "EXIT_PENDING") throw new Error("Only a pending exit can be cancelled.");
    next.pendingExitQuantity = 0;
    next.pendingExitRequestId = null;
    next.status = "OPEN";
    next.lastExitCancellationReason = String(event.reason ?? "Broker order cancelled").slice(0, 240);
  }

  if (event.type === "EXIT_FILL") {
    if (current.status !== "EXIT_PENDING" && current.status !== "OPEN") {
      throw new Error("Exit fills require an open position with an active exit.");
    }
    if (!finitePositive(event.quantity) || !finitePositive(event.averagePrice) || !event.brokerTradeId) {
      throw new Error("Exit fill requires broker trade ID, positive quantity and average price.");
    }
    const quantity = Number(event.quantity);
    if (quantity > Number(current.quantity)) throw new Error("Exit fill exceeds the remaining bot-owned quantity.");
    if (current.pendingExitQuantity != null && quantity > Number(current.pendingExitQuantity)) {
      throw new Error("Exit fill exceeds the outstanding exit quantity.");
    }
    const entryPrice = Number(current.averageEntryPrice);
    if (!finitePositive(entryPrice)) throw new Error("Position entry average is unavailable for P&L calculation.");
    next.quantity = Number(current.quantity) - quantity;
    next.exitQuantity = Number(current.exitQuantity ?? 0) + quantity;
    next.realizedPnl = Number(current.realizedPnl ?? 0)
      + (Number(event.averagePrice) - entryPrice) * quantity;
    next.pendingExitQuantity = Math.max(0, Number(current.pendingExitQuantity ?? 0) - quantity);
    next.status = next.quantity === 0 ? "CLOSED" : next.pendingExitQuantity > 0 ? "EXIT_PENDING" : "OPEN";
    if (next.status === "CLOSED") next.closedAt = Number(event.occurredAt) || Date.now();
    next.lastExitTradeId = event.brokerTradeId;
    next.appliedBrokerTradeIds.push(event.brokerTradeId);
  }

  return { position: next, duplicate: false };
}


/**
 * Atomically reserve a bot-owned exit and create its durable SELL intent.
 * This prevents two worker cycles from requesting exits for the same position.
 */
export async function persistLiveExitIntentAndRequest({
  db, uid, positionId, workerId, fencingToken, intent, intentRef, event, now = () => Date.now(),
}) {
  if (!db || !/^[A-Za-z0-9_-]{1,128}$/.test(String(uid ?? ""))
    || !/^[A-Za-z0-9_-]{1,128}$/.test(String(positionId ?? ""))
    || !workerId || !Number.isSafeInteger(fencingToken) || !intentRef
    || intent?.uid !== uid || intent?.positionId !== positionId
    || intent?.positionEffect !== "EXIT" || intent?.transactionType !== "SELL"
    || typeof intent?.requestId !== "string" || !intent.requestId
    || !Number.isSafeInteger(intent.quantity) || intent.quantity <= 0
    || event?.type !== "EXIT_REQUESTED" || event.requestId !== intent.requestId
    || event.quantity !== intent.quantity
    || typeof event.eventId !== "string" || !/^[A-Za-z0-9._:-]{8,120}$/.test(event.eventId)) {
    throw new TypeError("A complete bot-owned exit intent and matching exit-request event are required.");
  }
  const scopedPositionId = `${uid}__${positionId}`;
  const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
  const positionRef = db.collection("liveTradingPositions").doc(scopedPositionId);
  const eventRef = positionRef.collection("events").doc(event.eventId);
  return db.runTransaction(async (tx) => {
    const [leaseSnap, positionSnap, eventSnap, intentSnap] = await Promise.all([
      tx.get(leaseRef), tx.get(positionRef), tx.get(eventRef), tx.get(intentRef),
    ]);
    const lease = leaseSnap.exists ? leaseSnap.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now()) {
      throw new Error("Worker lease/fencing token is stale; exit intent was not created.");
    }
    if (intentSnap.exists) {
      const saved = intentSnap.data() ?? {};
      if (saved.fingerprint !== intent.fingerprint) throw new Error("Stable exit request ID is bound to a different order.");
      if (!eventSnap.exists) throw new Error("Exit intent exists without its atomic position reservation event.");
      return { duplicate: true, position: positionSnap.exists ? positionSnap.data() : null, intent: saved };
    }
    if (!positionSnap.exists) throw new Error("Bot-owned position does not exist; exit order was not created.");
    if (eventSnap.exists) throw new Error("Exit reservation event exists without its durable order intent.");
    const reduced = reduceLivePosition(positionSnap.data(), event);
    tx.create(intentRef, intent);
    tx.set(positionRef, {
      ...reduced.position, uid, positionId, scopedPositionId,
      updatedAt: now(), lastWorkerId: workerId, lastFencingToken: fencingToken,
    });
    tx.create(eventRef, { ...event, uid, positionId, scopedPositionId, appliedAt: now(), workerId, fencingToken });
    return { duplicate: false, position: reduced.position, intent };
  });
}

export async function persistLivePositionEvent({
  db, uid, positionId, workerId, fencingToken, event, now = () => Date.now(),
}) {
  if (!db || !/^[A-Za-z0-9_-]{1,128}$/.test(String(uid ?? ""))
    || !/^[A-Za-z0-9_-]{1,128}$/.test(String(positionId ?? ""))
    || !workerId || !Number.isSafeInteger(fencingToken)) {
    throw new TypeError("Valid Firestore, UID, position ID and worker fencing credentials are required.");
  }
  if (!event || typeof event.eventId !== "string" || !/^[A-Za-z0-9._:-]{8,120}$/.test(event.eventId)) {
    throw new Error("A stable eventId is required for every position event.");
  }
  const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
  const scopedPositionId = `${uid}__${positionId}`;
  const positionRef = db.collection("liveTradingPositions").doc(scopedPositionId);
  const eventRef = db.collection("liveTradingPositions").doc(scopedPositionId)
    .collection("events").doc(event.eventId);
  return db.runTransaction(async (tx) => {
    const [leaseSnap, eventSnap, positionSnap] = await Promise.all([
      tx.get(leaseRef), tx.get(eventRef), tx.get(positionRef),
    ]);
    const lease = leaseSnap.exists ? leaseSnap.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now()) {
      throw new Error("Worker lease/fencing token is stale; position state was not changed.");
    }
    if (eventSnap.exists) return { duplicate: true, position: positionSnap.exists ? positionSnap.data() : null };
    const reduced = reduceLivePosition(positionSnap.exists ? positionSnap.data() : null, event);
    if (!reduced.duplicate) {
      tx.set(positionRef, {
        ...reduced.position,
        uid,
        positionId,
        scopedPositionId,
        updatedAt: now(),
        lastWorkerId: workerId,
        lastFencingToken: fencingToken,
      });
      tx.create(eventRef, { ...event, uid, positionId, scopedPositionId, appliedAt: now(), workerId, fencingToken });
    }
    return { duplicate: reduced.duplicate, position: reduced.position };
  });
}
