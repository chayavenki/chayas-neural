import { evaluateLiveIndexPositionExit } from "./liveIndexStrategyEngine.js";
import { executeGuardedLiveIndexExit } from "./liveOrderWorkerExecution.js";
import { marketSessionOpen } from "./liveTradingPolicy.js";

function indiaDateKey(time) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(time));
}

/**
 * Monitor only durable bot-owned OPEN positions. Exit requests are atomically
 * reserved before the broker call; exit-only authorization is sufficient.
 */
export function createLiveIndexExitRuntime({
  db, broker, loadMarketCalendar, executeLiveOrders = false, env = process.env, now = () => Date.now(),
}) {
  if (!db || !broker || typeof broker.getMarketQuotes !== "function"
    || typeof broker.getPositions !== "function" || typeof loadMarketCalendar !== "function") {
    throw new TypeError("Firestore, authenticated Upstox quote/position adapters, and verified market calendar are required.");
  }
  return async function runExitCycle({ uid, workerId, fencingToken, token, authorization, assertLease }) {
    const cycleNow = now();
    if (authorization?.liveExitEnabled !== true) return { status: "EXIT_NOT_AUTHORIZED", decisions: [] };
    await assertLease();
    try {
      const calendar = await loadMarketCalendar({ token });
      if (calendar?.verified !== true || !Array.isArray(calendar.holidays)) {
        return { status: "BLOCKED", decisions: [], reason: "Verified Upstox market holiday calendar is unavailable." };
      }
      if (!marketSessionOpen(cycleNow, null, calendar.holidays)) return { status: "MARKET_CLOSED", decisions: [] };
      const positionSnapshot = await db.collection("liveTradingPositions")
        .where("uid", "==", uid).limit(100).get();
      const positions = positionSnapshot.docs
        .map((doc) => ({ ...doc.data(), positionId: doc.data()?.positionId ?? doc.id }))
        .filter((position) => position.status === "OPEN" && Number.isSafeInteger(position.quantity)
          && position.quantity > 0 && typeof position.contract?.instrumentKey === "string");
      if (!positions.length) return { status: "NO_OPEN_POSITIONS", decisions: [] };
      const instrumentKeys = [...new Set(positions.map((position) => position.contract.instrumentKey))];
      const [quotes, brokerPositions] = await Promise.all([
        broker.getMarketQuotes(token, instrumentKeys),
        broker.getPositions(token),
      ]);
      await assertLease();
      const cycleId = `exit_${indiaDateKey(cycleNow)}_${Math.floor(cycleNow / 5_000)}`;
      const decisions = [];
      for (const position of positions) {
        const quote = quotes[position.contract.instrumentKey] ?? null;
        const exchangeOpen = marketSessionOpen(cycleNow, position.contract.segment, calendar.holidays);
        const decision = exchangeOpen
          ? evaluateLiveIndexPositionExit({ position, quote, now: cycleNow })
          : { action: "HOLD", reason: "The position's derivatives exchange is closed." };
        let execution = null;
        if (decision.action === "EXIT" && executeLiveOrders) {
          await assertLease();
          execution = await executeGuardedLiveIndexExit({
            db, broker, uid, workerId, fencingToken, token, authorization,
            cycleId, sessionDate: indiaDateKey(cycleNow),
            position: { ...position, exitReason: decision.reasonCode },
            quote, brokerPositions,
            dailyPnl: null, dailyPnlVerified: false,
            executeEnabled: true, env, now, assertLease,
            marketHolidays: calendar.holidays, marketCalendarVerified: true,
          });
        } else if (decision.action === "EXIT") {
          execution = { status: "DISABLED", orderSent: false, reason: "Worker order execution is disabled." };
        }
        decisions.push({
          positionId: position.positionId,
          instrumentKey: position.contract.instrumentKey,
          action: decision.action,
          reasonCode: decision.reasonCode ?? null,
          reason: decision.reason,
          markPrice: decision.markPrice ?? quote?.lastPrice ?? null,
          execution,
        });
      }
      return {
        status: decisions.some((item) => item.action === "EXIT") ? "EXIT_SIGNAL" : "HOLD",
        cycleId, decisions,
      };
    } catch (error) {
      return { status: "BLOCKED", decisions: [], reason: error.message || "Exit cycle failed closed." };
    }
  };
}
