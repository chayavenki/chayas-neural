import { reconcileAndPersistLiveOrderIntent } from "./liveOrderReconciliationService.js";

async function revokeAuthorization({ db, settingsId, expectedExpiry, reason, now }) {
  const ref = db.collection("brokerSettings").doc(settingsId);
  await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) return;
    const current = snapshot.data() ?? {};
    if (Number(current.sessionExpiresAt) !== Number(expectedExpiry)) return;
    tx.set(ref, {
      ...current,
      liveAlgoEnabled: false,
      liveExitEnabled: false,
      authorizationRevokedAt: now(),
      authorizationRevocationReason: reason,
      updatedAt: now(),
    });
  });
}

/**
 * Safe background processor for an already authorized account. It verifies
 * the stored token belongs to the broker user bound to the app session and
 * reconciles submitted orders only. It deliberately never creates new orders.
 */
export function createAuthorizedSessionReconciliationProcessor({
  db, broker, loadToken, runStrategyCycle = null, runExitCycle = null, logger = console, now = () => Date.now(),
}) {
  if (!db || !broker || typeof loadToken !== "function") {
    throw new TypeError("Firestore, Upstox broker adapter, and token loader are required.");
  }
  return async function processAuthorizedSession({
    uid, authorization, settingsId, workerId, fencingToken, assertLease,
  }) {
    const expiry = Number(authorization?.sessionExpiresAt);
    if (!uid || authorization?.uid !== uid || !settingsId
      || !(authorization?.liveAlgoEnabled === true || authorization?.liveExitEnabled === true)
      || !Number.isFinite(expiry) || expiry <= now()
      || typeof authorization?.brokerUserId !== "string" || !authorization.brokerUserId) {
      if (settingsId && Number.isFinite(expiry)) {
        await revokeAuthorization({
          db, settingsId, expectedExpiry: expiry,
          reason: "App session expired or broker identity binding is incomplete.", now,
        });
      }
      return { status: "REVOKED", reconciledIntents: 0, reason: "Session authorization is invalid or expired." };
    }

    const tokenRecord = await loadToken(uid);
    if (!tokenRecord || typeof tokenRecord.token !== "string" || !Number.isFinite(tokenRecord.expiresAt) || tokenRecord.expiresAt <= now()
      || tokenRecord.userId !== authorization.brokerUserId) {
      await revokeAuthorization({
        db, settingsId, expectedExpiry: expiry,
        reason: "Upstox token is missing, expired, or bound to a different broker user.", now,
      });
      return { status: "REVOKED", reconciledIntents: 0, reason: "Upstox credentials are unavailable or mismatched." };
    }

    let profile;
    try {
      profile = await broker.getProfile(tokenRecord.token);
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        await revokeAuthorization({
          db, settingsId, expectedExpiry: expiry,
          reason: "Upstox rejected the stored access token.", now,
        });
        return { status: "REVOKED", reconciledIntents: 0, reason: "Upstox access token was rejected." };
      }
      throw error;
    }
    if (profile.user_id !== authorization.brokerUserId) {
      await revokeAuthorization({
        db, settingsId, expectedExpiry: expiry,
        reason: "Authenticated Upstox profile does not match the authorized broker account.", now,
      });
      return { status: "REVOKED", reconciledIntents: 0, reason: "Upstox profile identity mismatch." };
    }

    await assertLease();
    const [brokerOrders, brokerTrades] = await Promise.all([
      broker.getOrderBook(tokenRecord.token),
      broker.getTradeBook(tokenRecord.token),
    ]);
    await assertLease();

    const intentSnapshot = await db.collection("liveOrderIntents")
      .where("uid", "==", uid).limit(200).get();
    let reconciledIntents = 0;
    let unknownIntents = 0;
    let unmappedFills = 0;
    for (const document of intentSnapshot.docs) {
      const intent = document.data() ?? {};
      if (["FILLED", "CANCELLED", "REJECTED"].includes(intent.status)
        || intent.reconciliationTerminal === true) continue;
      let intentForReconciliation = intent;
      if (!intentForReconciliation.orderId && intentForReconciliation.brokerTag) {
        const taggedOrders = brokerOrders.filter((order) => order?.tag === intentForReconciliation.brokerTag);
        if (taggedOrders.length !== 1 || typeof taggedOrders[0]?.order_id !== "string") {
          unknownIntents += 1;
          continue;
        }
        intentForReconciliation = { ...intentForReconciliation, orderId: taggedOrders[0].order_id };
      }
      if (!intentForReconciliation.orderId) {
        unknownIntents += 1;
        continue;
      }
      await assertLease();
      const result = await reconcileAndPersistLiveOrderIntent({
        db, uid, workerId, fencingToken,
        intent: intentForReconciliation,
        intentRef: db.collection("liveOrderIntents").doc(document.id),
        brokerOrders, brokerTrades, now,
      });
      if (result.status === "UNKNOWN") unknownIntents += 1;
      else if (result.status === "UNMAPPED_POSITION") unmappedFills += 1;
      else reconciledIntents += 1;
    }
    let exitCycle = null;
    if (authorization.liveExitEnabled === true && typeof runExitCycle === "function") {
      await assertLease();
      exitCycle = await runExitCycle({ uid, workerId, fencingToken, token: tokenRecord.token, authorization, assertLease });
    }
    let strategyCycle = null;
    if (authorization.liveAlgoEnabled === true && typeof runStrategyCycle === "function") {
      await assertLease();
      strategyCycle = await runStrategyCycle({ uid, workerId, fencingToken, token: tokenRecord.token, authorization, assertLease });
    }
    return {
      status: "RECONCILED",
      exitCycle,
      strategyCycle,
      reconciledIntents,
      unknownIntents,
      unmappedFills,
      liveEntryAuthorized: authorization.liveAlgoEnabled === true,
      liveExitAuthorized: authorization.liveExitEnabled === true,
    };
  };
}
