const finite = (value) => typeof value === "number" && Number.isFinite(value);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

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
  const quoteAge = now - quote.receivedAt;
  const quoteFresh = finite(quote.receivedAt) && quoteAge >= 0 && quoteAge <= 60_000
    && finite(quote.lastPrice) && quote.lastPrice > 0;
  const quoteGate = gate("QUOTE_FRESHNESS", quoteFresh, "Quote missing, malformed, future-dated or older than 60 seconds.");
  const oiGate = gate("OI_VOLUME", finite(quote.openInterest) && finite(quote.previousOpenInterest)
    && finite(quote.volume) && quote.openInterest > 0 && quote.previousOpenInterest > 0
    && quote.openInterest > quote.previousOpenInterest && quote.volume > 0,
  "Open interest must be increasing and provider volume must be positive.");
  const intraday = validCandles(input.candles, 30, 10 * 60_000, now);
  const underlyingPrice = finite(input.underlyingPrice) && input.underlyingPrice > 0 ? input.underlyingPrice : quote.lastPrice;
  const ict = evaluateIct(intraday, underlyingPrice);
  const ictGate = gate("ICT_STRUCTURE", quoteFresh && ict.pass && ict.bias === side, ict.reason);
  const daily = validCandles(input.dailyCandles, 20, 3 * 24 * 60 * 60_000, now);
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
  const risk = input.risk ?? {};
  const availableCapital = risk.availableCapital;
  const proposedRisk = risk.proposedRisk;
  const dailyLossUsed = risk.dailyLossUsed;
  const riskPass = finite(availableCapital) && availableCapital > 0 && finite(proposedRisk) && proposedRisk > 0
    && proposedRisk <= Math.min(5_000, availableCapital * 0.01)
    && finite(dailyLossUsed) && dailyLossUsed >= 0 && dailyLossUsed + proposedRisk <= 15_000;
  const riskGate = gate("PAPER_RISK", riskPass, "Paper capital or daily-loss limit would be exceeded, or risk inputs are unavailable.");
  const gates = [quoteGate, oiGate, ictGate, dailyGate, modelGate, riskGate];
  return { qualified: gates.every((item) => item.pass), group, side, gates, reasons, evaluatedAt: now };
}
