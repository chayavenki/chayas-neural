const finite = (value) => typeof value === "number" && Number.isFinite(value);

function validCandles(input, minimum, maxAgeMs, now) {
  if (!Array.isArray(input)) return [];
  const rows = input.filter((c) => c && finite(c.time) && finite(c.open) && finite(c.high)
    && finite(c.low) && finite(c.close) && finite(c.volume) && c.low > 0
    && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close)
    && c.high > c.low && c.time <= now)
    .sort((a, b) => a.time - b.time);
  const latest = rows.at(-1);
  return rows.length >= minimum && latest && now - latest.time <= maxAgeMs ? rows : [];
}

function evaluateIct(candles, price) {
  if (candles.length < 30 || !finite(price) || price <= 0) return { pass: false, reason: "Insufficient fresh intraday OHLCV history." };
  const bars = candles.slice(-80);
  const last = bars.at(-1);
  const prev = bars.at(-2);
  const prior = bars.slice(0, -1);
  const lookback = prior.slice(-24);
  const ranges = bars.map((c) => c.high - c.low);
  const atr = ranges.slice(-14).reduce((a, b) => a + b, 0) / 14;
  if (!finite(atr) || atr <= 0) return { pass: false, reason: "Invalid intraday range/ATR." };
  const swingHigh = Math.max(...lookback.map((c) => c.high));
  const swingLow = Math.min(...lookback.map((c) => c.low));
  const tolerance = Math.max(atr * 0.12, price * 0.00015);
  const recent = lookback.slice(-8);
  const recentLow = Math.min(...recent.map((c) => c.low));
  const recentHigh = Math.max(...recent.map((c) => c.high));
  const bullishSweep = last.low < recentLow - tolerance && last.close > recentLow;
  const bearishSweep = last.high > recentHigh + tolerance && last.close < recentHigh;
  const avgRange = ranges.slice(-20, -1).reduce((a, b) => a + b, 0) / 19;
  const body = Math.abs(last.close - last.open);
  const bodyRatio = body / Math.max(0.000001, last.high - last.low);
  const bullishDisplacement = last.close > last.open && body >= avgRange * 1.25 && bodyRatio >= 0.62;
  const bearishDisplacement = last.close < last.open && body >= avgRange * 1.25 && bodyRatio >= 0.62;
  const bullishMss = bullishSweep && bullishDisplacement && last.close > prev.high;
  const bearishMss = bearishSweep && bearishDisplacement && last.close < prev.low;
  const bullishBos = last.close > swingHigh && bullishDisplacement;
  const bearishBos = last.close < swingLow && bearishDisplacement;
  const bullish = (bullishMss || bullishBos) && !(bearishMss || bearishBos);
  const bearish = (bearishMss || bearishBos) && !(bullishMss || bullishBos);
  const older = bars.slice(-3, -1);
  const fvg = bullish ? last.low > older[0].high : bearish ? last.high < older[0].low : false;
  const directional = bullish || bearish;
  const pass = directional && (bullishSweep || bearishSweep) && (bullishMss || bearishMss || bullishBos || bearishBos)
    && fvg && (bullish ? price <= (swingHigh + swingLow) / 2 + atr * 1.5 : price >= (swingHigh + swingLow) / 2 - atr * 1.5);
  return { pass, bias: bullish ? "LONG" : bearish ? "SHORT" : "HOLD", reason: pass ? "ICT liquidity sweep, displacement, structure shift and imbalance aligned." : "ICT structure did not confirm sweep, displacement, structure shift and fair-value gap alignment." };
}

function evaluateDailyTrend(candles, side) {
  if (candles.length < 20) return { pass: false, reason: "At least 20 fresh completed daily candles are required." };
  const completed = candles.slice(-20);
  const closes = completed.map((c) => c.close);
  if (!closes.every((v) => finite(v) && v > 0)) return { pass: false, reason: "Daily candle history is malformed." };
  const fast = closes.slice(-5).reduce((a, b) => a + b, 0) / 5;
  const slow = closes.reduce((a, b) => a + b, 0) / closes.length;
  const latest = closes.at(-1);
  const pass = side === "LONG" ? fast > slow && latest > slow : fast < slow && latest < slow;
  return { pass, reason: pass ? "Completed daily trend agrees with setup direction." : "Completed daily trend conflicts with setup direction." };
}

function classifyMarketRegime(candles) {
  if (!Array.isArray(candles) || candles.length < 20) {
    return { regime: "UNCLASSIFIED", volatility: "UNCLASSIFIED" };
  }
  const recent = candles.slice(-20);
  const first = recent[0].close;
  const last = recent.at(-1).close;
  const path = recent.slice(1).reduce((sum, candle, index) =>
    sum + Math.abs(candle.close - recent[index].close), 0);
  const efficiency = path > 0 ? Math.abs(last - first) / path : 0;
  const ranges = recent.slice(1).map((candle, index) => Math.max(
    candle.high - candle.low,
    Math.abs(candle.high - recent[index].close),
    Math.abs(candle.low - recent[index].close),
  ));
  const atr = ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
  const atrPercent = last > 0 ? atr / last * 100 : Number.NaN;
  return {
    regime: efficiency < 0.25 ? "RANGING" : last > first ? "TRENDING_UP" : "TRENDING_DOWN",
    volatility: !finite(atrPercent) ? "UNCLASSIFIED" : atrPercent < 0.25 ? "LOW" : atrPercent > 0.9 ? "HIGH" : "NORMAL",
  };
}

function expiryTime(expiry, group) {
  if (typeof expiry !== "string" || !expiry) return Number.NaN;
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(expiry);
  if (!dateOnly) return Date.parse(expiry);
  const month = Number(expiry.slice(5, 7));
  const close = group === "commodity"
    ? (month >= 11 || month <= 3 ? "23:55:59" : "23:30:59")
    : "15:30:59";
  return Date.parse(`${expiry}T${close}+05:30`);
}

/** Server-side OI/volume ranking, preserving nearest-expiry and one-per-product rules. */
export function rankOptionCandidates(instruments, quotes, group, limit = 10, now = Date.now()) {
  if (!Array.isArray(instruments) || !quotes || !["stocks", "commodity"].includes(group)) return [];
  const products = ["CRUDEOIL", "NATURALGAS", "SILVERM", "GOLDM", "COPPER"];
  const eligible = instruments.flatMap((instrument) => {
    if (!instrument || instrument.group !== group || !["CE", "PE"].includes(instrument.optionType)
      || !finite(expiryTime(instrument.expiry, group)) || expiryTime(instrument.expiry, group) <= now) return [];
    const quote = quotes[instrument.instrumentKey];
    if (!quote || !finite(quote.receivedAt) || now - quote.receivedAt < 0 || now - quote.receivedAt > 60_000) return [];
    const oi = quote.openInterest;
    const previousOi = quote.previousOpenInterest;
    const volume = quote.volume;
    if (!finite(oi) || !finite(previousOi) || !finite(volume) || oi <= 0 || previousOi <= 0 || volume <= 0) return [];
    const oiChangePct = (oi - previousOi) / previousOi;
    const score = Math.abs(oiChangePct) * 100 + (Math.log1p(oi) + Math.log1p(volume)) * 0.05;
    const productKey = group === "stocks"
      ? (instrument.underlyingSymbol ?? "").trim().toUpperCase()
      : products.find((name) => `${instrument.symbol} ${instrument.name}`.toUpperCase().includes(name)) ?? "";
    return productKey ? [{ instrument, productKey, score }] : [];
  });
  const nearestExpiry = new Map();
  for (const item of eligible) {
    const expiry = expiryTime(item.instrument.expiry, group);
    if (!nearestExpiry.has(item.productKey) || expiry < nearestExpiry.get(item.productKey)) {
      nearestExpiry.set(item.productKey, expiry);
    }
  }
  const best = new Map();
  for (const item of eligible) {
    if (expiryTime(item.instrument.expiry, group) !== nearestExpiry.get(item.productKey)) continue;
    const current = best.get(item.productKey);
    if (!current || item.score > current.score) best.set(item.productKey, item);
  }
  return [...best.values()].sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((item) => ({ instrumentKey: item.instrument.instrumentKey, score: Math.round(item.score * 100) / 100 }));
}

/**
 * Server-side fail-closed qualification. Market evidence is checked for shape,
 * freshness and internal consistency before any paper entry is approved.
 * The caller must obtain quote/candle/model evidence from authenticated app feeds.
 */
export function evaluateStrategyGates(input, now = Date.now()) {
  const side = input?.side;
  const group = input?.group;
  const reasons = [];
  const gate = (name, pass, reason) => {
    if (!pass) reasons.push(reason);
    return { name, pass: Boolean(pass), reason };
  };
  if (!["equity", "stocks", "commodity"].includes(group) || !["LONG", "SHORT"].includes(side)) {
    return { qualified: false, group: null, side: null, gates: [gate("REQUEST", false, "Unsupported market group or direction.")], reasons: ["Unsupported market group or direction."] };
  }
  const quote = input.quote ?? {};
  const isFreshQuote = (value, maxAgeMs) => {
    if (!value || !finite(value.receivedAt) || now - value.receivedAt < 0 || now - value.receivedAt > 60_000
      || !finite(value.lastPrice) || value.lastPrice <= 0 || !finite(value.lastTradeTime)) return false;
    const tradeAge = now - value.lastTradeTime;
    return tradeAge >= 0 && tradeAge <= maxAgeMs;
  };
  const quoteFresh = isFreshQuote(quote, 60_000);
  const quoteGate = gate("QUOTE_FRESHNESS", quoteFresh, "Option quote or last-trade timestamp is missing, stale, malformed or future-dated.");
  const underlyingQuote = input.underlyingQuote ?? quote;
  const underlyingFresh = isFreshQuote(underlyingQuote, 120_000);
  const oiGate = gate("OI_VOLUME", finite(quote.openInterest) && finite(quote.previousOpenInterest)
    && finite(quote.volume) && quote.openInterest > 0 && quote.previousOpenInterest > 0
    && quote.openInterest !== quote.previousOpenInterest && quote.volume > 0,
  "Open interest must be increasing and provider volume must be positive.");
  const completedIntradayCandles = Array.isArray(input.candles)
    ? input.candles.filter((candle) => finite(candle?.time) && candle.time + 5 * 60_000 <= now)
    : [];
  const intraday = validCandles(completedIntradayCandles, 30, 10 * 60_000, now);
  const underlyingPrice = input.underlyingPrice;
  const ict = evaluateIct(intraday, underlyingPrice);
  const ictGate = gate("ICT_STRUCTURE", underlyingFresh && ict.pass && ict.bias === side, underlyingFresh ? ict.reason : "Underlying quote or last-trade timestamp is stale or unavailable.");
  const istDayKey = (time) => new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(time));
  const todayIst = istDayKey(now);
  const completedDailyCandles = Array.isArray(input.dailyCandles)
    ? input.dailyCandles.filter((candle) => finite(candle?.time) && istDayKey(candle.time) < todayIst)
    : [];
  const daily = validCandles(completedDailyCandles, 20, 5 * 24 * 60 * 60_000, now);
  const dailyResult = evaluateDailyTrend(daily, side);
  const dailyGate = gate("DAILY_TREND", dailyResult.pass, dailyResult.reason);
  const model = input.model ?? {};
  const neural = model.neuralUpProbability;
  const logistic = model.logisticUpProbability;
  const modelPass = Number.isSafeInteger(model.labeledSamples) && model.labeledSamples >= 100
    && finite(neural) && finite(logistic) && neural >= 0 && neural <= 1 && logistic >= 0 && logistic <= 1
    && Math.abs(neural - logistic) <= 0.15
    && (side === "LONG" ? neural >= 0.55 && logistic >= 0.55 : neural <= 0.45 && logistic <= 0.45);
  const modelGate = gate("NEURAL_LOGISTIC", modelPass, "Neural and Logistic models must each have 100+ matured labels and agree directionally within 15 percentage points.");
  const regime = classifyMarketRegime(intraday);
  const trendAligned = (regime.regime === "TRENDING_UP" && side === "LONG")
    || (regime.regime === "TRENDING_DOWN" && side === "SHORT");
  const rangeQualified = regime.regime === "RANGING" && ict.pass && modelPass;
  const highVolatilityQualified = regime.volatility !== "HIGH"
    || (side === "LONG" ? neural >= 0.60 && logistic >= 0.60 : neural <= 0.40 && logistic <= 0.40);
  const regimePass = regime.regime !== "UNCLASSIFIED"
    && regime.volatility !== "UNCLASSIFIED"
    && (trendAligned || rangeQualified)
    && highVolatilityQualified;
  const regimeReason = regime.regime === "UNCLASSIFIED"
    ? "At least 20 valid completed candles are required to classify market regime."
    : !trendAligned && !rangeQualified
      ? `Strategy is not suitable for the ${regime.regime.toLowerCase().replace("_", " ")} regime.`
      : !highVolatilityQualified
        ? "High volatility requires stronger Neural and Logistic agreement (60/40 thresholds)."
        : `Regime aligned: ${regime.regime}; volatility: ${regime.volatility}.`;
  const regimeGate = gate("REGIME_SUITABILITY", regimePass, regimeReason);
  const risk = input.risk ?? {};
  const availableCapital = risk.availableCapital;
  const proposedRisk = risk.proposedRisk;
  const dailyLossUsed = risk.dailyLossUsed;
  const riskPass = finite(availableCapital) && availableCapital > 0 && finite(proposedRisk) && proposedRisk > 0
    && proposedRisk <= Math.min(5_000, availableCapital * 0.01)
    && finite(dailyLossUsed) && dailyLossUsed >= 0 && dailyLossUsed + proposedRisk <= 15_000;
  const riskGate = gate("PAPER_RISK", riskPass, "Paper capital or daily-loss limit would be exceeded, or risk inputs are unavailable.");
  const gates = [quoteGate, oiGate, ictGate, dailyGate, modelGate, regimeGate, riskGate];
  return { qualified: gates.every((item) => item.pass), group, side, gates, reasons, evaluatedAt: now };
}
