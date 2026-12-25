import { executeGuardedLiveIndexCandidate } from "./liveOrderWorkerExecution.js";
import { createHash } from "node:crypto";
import { fetchFiveIndexMarketData } from "./liveIndexMarketData.js";
import { updatePersistedFiveIndexModels } from "./liveIndexModelState.js";
import {
  buildBrokerSessionPnlLedger, calculateVerifiedSessionPnl,
  formatUpstoxSessionDate, indiaFinancialYearKey,
} from "./liveTradingWorker.js";
import {
  evaluateFiveIndexSignal, evaluateFiveIndexStrategyCycle, prepareHistoricalIndexStrategy,
} from "./liveIndexStrategyEngine.js";
import { selectNearestExpiryIndexOption } from "./liveIndexOptionContracts.js";
import { FIVE_INDEXES } from "./liveIndexMarketData.js";
import { marketSessionOpen } from "./liveTradingPolicy.js";

function strategyCycleDocumentId(uid, sessionDate, bucket) {
  return createHash("sha256").update(`${uid}:${sessionDate}:${bucket}`).digest("hex");
}

async function persistStrategyCycle({
  db, uid, workerId, fencingToken, sessionDate, bucket, cycle, ledger, pnl, now,
}) {
  const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
  const cycleRef = db.collection("liveStrategyCycles").doc(strategyCycleDocumentId(uid, sessionDate, bucket));
  const pnlRef = db.collection("liveTradingPnl").doc(`${uid}_${sessionDate}`);
  return db.runTransaction(async (tx) => {
    const [leaseSnapshot, cycleSnapshot] = await Promise.all([tx.get(leaseRef), tx.get(cycleRef)]);
    const lease = leaseSnapshot.exists ? leaseSnapshot.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now) {
      throw new Error("Worker lease/fencing token is stale; strategy cycle was not persisted.");
    }
    const selected = cycle.selected.map((item) => ({
      symbol: item.symbol, underlyingKey: item.underlyingKey,
      decision: item.decision, contract: item.contract, tradePlan: item.tradePlan,
      qualification: item.qualification,
    }));
    const record = {
      uid, sessionDate, bucket, status: cycle.status, selected,
      rejected: cycle.rejected, evaluatedAt: now, brokerPnlVerified: pnl.verified,
      dailyPnl: pnl.pnl, availableCapital: ledger.availableCapital ?? null,
    };
    tx.set(pnlRef, { ...ledger, uid, netPnl: pnl.pnl, verified: pnl.verified, updatedAt: now });
    if (!cycleSnapshot.exists) tx.create(cycleRef, record);
    return cycleSnapshot.exists ? cycleSnapshot.data() : record;
  });
}

/**
 * Build and persist an auditable five-index signal cycle for an authorized
 * account. This runtime never places, modifies, or cancels broker orders.
 */
async function persistExecutionResults({ db, uid, workerId, fencingToken, cycleId, executions, now }) {
  const leaseRef = db.collection("liveTradingWorkerLeases").doc(uid);
  const cycleRef = db.collection("liveStrategyCycles").doc(cycleId);
  await db.runTransaction(async (tx) => {
    const [leaseSnapshot, cycleSnapshot] = await Promise.all([tx.get(leaseRef), tx.get(cycleRef)]);
    const lease = leaseSnapshot.exists ? leaseSnapshot.data() : {};
    if (lease.owner !== workerId || lease.fencingToken !== fencingToken || Number(lease.expiresAt) <= now) {
      throw new Error("Worker lease/fencing token is stale; execution results were not attached to the strategy cycle.");
    }
    if (!cycleSnapshot.exists) throw new Error("Strategy cycle record disappeared before execution results were persisted.");
    tx.set(cycleRef, { ...cycleSnapshot.data(), executions, updatedAt: now });
  });
}

export function createLiveIndexStrategyRuntime({
  db, broker, fetchInstrumentMaster, loadMarketCalendar, now = () => Date.now(),
  maxLots = 1, maxOrderValue = 10_000, maxOpenPositions = 1, maxDailyLoss = 2_000,
  candleCacheTtlMs = 60_000, executeLiveOrders = false, env = process.env,
}) {
  if (!db || !broker || typeof fetchInstrumentMaster !== "function" || typeof loadMarketCalendar !== "function") {
    throw new TypeError("Firestore, Upstox broker, instrument-master loader, and verified market calendar are required.");
  }
  const candleCaches = new Map();
  return async function runCycle({ uid, workerId, fencingToken, token, authorization, assertLease }) {
    const cycleNow = now();
    await assertLease();
    let marketData;
    try {
      const calendar = await loadMarketCalendar({ token });
      if (calendar?.verified !== true || !Array.isArray(calendar.holidays)) {
        return { status: "BLOCKED", reason: "Verified Upstox market holiday calendar is unavailable." };
      }
      if (!marketSessionOpen(cycleNow, null, calendar.holidays)) return { status: "MARKET_CLOSED", selected: [] };
      let cache = candleCaches.get(uid);
      if (!cache) { cache = new Map(); candleCaches.set(uid, cache); }
      marketData = await fetchFiveIndexMarketData({
        broker, token, now: cycleNow, candleCache: cache, candleCacheTtlMs,
      });
      await assertLease();
      const models = await updatePersistedFiveIndexModels({
        db, uid, workerId, fencingToken, snapshots: marketData.snapshots, now: now(),
      });
      await assertLease();

      const [brokerPositions, brokerOrders, brokerTrades, funds] = await Promise.all([
        broker.getPositions(token), broker.getOrderBook(token),
        broker.getTradeBook(token), broker.getFunds(token),
      ]);
      await assertLease();
      const upstoxDate = formatUpstoxSessionDate(marketData.sessionDate);
      const chargesBySegment = await broker.getSessionCharges(token, {
        trades: brokerTrades, fromDate: upstoxDate, toDate: upstoxDate,
        financialYear: indiaFinancialYearKey(marketData.sessionDate),
      });
      const ledger = buildBrokerSessionPnlLedger({
        brokerPositions, brokerOrders, brokerTrades, chargesBySegment,
        sessionDate: marketData.sessionDate, generatedAt: now(),
      });
      const pnl = calculateVerifiedSessionPnl({
        ledger, brokerPositions, brokerOrders, brokerTrades, sessionDate: marketData.sessionDate,
      });
      if (!pnl.verified) {
        return { status: "BLOCKED", reason: pnl.reason || "Broker P&L is not reconciled.", models };
      }
      const availableCapital = Number(funds?.equity?.available_margin);
      if (!Number.isFinite(availableCapital) || availableCapital <= 0) {
        return { status: "BLOCKED", reason: "Upstox available margin is missing or invalid.", models };
      }
      const [openPositionSnapshot, intentSnapshot] = await Promise.all([
        db.collection("liveTradingPositions").where("uid", "==", uid).limit(100).get(),
        db.collection("liveOrderIntents").where("uid", "==", uid).limit(200).get(),
      ]);
      const openPositions = openPositionSnapshot.docs.filter((doc) =>
        ["OPEN", "EXIT_PENDING", "PENDING_ENTRY"].includes(doc.data()?.status));
      const pendingEntryIntents = intentSnapshot.docs.filter((doc) => {
        const intent = doc.data() ?? {};
        return intent.transactionType === "BUY"
          && !["FILLED", "CANCELLED", "REJECTED"].includes(intent.status)
          && intent.reconciliationTerminal !== true;
      });
      const pendingBrokerOrders = brokerOrders.filter((order) =>
        !["complete", "cancelled", "rejected"].includes(String(order?.status ?? "").trim().toLowerCase()));
      const instrumentMaster = await fetchInstrumentMaster();
      await assertLease();

      const optionContracts = [];
      if (openPositions.length < maxOpenPositions && pendingEntryIntents.length === 0 && pendingBrokerOrders.length === 0) {
        for (const index of FIVE_INDEXES) {
        const snapshot = marketData.snapshots[index.symbol];
        const preparedStrategy = snapshot
          ? prepareHistoricalIndexStrategy({
            underlyingKey: index.instrumentKey, symbol: index.symbol,
            candles5m: snapshot.candles5m, candles1d: snapshot.candles1d, now: cycleNow,
          })
          : null;
        const decision = evaluateFiveIndexSignal({
          snapshot, model: models[index.instrumentKey], preparedStrategy, now: cycleNow,
        });
        if (decision.action === "HOLD") continue;
        const contract = selectNearestExpiryIndexOption(instrumentMaster, {
          underlyingKey: index.instrumentKey, optionType: decision.optionType,
          spot: snapshot.quote.lastPrice, now: cycleNow,
        });
        if (contract) optionContracts.push(contract);
        }
      }
      const optionQuotes = optionContracts.length
        ? await broker.getMarketQuotes(token, [...new Set(optionContracts.map((item) => item.instrumentKey))])
        : {};
      await assertLease();

      const cycle = openPositions.length >= maxOpenPositions
        ? { status: "POSITION_ALREADY_OPEN", selected: [], candidates: [], rejected: [{ reason: "A bot-owned live position is already open." }] }
        : pendingEntryIntents.length > 0
          ? { status: "ORDER_PENDING", selected: [], candidates: [], rejected: [{ reason: "A bot entry order is still unresolved; no additional entry may be generated." }] }
          : pendingBrokerOrders.length > 0
            ? { status: "BROKER_ORDER_PENDING", selected: [], candidates: [], rejected: [{ reason: "An Upstox broker order remains open or in an unknown state; no additional entry may be generated." }] }
            : evaluateFiveIndexStrategyCycle({
              snapshots: marketData.snapshots,
              models,
              instrumentMaster,
              optionQuotes,
              risk: { pnlVerified: true, dailyPnl: pnl.pnl, availableCapital },
              now: cycleNow, maxOpenPositions, maxLots, maxOrderValue, maxDailyLoss,
            });
      ledger.availableCapital = availableCapital;
      const bucket = Math.floor(cycleNow / 5_000);
      const cycleId = strategyCycleDocumentId(uid, marketData.sessionDate, bucket);
      const persisted = await persistStrategyCycle({
        db, uid, workerId, fencingToken,
        sessionDate: marketData.sessionDate, bucket, cycle, ledger, pnl, now: now(),
      });
      const executions = [];
      if (executeLiveOrders && authorization?.liveAlgoEnabled === true) {
        for (const candidate of cycle.selected.slice(0, 1)) {
          await assertLease();
          const execution = await executeGuardedLiveIndexCandidate({
            db, broker, uid, workerId, fencingToken, token, authorization,
            cycleId, sessionDate: marketData.sessionDate, candidate,
            funds, positions: brokerPositions,
            dailyPnl: pnl.pnl, dailyPnlVerified: pnl.verified,
            executeEnabled: true, env, now, assertLease,
            marketHolidays: calendar.holidays, marketCalendarVerified: true,
          });
          executions.push(execution);
        }
        if (executions.length) {
          await persistExecutionResults({
            db, uid, workerId, fencingToken, cycleId, executions, now: now(),
          });
        }
      }
      return {
        status: persisted.status,
        cycleId,
        selected: persisted.selected ?? [],
        rejected: persisted.rejected ?? [],
        executions,
        dailyPnl: pnl.pnl,
        availableCapital,
        models,
      };
    } catch (error) {
      return { status: "BLOCKED", reason: error.message || "Strategy cycle failed closed." };
    }
  };
}
