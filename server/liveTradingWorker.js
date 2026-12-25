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

export function calculateVerifiedSessionPnl({ ledger, brokerPositions, brokerOrders, brokerTrades, sessionDate }) {
  if (!ledger || ledger.sessionDate !== sessionDate || ledger.reconciled !== true
    || !Array.isArray(ledger.fills) || !Array.isArray(brokerPositions)
    || !Array.isArray(brokerOrders) || !Array.isArray(brokerTrades)) {
    return { verified: false, pnl: null, reason: "Session ledger or broker reconciliation is incomplete." };
  }
  const fillIds = new Set();
  let realized = 0;
  let charges = 0;
  for (const fill of ledger.fills) {
    if (!fill || typeof fill.fillId !== "string" || fillIds.has(fill.fillId)
      || !Number.isFinite(fill.realizedPnl) || !Number.isFinite(fill.charges)) {
      return { verified: false, pnl: null, reason: "Fill ledger contains missing, duplicate, or invalid accounting data." };
    }
    fillIds.add(fill.fillId);
    realized += fill.realizedPnl;
    charges += fill.charges;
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
    return { verified: false, pnl: null, reason: "Local fill ledger does not reconcile to the broker order book." };
  }
  let unrealized = 0;
  for (const position of brokerPositions) {
    const value = Number(position.unrealised ?? position.unrealized ?? 0);
    if (!Number.isFinite(value)) return { verified: false, pnl: null, reason: "Broker unrealized P&L is invalid." };
    unrealized += value;
  }
  const brokerRealized = brokerPositions.reduce((sum, position) => sum + Number(position.realised ?? position.realized ?? 0), 0);
  if (!Number.isFinite(brokerRealized) || Math.abs(brokerRealized - realized) > 1) {
    return { verified: false, pnl: null, reason: "Broker realized P&L does not reconcile to the fill ledger." };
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
  now = () => Date.now(),
}) {
  if (!db || typeof processAuthorizedSession !== "function") {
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

  async function processUid(uid) {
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
      const snapshot = await db.collection("brokerSettings")
        .where("liveAlgoEnabled", "==", true).limit(100).get();
      await Promise.all(snapshot.docs.map((doc) => processUid(doc.data()?.uid ?? doc.id)
        .catch((error) => logger.error("Live trading worker session failed:", error.message))));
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
