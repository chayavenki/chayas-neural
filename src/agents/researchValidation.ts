import type { Candle } from "../market";

export type MarketRegime = "TRENDING_UP" | "TRENDING_DOWN" | "RANGING" | "UNCLASSIFIED";
export type VolatilityRegime = "LOW" | "NORMAL" | "HIGH" | "UNCLASSIFIED";

export interface BacktestMetrics {
  trades: number;
  wins: number;
  winRate: number | null;
  netPoints: number;
  profitFactor: number | null;
  maxDrawdownPoints: number;
  averageTradePoints: number | null;
}

export interface ResearchValidationSnapshot {
  regime: MarketRegime;
  volatility: VolatilityRegime;
  efficiencyRatio: number | null;
  atrPercent: number | null;
  training: BacktestMetrics;
  outOfSample: BacktestMetrics;
  outOfSampleStart: number;
  candleCount: number;
  costBpsPerSide: number;
  sufficientlyTested: boolean;
  warnings: string[];
}

const FAST_EMA = 5;
const SLOW_EMA = 20;
const MIN_CANDLES = 80;
const MIN_OUT_OF_SAMPLE_TRADES = 5;

function ema(values: readonly number[], period: number): number[] {
  if (!values.length) return [];
  const alpha = 2 / (period + 1);
  const result = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    result.push(values[i] * alpha + result[i - 1] * (1 - alpha));
  }
  return result;
}

function emptyMetrics(): BacktestMetrics {
  return {
    trades: 0,
    wins: 0,
    winRate: null,
    netPoints: 0,
    profitFactor: null,
    maxDrawdownPoints: 0,
    averageTradePoints: null,
  };
}

function metricsFromTrades(trades: number[]): BacktestMetrics {
  if (!trades.length) return emptyMetrics();
  const wins = trades.filter((value) => value > 0);
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(trades.filter((value) => value < 0).reduce((sum, value) => sum + value, 0));
  let equity = 0;
  let peak = 0;
  let maxDrawdownPoints = 0;
  for (const trade of trades) {
    equity += trade;
    peak = Math.max(peak, equity);
    maxDrawdownPoints = Math.max(maxDrawdownPoints, peak - equity);
  }
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: wins.length / trades.length,
    netPoints: trades.reduce((sum, value) => sum + value, 0),
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? null : 0,
    maxDrawdownPoints,
    averageTradePoints: trades.reduce((sum, value) => sum + value, 0) / trades.length,
  };
}

/**
 * A deliberately simple underlying-price EMA crossover benchmark.
 * Signals are formed from a completed candle and executed at the next candle open.
 * Costs are a configurable estimate in basis points per side, not a broker fee quote.
 */
function runEmaBenchmark(
  candles: readonly Candle[],
  startSignalIndex: number,
  endSignalIndex: number,
  costBpsPerSide: number,
): BacktestMetrics {
  if (candles.length < SLOW_EMA + 3) return emptyMetrics();
  const closes = candles.map((candle) => candle.close);
  const fast = ema(closes, FAST_EMA);
  const slow = ema(closes, SLOW_EMA);
  const trades: number[] = [];
  let position: -1 | 0 | 1 = 0;
  let entryPrice = 0;

  const closePosition = (price: number) => {
    if (!position) return;
    const gross = (price - entryPrice) * position;
    const costs = (Math.abs(entryPrice) + Math.abs(price)) * costBpsPerSide / 10_000;
    trades.push(gross - costs);
    position = 0;
    entryPrice = 0;
  };

  const lastSignal = Math.min(endSignalIndex, candles.length - 2);
  for (let i = Math.max(SLOW_EMA, startSignalIndex); i <= lastSignal; i += 1) {
    const desired: -1 | 0 | 1 = fast[i] > slow[i] ? 1 : fast[i] < slow[i] ? -1 : 0;
    if (desired === position) continue;
    const executionPrice = candles[i + 1].open;
    if (position !== 0) closePosition(executionPrice);
    if (desired !== 0 && Number.isFinite(executionPrice) && executionPrice > 0) {
      position = desired;
      entryPrice = executionPrice;
    }
  }
  if (position !== 0) closePosition(candles[Math.min(endSignalIndex + 1, candles.length - 1)].close);
  return metricsFromTrades(trades);
}

function classifyRegime(candles: readonly Candle[]) {
  const recent = candles.slice(-20);
  if (recent.length < 20) {
    return {
      regime: "UNCLASSIFIED" as const,
      volatility: "UNCLASSIFIED" as const,
      efficiencyRatio: null,
      atrPercent: null,
    };
  }
  const first = recent[0].close;
  const last = recent[recent.length - 1].close;
  const pathLength = recent.slice(1).reduce((sum, candle, index) => sum + Math.abs(candle.close - recent[index].close), 0);
  const efficiencyRatio = pathLength > 0 ? Math.abs(last - first) / pathLength : 0;
  const trueRanges = recent.slice(1).map((candle, index) => {
    const previousClose = recent[index].close;
    return Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    );
  });
  const atr = trueRanges.reduce((sum, value) => sum + value, 0) / trueRanges.length;
  const atrPercent = last > 0 ? atr / last * 100 : null;
  const regime: MarketRegime = efficiencyRatio < 0.25
    ? "RANGING"
    : last > first ? "TRENDING_UP" : "TRENDING_DOWN";
  const volatility: VolatilityRegime = atrPercent === null
    ? "UNCLASSIFIED"
    : atrPercent < 0.25 ? "LOW" : atrPercent > 0.9 ? "HIGH" : "NORMAL";
  return { regime, volatility, efficiencyRatio, atrPercent };
}

export function evaluateResearchValidation(
  candles: readonly Candle[],
  options: { costBpsPerSide?: number } = {},
): ResearchValidationSnapshot {
  const costBpsPerSide = Math.max(0, Math.min(100, options.costBpsPerSide ?? 8));
  const split = Math.floor(candles.length * 0.7);
  const regime = classifyRegime(candles);
  const training = runEmaBenchmark(candles, SLOW_EMA, Math.max(SLOW_EMA, split - 1), costBpsPerSide);
  const outOfSample = runEmaBenchmark(candles, Math.max(SLOW_EMA, split), candles.length - 2, costBpsPerSide);
  const warnings: string[] = [
    "Underlying OHLC benchmark only; it does not model option premiums, Greeks, spreads, or expiry.",
    "EMA crossover is a research baseline, not a production strategy or trade instruction.",
    "Costs are an adjustable estimate; validate with instrument-specific brokerage, taxes, slippage, and liquidity.",
    "Past sample results are not predictive; inspect multiple instruments and market regimes before drawing conclusions.",
  ];
  if (candles.length < MIN_CANDLES) warnings.unshift(`Need at least ${MIN_CANDLES} candles for a minimally useful train/test sample.`);
  if (outOfSample.trades < MIN_OUT_OF_SAMPLE_TRADES) warnings.push(`Out-of-sample sample is small: ${outOfSample.trades} completed trades; require at least ${MIN_OUT_OF_SAMPLE_TRADES} before interpreting the metrics.`);
  return {
    ...regime,
    training,
    outOfSample,
    outOfSampleStart: split,
    candleCount: candles.length,
    costBpsPerSide,
    sufficientlyTested: candles.length >= MIN_CANDLES && outOfSample.trades >= MIN_OUT_OF_SAMPLE_TRADES,
    warnings,
  };
}
