import { selectNearestExpiryIndexOption } from "./liveIndexOptionContracts.js";
import { FIVE_INDEXES } from "./liveIndexMarketData.js";
import { evaluateStrategyGates } from "./strategyGateEngine.js";

const roundTick = (value) => Math.max(0.05, Math.round(value * 20) / 20);
const finite = (value) => typeof value === "number" && Number.isFinite(value);

function ema(values, period) {
  if (!values.length) return 0;
  const alpha = 2 / (period + 1);
  let current = values[0];
  for (let index = 1; index < values.length; index += 1) current = values[index] * alpha + current * (1 - alpha);
  return current;
}

function computeAtr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const sample = candles.slice(-(period + 1));
  let total = 0;
  let count = 0;
  for (let index = 1; index < sample.length; index += 1) {
    const current = sample[index], previous = sample[index - 1];
    const range = Math.max(current.high - current.low,
      Math.abs(current.high - previous.close), Math.abs(current.low - previous.close));
    if (finite(range) && range > 0) { total += range; count += 1; }
  }
  return count ? total / count : 0;
}

/** Port of the browser's 24-combination historical index strategy preparation. */
export function prepareHistoricalIndexStrategy({ underlyingKey, symbol, candles5m, candles1d, now = Date.now() }) {
  if (!Array.isArray(candles5m) || !Array.isArray(candles1d)
    || candles5m.length < 60 || candles1d.length < 20) {
    return {
      underlyingKey, symbol, preparedAt: now, bias: "neutral", confidence: 0,
      stretchPotential: 0, support: 0, resistance: 0, ceTrigger: 0, peTrigger: 0,
      atr: 0, emaFast: 0, emaSlow: 0, combinationsTested: 0, passingCombinations: 0,
      historicalWinRate: 0, targetR: 3, status: "WAITING_DATA",
      reason: "At least 60 completed five-minute and 20 completed daily candles are required.",
    };
  }
  const recent = candles5m.slice(-60);
  const closes = recent.map((bar) => bar.close);
  if (!closes.every((value) => finite(value) && value > 0)
    || recent.some((bar) => ![bar.open, bar.high, bar.low, bar.close].every(finite))) {
    return { underlyingKey, symbol, preparedAt: now, bias: "neutral", confidence: 0,
      stretchPotential: 0, support: 0, resistance: 0, ceTrigger: 0, peTrigger: 0,
      atr: 0, emaFast: 0, emaSlow: 0, combinationsTested: 0, passingCombinations: 0,
      historicalWinRate: 0, targetR: 3, status: "WAITING_DATA", reason: "Candle history is malformed." };
  }
  const referenceClose = closes.at(-1);
  const atr = Math.max(0.5, computeAtr(recent, 14) || referenceClose * 0.0025);
  const window = recent.slice(-20);
  const support = Math.min(...window.map((bar) => bar.low));
  const resistance = Math.max(...window.map((bar) => bar.high));
  const emaFast = ema(closes, 5);
  const emaMid = ema(closes, 13);
  const emaSlow = ema(closes, 20);
  const dailyCloses = candles1d.slice(-20).map((bar) => bar.close);
  const dailyFast = ema(dailyCloses, 5);
  const dailySlow = ema(dailyCloses, 13);
  const dailyBullish = dailyFast >= dailySlow;
  const emaPairs = [[5, 13, "EMA 5/13"], [8, 21, "EMA 8/21"], [5, 20, "EMA 5/20"]];
  const lookbacks = [8, 15], rrMultipliers = [3, 4.5];
  let tested = 0, passing = 0, bullScore = 0, bearScore = 0;
  let bestScore = -1, bestLabel = "EMA 5/13 · 1:3 Breakout", bestWinRate = 0, bestTargetR = 3;
  for (const [fastPeriod, slowPeriod, label] of emaPairs) {
    for (const lookback of lookbacks) for (const rr of rrMultipliers) for (const direction of ["bullish", "bearish"]) {
      tested += 1;
      let wins = 0, signals = 0;
      for (let index = Math.max(slowPeriod, lookback, 5); index < recent.length - 3; index += 1) {
        const sub = closes.slice(0, index + 1);
        const fast = ema(sub, fastPeriod), slow = ema(sub, slowPeriod);
        const bar = recent[index], prior = recent.slice(index - lookback, index);
        const high = Math.max(...prior.map((item) => item.high));
        const low = Math.min(...prior.map((item) => item.low));
        const triggered = direction === "bullish"
          ? fast > slow && bar.close >= high - atr * 0.25
          : fast < slow && bar.close <= low + atr * 0.25;
        if (!triggered) continue;
        signals += 1;
        const stopDistance = Math.max(atr * 0.65, bar.close * 0.0012);
        let hit = false;
        for (const future of recent.slice(index + 1, Math.min(recent.length, index + 10))) {
          if (direction === "bullish") {
            if (future.low <= bar.close - stopDistance) break;
            if (future.high >= bar.close + stopDistance * Math.min(2.2, rr * 0.55)) { hit = true; break; }
          } else {
            if (future.high >= bar.close + stopDistance) break;
            if (future.low <= bar.close - stopDistance * Math.min(2.2, rr * 0.55)) { hit = true; break; }
          }
        }
        if (hit) wins += 1;
      }
      const aligned = direction === "bullish"
        ? emaFast > emaSlow && referenceClose >= (support + resistance) / 2
        : emaFast < emaSlow && referenceClose <= (support + resistance) / 2;
      const dailyBonus = (direction === "bullish" && dailyBullish) || (direction === "bearish" && !dailyBullish) ? 0.14 : 0;
      const empiricalRate = signals > 0 ? wins / signals : aligned ? 0.56 : 0.34;
      const score = empiricalRate * 0.68 + (aligned ? 0.22 : 0.04) + dailyBonus;
      if (score >= 0.48) {
        passing += 1;
        if (direction === "bullish") bullScore += score; else bearScore += score;
      }
      if (score > bestScore) {
        bestScore = score;
        bestLabel = `${label} · ${lookback}-bar ${direction === "bullish" ? "CE" : "PE"} · 1:${rr}`;
        bestWinRate = Math.min(0.92, Math.max(0.32, empiricalRate));
        bestTargetR = rr;
      }
    }
  }
  let bias = "neutral";
  if (bullScore > bearScore * 1.15 && emaFast >= emaMid * 0.9992) bias = "bullish";
  else if (bearScore > bullScore * 1.15 && emaFast <= emaMid * 1.0008) bias = "bearish";
  else if (emaFast > emaSlow && dailyBullish) bias = "bullish";
  else if (emaFast < emaSlow && !dailyBullish) bias = "bearish";
  const range = Math.max(atr, resistance - support);
  const ceTrigger = roundTick(Math.min(resistance, referenceClose + atr * 0.45));
  const peTrigger = roundTick(Math.max(support, referenceClose - atr * 0.45));
  const passRatio = tested ? passing / tested : 0;
  const confidence = Math.min(0.94, Math.max(0.38, bestScore * 0.8 + passRatio * 0.28));
  const stretchPotential = Math.min(0.95, Math.max(0.35, (atr / Math.max(1, range)) * 1.8 + passRatio * 0.45));
  return {
    underlyingKey, symbol, preparedAt: now, candleCount5m: candles5m.length, candleCount1D: candles1d.length,
    referenceClose, bias, confidence, stretchPotential,
    support: roundTick(support), resistance: roundTick(resistance), ceTrigger, peTrigger,
    atr: Number(atr.toFixed(2)), emaFast: Number(emaFast.toFixed(2)), emaSlow: Number(emaSlow.toFixed(2)),
    combinationsTested: tested, passingCombinations: passing, bestCombinationLabel: bestLabel,
    historicalWinRate: Number(bestWinRate.toFixed(2)), targetR: bestTargetR,
    status: passing > 0 && bias !== "neutral" ? "READY" : "NO_QUALIFIED_SETUP",
    reason: passing > 0 && bias !== "neutral" ? "Historical multi-factor strategy is aligned." : "No qualified historical strategy alignment.",
  };
}

function candleMomentumBias(candles, price) {
  if (!Array.isArray(candles) || candles.length < 20 || !finite(price) || price <= 0) return "neutral";
  const closes = candles.slice(-20).map((bar) => bar.close);
  const fast = ema(closes.slice(-5), 5);
  const slow = ema(closes, 20);
  if (fast > slow * 1.0002 && price >= closes.at(-1)) return "bullish";
  if (fast < slow * 0.9998 && price <= closes.at(-1)) return "bearish";
  return "neutral";
}

/** Three-way agreement: tick learner, historical blueprint, and candle momentum. */
export function evaluateFiveIndexSignal({ snapshot, model, preparedStrategy, now = Date.now() }) {
  const quote = snapshot?.quote;
  if (snapshot?.status !== "READY" || !quote || !finite(quote.lastPrice) || quote.lastPrice <= 0
    || !finite(quote.lastTradeTime) || now - quote.lastTradeTime < 0
    || now - quote.lastTradeTime > 15_000) {
    return { action: "HOLD", optionType: null, bias: "neutral", confidence: 0, reason: "Fresh authenticated index data is unavailable." };
  }
  if (!preparedStrategy || preparedStrategy.status !== "READY") {
    return { action: "HOLD", optionType: null, bias: "neutral", confidence: 0, reason: preparedStrategy?.reason || "Historical strategy is not ready." };
  }
  if (!model || !Number.isSafeInteger(model.labeledSamples) || model.labeledSamples < 100
    || !finite(model.neuralUpProbability) || !finite(model.logisticUpProbability)
    || model.neuralUpProbability < 0 || model.neuralUpProbability > 1
    || model.logisticUpProbability < 0 || model.logisticUpProbability > 1
    || !finite(preparedStrategy.confidence)) {
    return { action: "HOLD", optionType: null, bias: "neutral", confidence: 0, reason: "Neural/logistic tick models have not completed their 100-label warmup." };
  }
  const modelBias = model.neuralUpProbability >= 0.55 && model.logisticUpProbability >= 0.55
    ? "bullish"
    : model.neuralUpProbability <= 0.45 && model.logisticUpProbability <= 0.45 ? "bearish" : "neutral";
  const momentumBias = candleMomentumBias(snapshot.candles5m, quote.lastPrice);
  if (modelBias === "neutral" || modelBias !== preparedStrategy.bias || modelBias !== momentumBias) {
    return { action: "HOLD", optionType: null, bias: modelBias, confidence: 0,
      reason: `Model/strategy/momentum disagreement: ${modelBias}/${preparedStrategy.bias}/${momentumBias}.` };
  }
  const triggerPassed = modelBias === "bullish"
    ? quote.lastPrice >= preparedStrategy.ceTrigger
    : quote.lastPrice <= preparedStrategy.peTrigger;
  if (!triggerPassed) {
    return { action: "HOLD", optionType: null, bias: modelBias, confidence: 0,
      reason: "Index quote has not crossed the prepared directional trigger." };
  }
  const modelStrength = Math.abs((model.neuralUpProbability + model.logisticUpProbability) / 2 - 0.5) * 2;
  const confidence = Math.min(0.95, modelStrength * 0.6 + preparedStrategy.confidence * 0.4);
  return {
    action: modelBias === "bullish" ? "BUY_CE" : "BUY_PE",
    optionType: modelBias === "bullish" ? "CE" : "PE",
    bias: modelBias, confidence, stretchPotential: preparedStrategy.stretchPotential,
    agreementLabel: "3/3", reason: "Tick models, historical strategy, and candle momentum agree.",
  };
}

export function buildLiveIndexOptionTradePlan({
  lotSize, entryPrice, availableCapital, remainingDailyBudget, maxRiskPerTrade = 5_000, maxLots = 1, maxOrderValue = 10_000, stretchPotential = 0,
}) {
  if (![lotSize, entryPrice, availableCapital, remainingDailyBudget, maxRiskPerTrade].every(finite)
    || !Number.isSafeInteger(maxLots) || maxLots < 1 || !finite(maxOrderValue) || maxOrderValue <= 0
    || !Number.isSafeInteger(lotSize) || lotSize < 1 || entryPrice <= 1
    || availableCapital <= 0 || remainingDailyBudget <= 0 || maxRiskPerTrade <= 0) return null;
  const riskRatio = stretchPotential >= 0.65 ? 0.12 : 0.10;
  let riskPerUnit = roundTick(Math.max(2, entryPrice * riskRatio));
  const minRiskPerUnit = roundTick(Math.max(1.5, entryPrice * 0.08));
  const allowedRisk = Math.min(maxRiskPerTrade, remainingDailyBudget);
  if (riskPerUnit * lotSize > allowedRisk) riskPerUnit = Math.max(minRiskPerUnit, roundTick(allowedRisk / lotSize));
  const lots = Math.min(
    Math.floor(allowedRisk / (riskPerUnit * lotSize)),
    Math.floor(availableCapital / (entryPrice * lotSize)),
    maxLots,
    Math.floor(maxOrderValue / (entryPrice * lotSize)),
  );
  if (lots < 1) return null;
  const quantity = lots * lotSize;
  const stop = roundTick(Math.max(0.5, entryPrice - riskPerUnit));
  const actualRisk = roundTick(entryPrice - stop);
  if (actualRisk <= 0) return null;
  return {
    entry: roundTick(entryPrice), stop,
    target: roundTick(entryPrice + actualRisk * 3),
    riskPerUnit: actualRisk, targetR: 3, lots, quantity,
    totalRisk: Number((actualRisk * quantity).toFixed(2)),
  };
}

/**
 * Final pre-execution option qualification. This adds the server ICT/SMC,
 * daily-trend, OI/volume, quote-freshness and model-agreement gates after an
 * index direction has selected a CE/PE contract.
 */
export function qualifyFiveIndexOptionCandidate({
  snapshot, model, decision, optionQuote, tradePlan, risk, now = Date.now(),
}) {
  if (!decision || !["BUY_CE", "BUY_PE"].includes(decision.action)
    || !tradePlan || !risk || !finite(tradePlan.totalRisk)
    || !finite(risk.availableCapital) || !finite(risk.dailyLossUsed)) {
    return {
      qualified: false,
      reasons: ["A directional index decision, bounded trade plan, and verified risk inputs are required."],
      gates: [],
    };
  }
  const result = evaluateStrategyGates({
    group: "equity",
    side: decision.action === "BUY_CE" ? "LONG" : "SHORT",
    quote: optionQuote,
    underlyingQuote: snapshot?.quote,
    underlyingPrice: snapshot?.quote?.lastPrice,
    candles: snapshot?.candles5m,
    dailyCandles: snapshot?.candles1d,
    model,
    risk: {
      availableCapital: risk.availableCapital,
      proposedRisk: tradePlan.totalRisk,
      dailyLossUsed: risk.dailyLossUsed,
    },
  }, now);
  return {
    qualified: result.qualified,
    reasons: result.reasons,
    gates: result.gates,
    evaluatedAt: result.evaluatedAt,
  };
}

/**
 * Build all five index candidates from server-owned data, then select the
 * highest-confidence qualified setup within the configured open-position cap.
 * No broker side effects occur in this function.
 */
export function evaluateFiveIndexStrategyCycle({
  snapshots, models, instrumentMaster, optionQuotes, risk,
  now = Date.now(), maxOpenPositions = 1, maxLots = 1, maxOrderValue = 10_000,
  maxDailyLoss = 2_000,
}) {
  if (risk?.pnlVerified !== true || !finite(risk?.dailyPnl)
    || !finite(risk?.availableCapital) || risk.availableCapital <= 0
    || !Number.isSafeInteger(maxOpenPositions) || maxOpenPositions < 1) {
    return { status: "BLOCKED", selected: [], candidates: [], reasons: ["Verified broker session P&L and available margin are required."] };
  }
  const dailyLossUsed = Math.max(0, -risk.dailyPnl);
  const remainingDailyBudget = maxDailyLoss - dailyLossUsed;
  if (!finite(remainingDailyBudget) || remainingDailyBudget <= 0) {
    return { status: "BLOCKED", selected: [], candidates: [], reasons: ["Daily loss budget is exhausted or invalid."] };
  }
  const candidates = [];
  const rejected = [];
  for (const index of FIVE_INDEXES) {
    const snapshot = snapshots?.[index.symbol];
    const model = models?.[index.instrumentKey] ?? models?.[index.symbol];
    const preparedStrategy = snapshot
      ? prepareHistoricalIndexStrategy({
        underlyingKey: index.instrumentKey, symbol: index.symbol,
        candles5m: snapshot.candles5m, candles1d: snapshot.candles1d, now,
      })
      : null;
    const decision = evaluateFiveIndexSignal({ snapshot, model, preparedStrategy, now });
    if (decision.action === "HOLD") {
      rejected.push({ symbol: index.symbol, reason: decision.reason });
      continue;
    }
    const contract = selectNearestExpiryIndexOption(instrumentMaster, {
      underlyingKey: index.instrumentKey, optionType: decision.optionType,
      spot: snapshot.quote.lastPrice, now,
    });
    if (!contract) {
      rejected.push({ symbol: index.symbol, reason: "No valid nearest-expiry index option contract was found." });
      continue;
    }
    const optionQuote = optionQuotes?.[contract.instrumentKey];
    const tradePlan = buildLiveIndexOptionTradePlan({
      lotSize: contract.lotSize,
      entryPrice: optionQuote?.lastPrice,
      availableCapital: risk.availableCapital,
      remainingDailyBudget,
      maxRiskPerTrade: Math.min(5_000, risk.availableCapital * 0.01),
      maxLots,
      maxOrderValue,
      stretchPotential: decision.stretchPotential,
    });
    if (!tradePlan) {
      rejected.push({ symbol: index.symbol, reason: "No option trade plan fits the current capital, risk, lot and order-value limits." });
      continue;
    }
    const qualification = qualifyFiveIndexOptionCandidate({
      snapshot, model, decision, optionQuote, tradePlan,
      risk: { availableCapital: risk.availableCapital, dailyLossUsed },
      now,
    });
    if (!qualification.qualified) {
      rejected.push({ symbol: index.symbol, reason: qualification.reasons.join(" ") || "Final option qualification failed." });
      continue;
    }
    candidates.push({
      symbol: index.symbol, underlyingKey: index.instrumentKey,
      decision, contract, optionQuote, tradePlan, qualification,
    });
  }
  candidates.sort((left, right) => right.decision.confidence - left.decision.confidence);
  const selected = candidates.slice(0, maxOpenPositions);
  return {
    status: selected.length ? "QUALIFIED_CANDIDATES" : "HOLD",
    selected,
    candidates,
    rejected,
    evaluatedAt: now,
  };
}


/** Evaluate a bot-owned long option against its persisted, fill-adjusted stop and target. */
export function evaluateLiveIndexPositionExit({ position, quote, now = Date.now() }) {
  if (!position || position.status !== "OPEN" || !Number.isSafeInteger(position.quantity) || position.quantity <= 0) {
    return { action: "HOLD", reason: "Position is not an open bot-owned long position." };
  }
  if (!position.contract?.instrumentKey || !position.strategyPlan
    || !finite(position.stopPrice) || !finite(position.targetPrice)
    || !finite(position.averageEntryPrice) || position.stopPrice <= 0
    || position.targetPrice <= position.averageEntryPrice
    || position.stopPrice >= position.averageEntryPrice) {
    return { action: "HOLD", reason: "Durable contract or fill-adjusted stop/target metadata is unavailable." };
  }
  if (!quote || quote.instrumentKey !== position.contract.instrumentKey
    || !finite(quote.lastPrice) || quote.lastPrice <= 0
    || !finite(quote.lastTradeTime) || now - quote.lastTradeTime < 0
    || now - quote.lastTradeTime > 15_000) {
    return { action: "HOLD", reason: "A fresh authenticated Upstox option quote is unavailable." };
  }
  const unrealizedPnl = (quote.lastPrice - position.averageEntryPrice) * position.quantity;
  if (quote.lastPrice <= position.stopPrice) {
    return {
      action: "EXIT", reasonCode: "STOP_LOSS", reason: "Option premium reached the persisted stop-loss.",
      quantity: position.quantity, markPrice: quote.lastPrice, unrealizedPnl,
    };
  }
  if (quote.lastPrice >= position.targetPrice) {
    return {
      action: "EXIT", reasonCode: "TARGET", reason: "Option premium reached the persisted target.",
      quantity: position.quantity, markPrice: quote.lastPrice, unrealizedPnl,
    };
  }
  return { action: "HOLD", reason: "Position remains between its persisted stop and target.", markPrice: quote.lastPrice, unrealizedPnl };
}

export { candleMomentumBias };
