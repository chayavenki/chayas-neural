import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLiveIndexOptionTradePlan,
  evaluateFiveIndexSignal,
  prepareHistoricalIndexStrategy,
  qualifyFiveIndexOptionCandidate,
  evaluateFiveIndexStrategyCycle,
  evaluateLiveIndexPositionExit,
} from "./liveIndexStrategyEngine.js";

function candles(count, start, step, intervalMs) {
  return Array.from({ length: count }, (_, index) => {
    const close = start + index * step;
    return {
      time: 1_800_000_000_000 - (count - index) * intervalMs,
      open: close - step * 0.2,
      high: close + Math.abs(step) * 0.8 + 1,
      low: close - Math.abs(step) * 0.8 - 1,
      close,
      volume: 1000 + index,
    };
  });
}

test("historical index strategy evaluates all 24 combinations and waits on insufficient history", () => {
  const waiting = prepareHistoricalIndexStrategy({
    underlyingKey: "NSE_INDEX|Nifty 50", symbol: "NIFTY",
    candles5m: [], candles1d: [], now: 1_800_000_000_000,
  });
  assert.equal(waiting.status, "WAITING_DATA");
  const prepared = prepareHistoricalIndexStrategy({
    underlyingKey: "NSE_INDEX|Nifty 50", symbol: "NIFTY",
    candles5m: candles(80, 25000, 2, 5 * 60_000),
    candles1d: candles(25, 24000, 10, 24 * 60 * 60_000),
    now: 1_800_000_000_000,
  });
  assert.equal(prepared.combinationsTested, 24);
  assert.ok(["READY", "NO_QUALIFIED_SETUP"].includes(prepared.status));
  assert.ok(prepared.confidence >= 0 && prepared.confidence <= 1);
});

test("five-index signal requires three-way model, strategy and candle agreement", () => {
  const now = 1_800_000_000_000;
  const bars = candles(30, 1000, 2, 5 * 60_000);
  const snapshot = {
    status: "READY",
    quote: { lastPrice: 1065, lastTradeTime: now - 1000 },
    candles5m: bars,
  };
  const preparedStrategy = {
    status: "READY", bias: "bullish", confidence: 0.8,
    stretchPotential: 0.7, ceTrigger: 1050, peTrigger: 950,
  };
  const model = { labeledSamples: 120, neuralUpProbability: 0.8, logisticUpProbability: 0.78 };
  const signal = evaluateFiveIndexSignal({ snapshot, model, preparedStrategy, now });
  assert.equal(signal.action, "BUY_CE");
  assert.equal(signal.optionType, "CE");
  assert.equal(signal.agreementLabel, "3/3");

  const disagreement = evaluateFiveIndexSignal({
    snapshot, model: { ...model, logisticUpProbability: 0.3 }, preparedStrategy, now,
  });
  assert.equal(disagreement.action, "HOLD");
});

test("five-index signal holds on stale quotes or untrained tick models", () => {
  const now = 1_800_000_000_000;
  const snapshot = {
    status: "READY", quote: { lastPrice: 100, lastTradeTime: now - 30_000 },
    candles5m: candles(30, 90, 1, 5 * 60_000),
  };
  const preparedStrategy = { status: "READY", bias: "bullish", confidence: 0.8, ceTrigger: 95 };
  assert.equal(evaluateFiveIndexSignal({
    snapshot, preparedStrategy, model: { labeledSamples: 200, neuralUpProbability: 0.8, logisticUpProbability: 0.8 }, now,
  }).action, "HOLD");
  assert.equal(evaluateFiveIndexSignal({
    snapshot: { ...snapshot, quote: { ...snapshot.quote, lastTradeTime: now - 1000 } },
    preparedStrategy, model: { labeledSamples: 20, neuralUpProbability: 0.8, logisticUpProbability: 0.8 }, now,
  }).action, "HOLD");
});

test("live index option plan enforces lot, capital, risk and order-value caps", () => {
  const plan = buildLiveIndexOptionTradePlan({
    lotSize: 25, entryPrice: 100, availableCapital: 100_000,
    remainingDailyBudget: 2_000, maxRiskPerTrade: 5_000,
    maxLots: 1, maxOrderValue: 10_000, stretchPotential: 0.5,
  });
  assert.equal(plan.lots, 1);
  assert.equal(plan.quantity, 25);
  assert.ok(plan.totalRisk <= 2_000);
  assert.equal(buildLiveIndexOptionTradePlan({
    lotSize: 25, entryPrice: 1000, availableCapital: 100_000,
    remainingDailyBudget: 2_000, maxLots: 1, maxOrderValue: 10_000,
  }), null);
});


test("five-index signal fails closed on missing timestamps and out-of-range model probabilities", () => {
  const now = 1_800_000_000_000;
  const snapshot = {
    status: "READY", quote: { lastPrice: 100 }, candles5m: candles(30, 90, 1, 5 * 60_000),
  };
  const preparedStrategy = { status: "READY", bias: "bullish", confidence: 0.8, ceTrigger: 95 };
  const model = { labeledSamples: 120, neuralUpProbability: 0.8, logisticUpProbability: 0.8 };
  assert.equal(evaluateFiveIndexSignal({ snapshot, model, preparedStrategy, now }).action, "HOLD");
  assert.equal(evaluateFiveIndexSignal({
    snapshot: { ...snapshot, quote: { lastPrice: 100, lastTradeTime: now - 1000 } },
    model: { ...model, neuralUpProbability: 1.5 }, preparedStrategy, now,
  }).action, "HOLD");
});


test("final option qualification fails closed without fresh provider OI and volume", () => {
  const now = 1_800_000_000_000;
  const snapshot = {
    quote: { lastPrice: 1065, lastTradeTime: now - 1000, receivedAt: now },
    candles5m: candles(60, 1000, 2, 5 * 60_000),
    candles1d: candles(25, 24000, 10, 24 * 60 * 60_000),
  };
  const result = qualifyFiveIndexOptionCandidate({
    snapshot,
    model: { labeledSamples: 120, neuralUpProbability: 0.8, logisticUpProbability: 0.8 },
    decision: { action: "BUY_CE" },
    optionQuote: { lastPrice: 100, lastTradeTime: now - 1000, receivedAt: now },
    tradePlan: { totalRisk: 500 },
    risk: { availableCapital: 50_000, dailyLossUsed: 0 },
    now,
  });
  assert.equal(result.qualified, false);
  const oiGate = result.gates.find((gate) => gate.name === "OI_VOLUME");
  assert.equal(oiGate.pass, false);
});

test("final option qualification rejects missing trade plan or risk data", () => {
  const result = qualifyFiveIndexOptionCandidate({
    decision: { action: "BUY_PE" }, optionQuote: {}, snapshot: {},
    tradePlan: null, risk: null,
  });
  assert.equal(result.qualified, false);
  assert.match(result.reasons[0], /bounded trade plan/);
});


test("five-index strategy cycle blocks when broker P&L is not verified", () => {
  const result = evaluateFiveIndexStrategyCycle({
    snapshots: {}, models: {}, instrumentMaster: [], optionQuotes: {},
    risk: { pnlVerified: false, dailyPnl: 0, availableCapital: 50_000 },
  });
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.selected.length, 0);
});

test("five-index strategy cycle never emits a candidate without an option quote and bounded plan", () => {
  const now = 1_800_000_000_000;
  const snapshots = Object.fromEntries(["NIFTY", "SENSEX", "BANKNIFTY", "MIDCPNIFTY", "FINNIFTY"].map((symbol) => [
    symbol, { status: "WAITING_DATA", quote: null, candles5m: [], candles1d: [] },
  ]));
  const result = evaluateFiveIndexStrategyCycle({
    snapshots, models: {}, instrumentMaster: [], optionQuotes: {},
    risk: { pnlVerified: true, dailyPnl: 0, availableCapital: 50_000 },
    now,
  });
  assert.equal(result.status, "HOLD");
  assert.equal(result.selected.length, 0);
  assert.equal(result.rejected.length, 5);
});


test("position exit evaluator triggers persisted stop and target only on fresh matching option quotes", () => {
  const now = 1_800_000_000_000;
  const position = {
    status: "OPEN", quantity: 25, averageEntryPrice: 100,
    stopPrice: 90, targetPrice: 130,
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
    contract: { instrumentKey: "NSE_FO|OPT1" },
  };
  const baseQuote = { instrumentKey: "NSE_FO|OPT1", lastTradeTime: now - 1000 };
  const stop = evaluateLiveIndexPositionExit({
    position, quote: { ...baseQuote, lastPrice: 89 }, now,
  });
  assert.equal(stop.action, "EXIT");
  assert.equal(stop.reasonCode, "STOP_LOSS");
  assert.equal(stop.quantity, 25);
  const target = evaluateLiveIndexPositionExit({
    position, quote: { ...baseQuote, lastPrice: 131 }, now,
  });
  assert.equal(target.action, "EXIT");
  assert.equal(target.reasonCode, "TARGET");
  const inside = evaluateLiveIndexPositionExit({
    position, quote: { ...baseQuote, lastPrice: 110 }, now,
  });
  assert.equal(inside.action, "HOLD");
});

test("position exit evaluator fails closed on stale, mismatched or missing position metadata", () => {
  const now = 1_800_000_000_000;
  const position = {
    status: "OPEN", quantity: 25, averageEntryPrice: 100,
    stopPrice: 90, targetPrice: 130,
    strategyPlan: { riskPerUnit: 10, targetR: 3 },
    contract: { instrumentKey: "NSE_FO|OPT1" },
  };
  assert.equal(evaluateLiveIndexPositionExit({
    position, quote: { instrumentKey: "NSE_FO|OPT1", lastPrice: 80, lastTradeTime: now - 30_000 }, now,
  }).action, "HOLD");
  assert.equal(evaluateLiveIndexPositionExit({
    position, quote: { instrumentKey: "NSE_FO|OPT2", lastPrice: 80, lastTradeTime: now - 1000 }, now,
  }).action, "HOLD");
  assert.equal(evaluateLiveIndexPositionExit({
    position: { ...position, status: "EXIT_PENDING" },
    quote: { instrumentKey: "NSE_FO|OPT1", lastPrice: 80, lastTradeTime: now - 1000 }, now,
  }).action, "HOLD");
});
