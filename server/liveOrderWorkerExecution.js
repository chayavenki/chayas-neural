import { createHash } from "node:crypto";
import { evaluateLiveOrder, liveTradingReadiness } from "./liveTradingPolicy.js";
import { persistLiveExitIntentAndRequest, persistLivePositionEvent } from "./livePositionStore.js";
import {
  buildUpstoxV3MarketOrder, classifyUpstoxSubmission, liveOrderFingerprint, liveOrderIntentId,
} from "./liveOrderExecution.js";


export function upstoxStaticIpMatchesEgress({ response, registeredIp, egressIp }) {
  const registered = String(registeredIp ?? "").trim();
  const egress = String(egressIp ?? "").trim();
  if (!registered || !egress || registered !== egress) return false;
  if (response?.status && response.status !== "success") return false;
  const data = response?.data ?? response;
  const returned = [data?.primary_ip, data?.secondary_ip]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  return returned.some((value) => {
    if (value === egress) return true;
    const wildcard = value.indexOf("*");
    if (wildcard <= 0) return false;
    return egress.startsWith(value.slice(0, wildcard));
  });
}

async function verifyBrokerStaticIp({ broker, token, env }) {
  if (typeof broker.getStaticIp !== "function") return false;
  try {
    const response = await broker.getStaticIp(token);
    return upstoxStaticIpMatchesEgress({
      response,
      registeredIp: env.UPSTOX_REGISTERED_STATIC_IP,
      egressIp: env.UPSTOX_EGRESS_STATIC_IP,
    });
  } catch {
    return false;
  }
}

function buildStableRequestIds({ uid, cycleId, symbol }) {
  const seed = `${uid}:${cycleId}:${symbol}`;
  const digest = createHash("sha256").update(seed).digest("hex");
  return {
    requestId: `auto_${digest.slice(0, 48)}`,
    brokerTag: `a${digest.slice(0, 19)}`,
    positionId: `auto_${String(symbol).replace(/[^A-Za-z0-9_-]/g, "")}_${digest.slice(19, 35)}`,
  };
}

async function persistIntentCreation({ db, uid, workerId, fencingToken, intentRef, intent, fingerprint, now }) {
  return db.runTransaction(async (tx) => {
    const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
    const [leaseSnapshot, intentSnapshot] = await Promise.all([tx.get(leaseRef), tx.get(intentRef)]);
    const lease = leaseSnapshot.exists ? leaseSnapshot.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now) {
      throw new Error("Worker lease/fencing token is stale; no broker order was sent.");
    }
    if (intentSnapshot.exists) {
      const saved = intentSnapshot.data() ?? {};
      if (saved.fingerprint !== fingerprint) throw new Error("Stable request ID is already bound to a different order.");
      return { created: false, saved };
    }
    tx.create(intentRef, intent);
    return { created: true, saved: intent };
  });
}

async function persistIntentUpdate({ db, uid, workerId, fencingToken, intentRef, update, now }) {
  return db.runTransaction(async (tx) => {
    const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
    const [leaseSnapshot, intentSnapshot] = await Promise.all([tx.get(leaseRef), tx.get(intentRef)]);
    const lease = leaseSnapshot.exists ? leaseSnapshot.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now) {
      throw new Error("Worker lease/fencing token is stale; broker intent status remains unchanged.");
    }
    if (!intentSnapshot.exists) throw new Error("Durable live order intent disappeared.");
    tx.set(intentRef, { ...intentSnapshot.data(), ...update, updatedAt: now });
  });
}

/**
 * Submit one server-selected candidate only after the live policy approves it.
 * Durable intent creation is committed before the Upstox request. Ambiguous
 * broker outcomes are persisted as UNKNOWN and are never automatically retried.
 */
export async function executeGuardedLiveIndexCandidate({
  db, broker, uid, workerId, fencingToken, token, authorization, cycleId, sessionDate,
  candidate, funds, positions, dailyPnl, dailyPnlVerified, executeEnabled = false,
  env = process.env, now = () => Date.now(), assertLease,
  readinessEvaluator = liveTradingReadiness, policyEvaluator = evaluateLiveOrder,
}) {
  if (!executeEnabled) return { status: "DISABLED", orderSent: false, reason: "Worker order execution is disabled." };
  const currentTime = now();
  if (!db || !broker || typeof broker.placeMarketOrder !== "function" || !uid || !workerId
    || !Number.isSafeInteger(fencingToken) || typeof token !== "string" || token.length < 20
    || authorization?.uid !== uid || authorization?.liveAlgoEnabled !== true
    || !Number.isFinite(Number(authorization?.sessionExpiresAt))
    || Number(authorization.sessionExpiresAt) <= currentTime
    || typeof cycleId !== "string" || !cycleId
    || typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)
    || typeof assertLease !== "function"
    || !candidate || typeof candidate.symbol !== "string" || !candidate.symbol
    || !["BUY_CE", "BUY_PE"].includes(candidate.decision?.action)
    || !candidate.contract || typeof candidate.contract.instrumentKey !== "string"
    || !["NSE_FO", "BSE_FO"].includes(candidate.contract.segment)
    || !["CE", "PE"].includes(candidate.contract.optionType)
    || !Number.isSafeInteger(candidate.contract.lotSize) || candidate.contract.lotSize <= 0
    || !candidate.optionQuote || !candidate.tradePlan
    || !Number.isFinite(Number(candidate.tradePlan.riskPerUnit)) || Number(candidate.tradePlan.riskPerUnit) <= 0
    || !Number.isFinite(Number(candidate.tradePlan.targetR)) || Number(candidate.tradePlan.targetR) <= 0
    || !Array.isArray(positions) || dailyPnlVerified !== true || !Number.isFinite(dailyPnl)) {
    return { status: "BLOCKED", orderSent: false, reason: "Authenticated live authorization, candidate, broker snapshots, or risk data are incomplete." };
  }
  const instrument = {
    instrument_key: candidate.contract.instrumentKey,
    segment: candidate.contract.segment,
    instrument_type: candidate.contract.optionType,
    lot_size: candidate.contract.lotSize,
  };
  const quantity = Number(candidate.tradePlan.quantity);
  const transactionType = "BUY";
  const orderType = "MARKET";
  const product = "I";
  const registeredIp = typeof env.UPSTOX_REGISTERED_STATIC_IP === "string" ? env.UPSTOX_REGISTERED_STATIC_IP.trim() : "";
  const egressIp = typeof env.UPSTOX_EGRESS_STATIC_IP === "string" ? env.UPSTOX_EGRESS_STATIC_IP.trim() : "";
  const deploymentApproved = env.UPSTOX_LIVE_TRADING_ENABLED === "true"
    && env.UPSTOX_ALGO_COMPLIANCE_APPROVED === "true"
    && env.UPSTOX_STATIC_IP_VERIFIED === "true"
    && Boolean(registeredIp && egressIp && registeredIp === egressIp);
  const readiness = readinessEvaluator(env, true);
  const effectiveReadiness = deploymentApproved ? readiness : {
    ready: false, reasons: ["Upstox algo approval and registered static-IP routing are not verified."],
  };
  const policyDecision = policyEvaluator({
    settings: { enabled: true, mode: "AUTO" },
    readiness: effectiveReadiness, instrument, quote: candidate.optionQuote,
    funds, positions, dailyPnl, dailyPnlVerified,
    transactionType, orderType, product, quantity, now: currentTime, env,
  });
  if (!policyDecision.ok) return { status: "BLOCKED", orderSent: false, reason: policyDecision.reason };
  await assertLease();
  if (!await verifyBrokerStaticIp({ broker, token, env })) {
    return { status: "BLOCKED", orderSent: false, reason: "Upstox registered static IP does not match the configured runtime egress IP." };
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0
    || !Number.isSafeInteger(instrument.lot_size) || quantity % instrument.lot_size !== 0) {
    return { status: "BLOCKED", orderSent: false, reason: "Candidate quantity is not a valid broker lot multiple." };
  }

  const ids = buildStableRequestIds({ uid, cycleId, symbol: candidate.symbol });
  const normalizedOrder = {
    instrumentKey: instrument.instrument_key, transactionType, orderType, product,
    quantity, tag: ids.brokerTag,
  };
  const fingerprint = liveOrderFingerprint(normalizedOrder);
  const intentRef = db.collection("liveOrderIntents").doc(liveOrderIntentId(uid, ids.requestId));
  const intent = {
    uid, requestId: ids.requestId, fingerprint,
    instrumentKey: instrument.instrument_key, transactionType, orderType, product, quantity,
    tag: ids.brokerTag, brokerTag: ids.brokerTag,
    positionId: ids.positionId, positionEffect: "ENTRY",
    contract: {
      instrumentKey: candidate.contract.instrumentKey,
      underlyingKey: candidate.contract.underlyingKey,
      tradingSymbol: candidate.contract.tradingSymbol,
      strikePrice: candidate.contract.strikePrice,
      expiry: candidate.contract.expiry,
      optionType: candidate.contract.optionType,
      segment: candidate.contract.segment,
      exchange: candidate.contract.exchange,
      lotSize: candidate.contract.lotSize,
    },
    strategyPlan: {
      riskPerUnit: Number(candidate.tradePlan.riskPerUnit),
      targetR: Number(candidate.tradePlan.targetR),
    },
    cycleId, sessionDate, indexSymbol: candidate.symbol,
    status: "SUBMITTING", sessionExpiresAt: authorization.sessionExpiresAt,
    createdAt: currentTime, updatedAt: currentTime,
    workerId, fencingToken,
  };
  await assertLease();
  const created = await persistIntentCreation({
    db, uid, workerId, fencingToken, intentRef, intent, fingerprint, now: currentTime,
  });
  if (!created.created) {
    return {
      status: created.saved.status ?? "UNKNOWN",
      orderSent: false, duplicate: true, requestId: ids.requestId,
      orderId: created.saved.orderId ?? null,
      reason: "This deterministic cycle intent already exists and will not be resubmitted.",
    };
  }

  await assertLease();
  const payload = buildUpstoxV3MarketOrder(normalizedOrder);
  let classification;
  let placed = null;
  try {
    placed = await broker.placeMarketOrder(token, payload);
    classification = classifyUpstoxSubmission({
      httpStatus: 200, payload: { data: { order_id: placed.orderId } },
    });
  } catch (error) {
    classification = classifyUpstoxSubmission({
      httpStatus: error.status ?? 0, payload: error.payload ?? null,
    });
  }
  if (classification.status === "SUBMITTED") {
    await persistIntentUpdate({
      db, uid, workerId, fencingToken, intentRef,
      update: { status: "SUBMITTED", orderId: classification.orderId, brokerResponse: placed?.raw ?? null },
      now: now(),
    });
    return {
      status: "SUBMITTED", orderSent: true, submissionAttempted: true,
      requestId: ids.requestId, orderId: classification.orderId,
    };
  }
  const update = classification.status === "REJECTED"
    ? { status: "REJECTED", statusMessage: classification.message }
    : { status: "UNKNOWN", statusMessage: classification.message || "Broker submission outcome is ambiguous; reconcile by unique broker tag." };
  await persistIntentUpdate({
    db, uid, workerId, fencingToken, intentRef, update, now: now(),
  });
  return {
    status: classification.status,
    orderSent: classification.status === "REJECTED" ? false : null,
    submissionAttempted: true,
    requestId: ids.requestId, reason: classification.message,
  };
}


/** Submit a risk-reducing SELL only for a verified, bot-owned long position. */
export async function executeGuardedLiveIndexExit({
  db, broker, uid, workerId, fencingToken, token, authorization, cycleId, sessionDate,
  position, quote, funds, brokerPositions, dailyPnl = null, dailyPnlVerified = false,
  executeEnabled = false, env = process.env, now = () => Date.now(), assertLease,
  readinessEvaluator = liveTradingReadiness, policyEvaluator = evaluateLiveOrder,
}) {
  if (!executeEnabled) return { status: "DISABLED", orderSent: false, reason: "Worker order execution is disabled." };
  const currentTime = now();
  if (!db || !broker || typeof broker.placeMarketOrder !== "function" || !uid || !workerId
    || !Number.isSafeInteger(fencingToken) || typeof token !== "string" || token.length < 20
    || authorization?.uid !== uid || authorization?.liveExitEnabled !== true
    || !Number.isFinite(Number(authorization?.sessionExpiresAt))
    || Number(authorization.sessionExpiresAt) <= currentTime
    || typeof cycleId !== "string" || !cycleId
    || typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)
    || typeof assertLease !== "function"
    || !position || position.status !== "OPEN"
    || typeof position.positionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(position.positionId)
    || !Number.isSafeInteger(position.quantity) || position.quantity <= 0
    || !position.contract?.instrumentKey || !["NSE_FO", "BSE_FO"].includes(position.contract.segment)
    || !["CE", "PE"].includes(position.contract.optionType)
    || !Number.isSafeInteger(position.contract.lotSize) || position.contract.lotSize <= 0
    || quote?.instrumentKey !== position.contract.instrumentKey
    || !Number.isFinite(quote?.lastPrice) || quote.lastPrice <= 0
    || !Number.isFinite(quote?.lastTradeTime) || currentTime - quote.lastTradeTime < 0
    || currentTime - quote.lastTradeTime > 15_000
    || !Array.isArray(brokerPositions)) {
    return { status: "BLOCKED", orderSent: false, reason: "Session exit authorization, bot-owned position, contract or broker position data is incomplete." };
  }
  const instrument = {
    instrument_key: position.contract.instrumentKey,
    segment: position.contract.segment,
    instrument_type: position.contract.optionType,
    lot_size: position.contract.lotSize,
  };
  const deploymentApproved = env.UPSTOX_LIVE_TRADING_ENABLED === "true"
    && env.UPSTOX_ALGO_COMPLIANCE_APPROVED === "true"
    && env.UPSTOX_STATIC_IP_VERIFIED === "true"
    && Boolean(String(env.UPSTOX_REGISTERED_STATIC_IP ?? "").trim()
      && String(env.UPSTOX_EGRESS_STATIC_IP ?? "").trim()
      && String(env.UPSTOX_REGISTERED_STATIC_IP).trim() === String(env.UPSTOX_EGRESS_STATIC_IP).trim());
  const readiness = readinessEvaluator(env, true);
  const effectiveReadiness = deploymentApproved ? readiness : {
    ready: false, reasons: ["Upstox algo approval and registered static-IP routing are not verified."],
  };
  const policyDecision = policyEvaluator({
    settings: { enabled: true, mode: "AUTO" }, readiness: effectiveReadiness,
    instrument, quote, funds, positions: brokerPositions,
    dailyPnl, dailyPnlVerified,
    transactionType: "SELL", orderType: "MARKET", product: "I",
    quantity: position.quantity, now: currentTime, env,
  });
  if (!policyDecision.ok) return { status: "BLOCKED", orderSent: false, reason: policyDecision.reason };
  await assertLease();
  if (!await verifyBrokerStaticIp({ broker, token, env })) {
    return { status: "BLOCKED", orderSent: false, reason: "Upstox registered static IP does not match the configured runtime egress IP." };
  }

  const ids = buildStableRequestIds({
    uid, cycleId, symbol: `${position.contract.underlyingKey ?? "INDEX"}_EXIT_${position.positionId}`,
  });
  const normalizedOrder = {
    instrumentKey: instrument.instrument_key, transactionType: "SELL",
    orderType: "MARKET", product: "I", quantity: position.quantity, tag: ids.brokerTag,
  };
  const fingerprint = liveOrderFingerprint(normalizedOrder);
  const intentRef = db.collection("liveOrderIntents").doc(liveOrderIntentId(uid, ids.requestId));
  const intent = {
    uid, requestId: ids.requestId, fingerprint,
    instrumentKey: instrument.instrument_key, transactionType: "SELL",
    orderType: "MARKET", product: "I", quantity: position.quantity,
    tag: ids.brokerTag, brokerTag: ids.brokerTag,
    positionId: position.positionId, positionEffect: "EXIT",
    contract: position.contract, exitReason: position.exitReason ?? "PROTECTIVE_EXIT",
    cycleId, sessionDate, sessionExpiresAt: authorization.sessionExpiresAt, status: "SUBMITTING",
    createdAt: currentTime, updatedAt: currentTime, workerId, fencingToken,
  };
  const event = {
    type: "EXIT_REQUESTED", eventId: `exit-request:${ids.requestId}`,
    requestId: ids.requestId, quantity: position.quantity, reason: position.exitReason ?? "PROTECTIVE_EXIT",
  };
  await assertLease();
  const reserved = await persistLiveExitIntentAndRequest({
    db, uid, positionId: position.positionId, workerId, fencingToken,
    intent, intentRef, event, now,
  });
  if (reserved.duplicate) {
    return {
      status: reserved.intent?.status ?? "UNKNOWN", orderSent: false,
      duplicate: true, requestId: ids.requestId, orderId: reserved.intent?.orderId ?? null,
    };
  }

  await assertLease();
  const payload = buildUpstoxV3MarketOrder(normalizedOrder);
  let classification;
  let placed = null;
  try {
    placed = await broker.placeMarketOrder(token, payload);
    classification = classifyUpstoxSubmission({ httpStatus: 200, payload: { data: { order_id: placed.orderId } } });
  } catch (error) {
    classification = classifyUpstoxSubmission({ httpStatus: error.status ?? 0, payload: error.payload ?? null });
  }
  if (classification.status === "SUBMITTED") {
    await persistIntentUpdate({
      db, uid, workerId, fencingToken, intentRef,
      update: { status: "SUBMITTED", orderId: classification.orderId, brokerResponse: placed?.raw ?? null },
      now: now(),
    });
    return {
      status: "SUBMITTED", orderSent: true, submissionAttempted: true,
      requestId: ids.requestId, orderId: classification.orderId,
    };
  }
  const update = classification.status === "REJECTED"
    ? { status: "REJECTED", statusMessage: classification.message }
    : { status: "UNKNOWN", statusMessage: classification.message || "Exit submission outcome is ambiguous; reconcile by unique broker tag." };
  await persistIntentUpdate({ db, uid, workerId, fencingToken, intentRef, update, now: now() });
  if (classification.status === "REJECTED") {
    // A definite broker rejection means no SELL was accepted. Release the
    // durable EXIT_PENDING reservation so a later protective cycle can retry.
    await persistLivePositionEvent({
      db, uid, positionId: position.positionId, workerId, fencingToken, now,
      event: {
        type: "EXIT_CANCELLED",
        eventId: `exit-cancel:${ids.requestId}`,
        reason: classification.message || "Upstox rejected the protective exit order.",
        occurredAt: now(),
      },
    });
  }
  return {
    status: classification.status,
    orderSent: classification.status === "REJECTED" ? false : null,
    submissionAttempted: true, requestId: ids.requestId, reason: classification.message,
  };
}

export { buildStableRequestIds };
