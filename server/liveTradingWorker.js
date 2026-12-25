import { randomUUID } from "node:crypto";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

function validUid(uid) {
  return typeof uid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(uid);
}

export function indiaSessionDateKey(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(now));
}

const PNL_CHARGE_SEGMENTS = ["EQ", "FO", "COM", "CD"];

export function formatUpstoxSessionDate(sessionDate) {
  if (typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new TypeError("A valid YYYY-MM-DD India session date is required.");
  }
  const [year, month, day] = sessionDate.split("-");
  return `${day}-${month}-${year}`;
}

export function indiaFinancialYearKey(sessionDate) {
  if (typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new TypeError("A valid YYYY-MM-DD India session date is required.");
  }
  const [yearText, monthText] = sessionDate.split("-");
  const year = Number(yearText);
  const startYear = Number(monthText) >= 4 ? year : year - 1;
  return `${String(startYear).slice(-2)}${String(startYear + 1).slice(-2)}`;
}

function brokerOrderFillQuantitiesReconcile(brokerOrders, brokerTrades) {
  if (!Array.isArray(brokerOrders) || !Array.isArray(brokerTrades)) return false;
  const orderIds = new Set();
  const quantitiesByOrder = new Map();
  for (const order of brokerOrders) {
    const orderId = order?.order_id;
    const filledRaw = order?.filled_quantity;
    const filled = filledRaw == null ? Number.NaN : Number(filledRaw);
    if (typeof orderId !== "string" || !orderId || orderIds.has(orderId)
      || !Number.isSafeInteger(filled) || filled < 0) return false;
    orderIds.add(orderId);
    quantitiesByOrder.set(orderId, 0);
  }
  for (const trade of brokerTrades) {
    const orderId = trade?.order_id;
    const quantity = Number(trade?.quantity);
    if (!orderIds.has(orderId) || !Number.isSafeInteger(quantity) || quantity <= 0) return false;
    quantitiesByOrder.set(orderId, quantitiesByOrder.get(orderId) + quantity);
  }
  for (const orderId of orderIds) {
    const order = brokerOrders.find((item) => item.order_id === orderId);
    if (quantitiesByOrder.get(orderId) !== Number(order.filled_quantity)) return false;
  }
  return true;
}

export function buildBrokerSessionPnlLedger({
  brokerPositions, brokerOrders, brokerTrades, chargesBySegment, sessionDate, generatedAt = Date.now(),
}) {
  if (!Array.isArray(brokerPositions) || !Array.isArray(brokerOrders) || !Array.isArray(brokerTrades)
    || !chargesBySegment || typeof chargesBySegment !== "object"
    || typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new TypeError("Complete broker snapshots, charges by segment, and India session date are required.");
  }
  if (!brokerOrderFillQuantitiesReconcile(brokerOrders, brokerTrades)) {
    throw new Error("Broker order filled quantities do not reconcile to unique trade-book fills.");
  }
  const orderIds = new Set(brokerOrders.map((order) => order?.order_id).filter((id) => typeof id === "string" && id));
  const fillIds = new Set();
  const fills = brokerTrades.map((trade) => {
    if (!trade || typeof trade.trade_id !== "string" || !trade.trade_id || fillIds.has(trade.trade_id)
      || !orderIds.has(trade.order_id) || !Number.isSafeInteger(Number(trade.quantity)) || Number(trade.quantity) <= 0
      || !Number.isFinite(Number(trade.average_price)) || Number(trade.average_price) <= 0
      || !["BUY", "SELL"].includes(String(trade.transaction_type).toUpperCase())) {
      throw new Error("Broker trade book is incomplete, duplicated, or not linked to the order book.");
    }
    fillIds.add(trade.trade_id);
    return { fillId: trade.trade_id, orderId: trade.order_id, realizedPnl: 0, charges: 0 };
  });
  let realizedPnl = 0;
  for (const position of brokerPositions) {
    const realized = position?.realised == null ? Number.NaN : Number(position.realised);
    const unrealized = position?.unrealised == null ? Number.NaN : Number(position.unrealised);
    if (!Number.isFinite(realized) || !Number.isFinite(unrealized)) {
      throw new Error("Broker positions are missing finite realized/unrealized P&L fields.");
    }
    realizedPnl += realized;
  }
  const normalizedCharges = {};
  let totalCharges = 0;
  for (const segment of PNL_CHARGE_SEGMENTS) {
    const rawTotal = chargesBySegment[segment]?.total;
    const total = rawTotal == null ? Number.NaN : Number(rawTotal);
    if (!Number.isFinite(total) || total < 0) {
      throw new Error(`Broker charges for segment ${segment} are unavailable or invalid.`);
    }
    normalizedCharges[segment] = total;
    totalCharges += total;
  }
  return {
    sessionDate, reconciled: true, fills, realizedPnl,
    charges: { total: totalCharges, bySegment: normalizedCharges },
    brokerTradeCount: fills.length, generatedAt, source: "upstox_positions_trade_book_and_trade_charges",
  };
}

export function calculateVerifiedSessionPnl({ ledger, brokerPositions, brokerOrders, brokerTrades, sessionDate }) {
  if (!ledger || ledger.sessionDate !== sessionDate || ledger.reconciled !== true
    || !Array.isArray(ledger.fills) || !Array.isArray(brokerPositions)
    || !Array.isArray(brokerOrders) || !Array.isArray(brokerTrades)) {
    return { verified: false, pnl: null, reason: "Session ledger or broker reconciliation is incomplete." };
  }
  const fillIds = new Set();
  let fillRealized = 0;
  let fillCharges = 0;
  for (const fill of ledger.fills) {
    if (!fill || typeof fill.fillId !== "string" || fillIds.has(fill.fillId)
      || !Number.isFinite(fill.realizedPnl) || !Number.isFinite(fill.charges)) {
      return { verified: false, pnl: null, reason: "Fill ledger contains missing, duplicate, or invalid accounting data." };
    }
    fillIds.add(fill.fillId);
    fillRealized += fill.realizedPnl;
    fillCharges += fill.charges;
  }
  if (ledger.source === "upstox_positions_trade_book_and_trade_charges"
    && !brokerOrderFillQuantitiesReconcile(brokerOrders, brokerTrades)) {
    return { verified: false, pnl: null, reason: "Broker order filled quantities do not reconcile to unique trade-book fills." };
  }
  const orderIds = new Set(brokerOrders.map((order) => order?.order_id).filter(Boolean));
  const brokerFillIds = new Set();
  for (const trade of brokerTrades) {
    if (!trade || typeof trade.trade_id !== "string" || !trade.trade_id
      || brokerFillIds.has(trade.trade_id) || !orderIds.has(trade.order_id)
      || !Number.isFinite(Number(trade.quantity)) || Number(trade.quantity) <= 0
      || !Number.isFinite(Number(trade.average_price)) || Number(trade.average_price) <= 0
      || !["BUY", "SELL"].includes(String(trade.transaction_type).toUpperCase())) {
      return { verified: false, pnl: null, reason: "Broker trade book contains invalid, duplicate, or orphaned fills." };
    }
    brokerFillIds.add(trade.trade_id);
  }
  if (fillIds.size !== brokerFillIds.size || [...fillIds].some((id) => !brokerFillIds.has(id))) {
    return { verified: false, pnl: null, reason: "Local fill ledger does not reconcile to the broker trade book." };
  }
  let unrealized = 0;
  let brokerRealized = 0;
  for (const position of brokerPositions) {
    const openPnl = position?.unrealised == null ? Number.NaN : Number(position.unrealised);
    const closedPnl = position?.realised == null ? Number.NaN : Number(position.realised);
    if (!Number.isFinite(openPnl) || !Number.isFinite(closedPnl)) {
      return { verified: false, pnl: null, reason: "Broker position P&L fields are missing or invalid." };
    }
    unrealized += openPnl;
    brokerRealized += closedPnl;
  }
  if (!Number.isFinite(brokerRealized)) return { verified: false, pnl: null, reason: "Broker realized P&L is invalid." };
  const aggregateLedger = Number.isFinite(ledger.realizedPnl) && ledger.charges
    && Number.isFinite(ledger.charges.total) && ledger.charges.total >= 0;
  if (ledger.source === "upstox_positions_trade_book_and_trade_charges" && !aggregateLedger) {
    return { verified: false, pnl: null, reason: "Broker-derived session ledger is missing its aggregate realized P&L or charges total." };
  }
  const realized = aggregateLedger ? ledger.realizedPnl : fillRealized;
  const charges = aggregateLedger ? ledger.charges.total : fillCharges;
  if (aggregateLedger) {
    const bySegment = ledger.charges.bySegment;
    if (!bySegment || !PNL_CHARGE_SEGMENTS.every((segment) =>
      Number.isFinite(bySegment[segment]) && bySegment[segment] >= 0)
      || Math.abs(PNL_CHARGE_SEGMENTS.reduce((sum, segment) => sum + bySegment[segment], 0) - charges) > 0.01) {
      return { verified: false, pnl: null, reason: "Broker segment charge totals are incomplete or inconsistent." };
    }
  }
  if (Math.abs(brokerRealized - realized) > 1) {
    return { verified: false, pnl: null, reason: "Broker realized P&L does not reconcile to the persisted session ledger." };
  }
  return { verified: true, pnl: realized + unrealized - charges, realized, unrealized, charges };
}

export function createLiveTradingWorker({
  db,
  processAuthorizedSession,
  logger = console,
  workerId = randomUUID(),
  intervalMs = 2_000,
  leaseMs = DEFAULT_LEASE_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  maxConcurrentSessions = 2,
  now = () => Date.now(),
}) {
  if (!db || typeof processAuthorizedSession !== "function"
    || !Number.isSafeInteger(maxConcurrentSessions) || maxConcurrentSessions < 1) {
    throw new TypeError("A Firestore-compatible db and processAuthorizedSession callback are required.");
  }
  let timer = null;
  let stopped = true;
  let inFlight = false;

  async function claim(uid) {
    const ref = db.collection("liveTradingWorkerLeases").doc(uid);
    return db.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      const current = snapshot.exists ? snapshot.data() : {};
      const time = now();
      // A lease is exclusive even when two worker instances share a configured ID.
      // Re-entrant claims could otherwise advance the fencing token underneath an active cycle.
      if (current.owner && current.expiresAt > time) return null;
      const fencingToken = Number(current.fencingToken || 0) + 1;
      const lease = { owner: workerId, fencingToken, acquiredAt: time, heartbeatAt: time, expiresAt: time + leaseMs };
      tx.set(ref, lease);
      return { ref, ...lease };
    });
  }

  async function heartbeat(lease) {
    return db.runTransaction(async (tx) => {
      const snapshot = await tx.get(lease.ref);
      const current = snapshot.exists ? snapshot.data() : {};
      if (current.owner !== workerId || current.fencingToken !== lease.fencingToken || current.expiresAt <= now()) return false;
      const time = now();
      tx.set(lease.ref, { ...current, heartbeatAt: time, expiresAt: time + leaseMs });
      lease.heartbeatAt = time;
      lease.expiresAt = time + leaseMs;
      return true;
    });
  }

  async function release(lease) {
    await db.runTransaction(async (tx) => {
      const snapshot = await tx.get(lease.ref);
      const current = snapshot.exists ? snapshot.data() : {};
      if (current.owner === workerId && current.fencingToken === lease.fencingToken) {
        tx.set(lease.ref, { owner: null, fencingToken: lease.fencingToken, expiresAt: 0, releasedAt: now() });
      }
    });
  }

  async function processUid(uid, authorization, settingsId) {
    if (!validUid(uid)) return;
    const lease = await claim(uid);
    if (!lease) return;
    let heartbeatTimer = null;
    let leaseLost = false;
    try {
      heartbeatTimer = setInterval(() => {
        void heartbeat(lease).then((ok) => { if (!ok) leaseLost = true; }).catch(() => { leaseLost = true; });
      }, heartbeatMs);
      await processAuthorizedSession({
        uid,
        authorization,
        settingsId,
        workerId,
        fencingToken: lease.fencingToken,
        assertLease: async () => {
          if (leaseLost || !(await heartbeat(lease))) throw new Error("Live worker lease was lost; abort this strategy cycle.");
        },
        sessionDate: indiaSessionDateKey(now()),
      });
    } finally {
      clearInterval(heartbeatTimer);
      await release(lease).catch((error) => logger.error("Could not release live worker lease:", error.message));
    }
  }

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const settingsCollection = db.collection("brokerSettings");
      const [entrySnapshot, exitSnapshot] = await Promise.all([
        settingsCollection.where("liveAlgoEnabled", "==", true).limit(100).get(),
        settingsCollection.where("liveExitEnabled", "==", true).limit(100).get(),
      ]);
      const sessions = new Map();
      for (const doc of [...entrySnapshot.docs, ...exitSnapshot.docs]) sessions.set(doc.id, doc);
      const documents = [...sessions.values()];
      for (let index = 0; index < documents.length; index += maxConcurrentSessions) {
        const batch = documents.slice(index, index + maxConcurrentSessions);
        await Promise.all(batch.map((doc) =>
          processUid(doc.data()?.uid ?? doc.id, doc.data(), doc.id)
            .catch((error) => logger.error("Live trading worker session failed:", error.message))));
      }
    } catch (error) {
      logger.error("Live trading worker scan failed:", error.message);
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    void tick();
    timer = setInterval(() => { void tick(); }, intervalMs);
  }

  async function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    while (inFlight) await new Promise((resolve) => setTimeout(resolve, 25));
  }

  return Object.freeze({ start, stop, tick });
}
