import { createHash } from "node:crypto";
import { LiveTickModels } from "./liveTickModels.js";
import { FIVE_INDEXES } from "./liveIndexMarketData.js";

function modelDocumentId(uid, instrumentKey) {
  return `${uid}__${createHash("sha256").update(instrumentKey).digest("hex")}`;
}

async function persistModelState({ db, uid, workerId, fencingToken, instrumentKey, state, previousUpdatedAt, now }) {
  const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
  const modelRef = db.collection("liveIndexModelStates").doc(modelDocumentId(uid, instrumentKey));
  await db.runTransaction(async (tx) => {
    const [leaseSnapshot, modelSnapshot] = await Promise.all([tx.get(leaseRef), tx.get(modelRef)]);
    const lease = leaseSnapshot.exists ? leaseSnapshot.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now) {
      throw new Error("Worker lease/fencing token is stale; index model state was not persisted.");
    }
    const currentUpdatedAt = modelSnapshot.exists ? modelSnapshot.get("updatedAt") : null;
    if (currentUpdatedAt !== previousUpdatedAt) {
      throw new Error("Index model state changed concurrently; refusing to overwrite a newer model snapshot.");
    }
    tx.set(modelRef, {
      uid, instrumentKey, state, updatedAt: now, workerId, fencingToken,
    });
  });
}

/**
 * Restore, observe and persist all five index tick models under the current
 * account lease. Only fresh quote observations update model state.
 */
export async function updatePersistedFiveIndexModels({
  db, uid, workerId, fencingToken, snapshots, now = Date.now(),
}) {
  if (!db || !uid || !workerId || !Number.isSafeInteger(fencingToken) || !snapshots) {
    throw new TypeError("A leased account, Firestore, and five-index snapshots are required.");
  }
  const output = {};
  for (const index of FIVE_INDEXES) {
    const snapshot = snapshots[index.symbol];
    const quote = snapshot?.quote;
    const model = new LiveTickModels(index.instrumentKey);
    const ref = db.collection("liveIndexModelStates").doc(modelDocumentId(uid, index.instrumentKey));
    const saved = await ref.get();
    const previousUpdatedAt = saved.exists ? saved.get("updatedAt") : null;
    if (saved.exists) model.restoreState(saved.get("state"));
    const before = model.snapshot().observedTicks;
    if (snapshot?.quoteFresh === true && Number.isFinite(quote?.lastPrice)
      && quote.lastPrice > 0 && Number.isFinite(quote.lastTradeTime)) {
      model.observe(quote.lastPrice, quote.lastTradeTime);
    }
    if (model.snapshot().observedTicks !== before) {
      await persistModelState({
        db, uid, workerId, fencingToken, instrumentKey: index.instrumentKey,
        state: model.exportState(), previousUpdatedAt, now,
      });
    }
    output[index.instrumentKey] = model.snapshot();
  }
  return output;
}
