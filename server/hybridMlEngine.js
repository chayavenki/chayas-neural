/**
 * Shared, read-only forecast baseline. This is deliberately not presented as a
 * trained ML model: it provides a transparent linear-drift + EWMA-volatility
 * benchmark until category/horizon-specific models pass walk-forward validation.
 */
export const MARKET_CATEGORIES = Object.freeze(["INDEX", "STOCK", "COMMODITY"]);
export const FORECAST_HORIZONS_MINUTES = Object.freeze([5, 15, 30]);
export const BASELINE_CANDLE_INTERVAL = "5m";
const MIN_CANDLES = 60;
const EWMA_DECAY = 0.94;

const finite = (value) => typeof value === "number" && Number.isFinite(value);

export function validateForecastRequest(input) {
  if (!input || !MARKET_CATEGORIES.includes(input.marketCategory)) {
    return { ok: false, error: "marketCategory must be INDEX, STOCK, or COMMODITY." };
  }
  if (input.candleInterval !== BASELINE_CANDLE_INTERVAL) {
    return { ok: false, error: "The shared baseline currently requires 5-minute candles." };
  }
  if (!Array.isArray(input.candles) || input.candles.length < MIN_CANDLES) {
    return { ok: false, error: `At least ${MIN_CANDLES} provider candles are required; no forecast was generated.` };
  }
  if (input.candles.length > 500) {
    return { ok: false, error: "A maximum of 500 candles is accepted." };
  }
  let previousTime = -Infinity;
  for (const candle of input.candles) {
    if (!candle || !finite(candle.time) || !finite(candle.open) || !finite(candle.high)
      || !finite(candle.low) || !finite(candle.close) || !finite(candle.volume)
      || candle.time <= previousTime || candle.close <= 0 || candle.open <= 0
      || candle.high < Math.max(candle.open, candle.close)
      || candle.low > Math.min(candle.open, candle.close)
      || candle.low <= 0 || candle.volume < 0) {
      return { ok: false, error: "Candles must be ordered, valid OHLCV provider observations." };
    }
    previousTime = candle.time;
  }
  const now = Date.now();
  if (input.candles.at(-1).time > now + 60_000) {
    return { ok: false, error: "Future-dated candles are not accepted." };
  }
  return { ok: true };
}

function linearSlope(values) {
  const n = values.length;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, value) => sum + value, 0) / n;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < n; index += 1) {
    const dx = index - meanX;
    numerator += dx * (values[index] - meanY);
    denominator += dx * dx;
  }
  return denominator > 0 ? numerator / denominator : 0;
}

function ewmaVariance(returns) {
  let variance = returns.reduce((sum, value) => sum + value * value, 0) / returns.length;
  for (const value of returns) variance = EWMA_DECAY * variance + (1 - EWMA_DECAY) * value * value;
  return Math.max(variance, 1e-12);
}

export function buildHybridBaselineForecast(input, now = Date.now()) {
  const validation = validateForecastRequest(input);
  if (!validation.ok) {
    return { status: "unavailable", marketCategory: input?.marketCategory ?? null, forecasts: [], reason: validation.error };
  }
  const candles = input.candles;
  const closes = candles.map((candle) => candle.close);
  const logReturns = closes.slice(1).map((close, index) => Math.log(close / closes[index]));
  const windowReturns = logReturns.slice(-59);
  const driftPerBar = linearSlope(windowReturns);
  const variancePerBar = ewmaVariance(windowReturns);
  const latestPrice = closes.at(-1);
  const lastCandleAt = candles.at(-1).time;
  const dataAgeMs = Math.max(0, now - lastCandleAt);
  const dataFresh = dataAgeMs <= 15 * 60_000;
  if (!dataFresh) {
    return {
      status: "unavailable",
      model: "linear-drift-ewma-volatility-baseline",
      modelVersion: "0.1.0",
      marketCategory: input.marketCategory,
      symbol: typeof input.symbol === "string" ? input.symbol.slice(0, 40) : null,
      candleInterval: BASELINE_CANDLE_INTERVAL,
      latestPrice,
      lastCandleAt,
      dataAgeMs,
      trainingStatus: "NOT_TRAINED",
      validationStatus: "NOT_WALK_FORWARD_VALIDATED",
      forecasts: [],
      reason: "Latest provider candle is stale; no forecast was generated.",
    };
  }

  const forecasts = FORECAST_HORIZONS_MINUTES.map((horizonMinutes) => {
    const bars = horizonMinutes / 5;
    const expectedLogReturn = driftPerBar * bars;
    const standardDeviation = Math.sqrt(variancePerBar * bars);
    const lowerLogReturn = expectedLogReturn - 1.96 * standardDeviation;
    const upperLogReturn = expectedLogReturn + 1.96 * standardDeviation;
    const point = latestPrice * Math.exp(expectedLogReturn);
    const lower = latestPrice * Math.exp(lowerLogReturn);
    const upper = latestPrice * Math.exp(upperLogReturn);
    const signal = lower > latestPrice ? "BULLISH" : upper < latestPrice ? "BEARISH" : "NEUTRAL";
    return {
      horizonMinutes,
      horizonBars: bars,
      pointEstimate: Number(point.toFixed(4)),
      interval95: { lower: Number(lower.toFixed(4)), upper: Number(upper.toFixed(4)) },
      expectedChangePercent: Number(((point / latestPrice - 1) * 100).toFixed(4)),
      signal,
      status: "EXPERIMENTAL_BASELINE",
    };
  });

  return {
    status: "experimental",
    model: "linear-drift-ewma-volatility-baseline",
    modelVersion: "0.1.0",
    marketCategory: input.marketCategory,
    symbol: typeof input.symbol === "string" ? input.symbol.slice(0, 40) : null,
    candleInterval: BASELINE_CANDLE_INTERVAL,
    latestPrice,
    lastCandleAt,
    dataAgeMs,
    trainingStatus: "NOT_TRAINED",
    validationStatus: "NOT_WALK_FORWARD_VALIDATED",
    forecasts,
    safeguards: [
      "Read-only: no order or paper-position actions are performed.",
      "Experimental benchmark only; not a calibrated trading probability.",
      "No forecast is emitted when data is missing, malformed, or stale.",
      "Category and horizon validation must be completed before production promotion.",
    ],
  };
}
