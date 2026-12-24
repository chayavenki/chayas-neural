import type { Candle } from "../market";
import type { MarketBias } from "./marketAnalysisAgents";

export interface IctStructureSnapshot {
  ready: boolean;
  bias: MarketBias;
  action: "LONG" | "SHORT" | "HOLD";
  score: number;
  reason: string;
  features: number[];
  equilibrium: number | null;
  consequentEncroachment: number | null;
  flags: {
    orderBlock: boolean;
    liquiditySweep: boolean;
    displacement: boolean;
    ifvg: boolean;
    internalRangeLiquidity: boolean;
    marketStructureShift: boolean;
    bos: boolean;
    choch: boolean;
    rangeLiquidity: boolean;
    volumeImbalance: boolean;
    liquidityVoid: boolean;
    breakerBlock: boolean;
    mitigationBlock: boolean;
    rejectionBlock: boolean;
    meanThreshold: boolean;
    consequentEncroachment: boolean;
    olhc: boolean;
    ohlc: boolean;
    fairValueGap: boolean;
  };
}

const emptyFlags = (): IctStructureSnapshot["flags"] => ({
  orderBlock: false, liquiditySweep: false, displacement: false, ifvg: false,
  internalRangeLiquidity: false, marketStructureShift: false, bos: false,
  choch: false, rangeLiquidity: false, volumeImbalance: false,
  liquidityVoid: false, breakerBlock: false, mitigationBlock: false,
  rejectionBlock: false, meanThreshold: false, consequentEncroachment: false,
  olhc: false, ohlc: false, fairValueGap: false,
});

const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));

/**
 * Deterministic, candle-only ICT/SMC feature extraction. It deliberately uses
 * completed OHLCV bars; no future bars or broker/order data enter the signal.
 */
export function evaluateIctStructure(candles: readonly Candle[], price: number): IctStructureSnapshot {
  const flags = emptyFlags();
  const hold = (reason: string): IctStructureSnapshot => ({
    ready: false, bias: "neutral", action: "HOLD", score: 0, reason,
    features: Array(10).fill(0), equilibrium: null, consequentEncroachment: null, flags,
  });
  const bars = candles.filter((c) =>
    [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)
      && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close)
      && c.high > c.low && c.low > 0,
  ).slice(-80);
  if (bars.length < 30 || !Number.isFinite(price) || price <= 0) return hold("ICT/SMC HOLD: need 30 valid OHLCV candles and a valid quote.");

  const ranges = bars.map((c) => c.high - c.low);
  const atr = ranges.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, ranges.length);
  if (!Number.isFinite(atr) || atr <= 0) return hold("ICT/SMC HOLD: ATR/range data is invalid.");
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const prior = bars.slice(0, -1);
  const lookback = prior.slice(-24);
  const swingHigh = Math.max(...lookback.map((c) => c.high));
  const swingLow = Math.min(...lookback.map((c) => c.low));
  const tolerance = Math.max(atr * 0.12, price * 0.00015);
  const recentHighs = lookback.slice(-12).map((c) => c.high);
  const recentLows = lookback.slice(-12).map((c) => c.low);
  const equalHigh = recentHighs.some((v, i) => recentHighs.slice(i + 1).some((w) => Math.abs(v - w) <= tolerance));
  const equalLow = recentLows.some((v, i) => recentLows.slice(i + 1).some((w) => Math.abs(v - w) <= tolerance));
  flags.rangeLiquidity = equalHigh || equalLow;
  flags.internalRangeLiquidity = price > swingLow + (swingHigh - swingLow) * 0.2
    && price < swingHigh - (swingHigh - swingLow) * 0.2;
  const bullishSweep = last.low < Math.min(...lookback.slice(-8).map((c) => c.low)) - tolerance && last.close > Math.min(...lookback.slice(-8).map((c) => c.low));
  const bearishSweep = last.high > Math.max(...lookback.slice(-8).map((c) => c.high)) + tolerance && last.close < Math.max(...lookback.slice(-8).map((c) => c.high));
  flags.liquiditySweep = bullishSweep || bearishSweep;
  const avgRange = ranges.slice(-20, -1).reduce((a, b) => a + b, 0) / Math.max(1, ranges.slice(-20, -1).length);
  const body = Math.abs(last.close - last.open);
  const bodyRatio = body / Math.max(0.000001, last.high - last.low);
  const bullishDisplacement = last.close > last.open && body >= avgRange * 1.25 && bodyRatio >= 0.62;
  const bearishDisplacement = last.close < last.open && body >= avgRange * 1.25 && bodyRatio >= 0.62;
  flags.displacement = bullishDisplacement || bearishDisplacement;
  const bullishBos = last.close > swingHigh;
  const bearishBos = last.close < swingLow;
  flags.bos = bullishBos || bearishBos;
  const bullishMss = bullishSweep && bullishDisplacement && last.close > prev.high;
  const bearishMss = bearishSweep && bearishDisplacement && last.close < prev.low;
  flags.marketStructureShift = bullishMss || bearishMss;
  flags.choch = flags.marketStructureShift;
  const bullish = bullishMss || (bullishBos && bullishDisplacement);
  const bearish = bearishMss || (bearishBos && bearishDisplacement);
  const bias: MarketBias = bullish && !bearish ? "bullish" : bearish && !bullish ? "bearish" : "neutral";

  const older = bars.slice(-3, -1);
  const bullishFvg = older.length === 2 && last.low > older[0].high;
  const bearishFvg = older.length === 2 && last.high < older[0].low;
  flags.fairValueGap = bullishFvg || bearishFvg;
  flags.ifvg = flags.fairValueGap && ((bullishFvg && price < (last.low + older[0].high) / 2)
    || (bearishFvg && price > (last.high + older[0].low) / 2));
  const volumeBase = bars.slice(-11, -1).reduce((a, c) => a + Math.max(0, c.volume), 0) / 10;
  flags.volumeImbalance = volumeBase > 0 && last.volume >= volumeBase * 1.5 && flags.displacement;
  flags.liquidityVoid = body >= atr * 1.5 && bodyRatio >= 0.75;
  const orderBlockIndex = [...bars.slice(-8, -1)].reverse().findIndex((c) =>
    bias === "bullish" ? c.close < c.open : bias === "bearish" ? c.close > c.open : false,
  );
  const obBar = orderBlockIndex >= 0 ? bars[bars.length - 2 - orderBlockIndex] : null;
  const inOb = Boolean(obBar && price >= obBar.low - tolerance && price <= obBar.high + tolerance);
  flags.orderBlock = Boolean(obBar);
  flags.mitigationBlock = inOb && flags.orderBlock;
  flags.breakerBlock = inOb && flags.marketStructureShift;
  flags.rejectionBlock = (last.high - Math.max(last.open, last.close) > body * 0.6)
    || (Math.min(last.open, last.close) - last.low > body * 0.6);
  const equilibrium = (swingHigh + swingLow) / 2;
  flags.meanThreshold = Math.abs(price - equilibrium) <= atr * 0.2;
  const consequentEncroachment = flags.fairValueGap
    ? bullishFvg ? (last.low + older[0].high) / 2 : (last.high + older[0].low) / 2
    : equilibrium;
  flags.consequentEncroachment = Math.abs(price - consequentEncroachment) <= atr * 0.25;
  // OHLC/OLHC sequencing is descriptive only: both possible intrabar paths are
  // retained as flags rather than pretending the bar reveals its true tick path.
  flags.ohlc = last.close >= last.open;
  flags.olhc = last.close < last.open;

  const score = clamp(
    (flags.liquiditySweep ? 0.18 : 0) + (flags.displacement ? 0.18 : 0)
    + (flags.marketStructureShift ? 0.2 : 0) + (flags.bos ? 0.12 : 0)
    + (flags.fairValueGap ? 0.1 : 0) + (flags.volumeImbalance ? 0.06 : 0)
    + (flags.mitigationBlock ? 0.08 : 0) + (flags.consequentEncroachment ? 0.04 : 0)
    + (flags.rangeLiquidity ? 0.04 : 0),
  );
  const directionalConfirmations = flags.liquiditySweep && flags.displacement
    && flags.marketStructureShift && (flags.fairValueGap || flags.orderBlock);
  const action = directionalConfirmations && bias !== "neutral" && score >= 0.62
    && (bias === "bullish" ? price <= equilibrium + atr * 0.35 : price >= equilibrium - atr * 0.35)
    ? bias === "bullish" ? "LONG" : "SHORT"
    : "HOLD";
  const features = [
    bias === "bullish" ? 1 : bias === "bearish" ? -1 : 0,
    flags.liquiditySweep ? 1 : 0, flags.displacement ? 1 : 0,
    flags.marketStructureShift ? 1 : 0, flags.fairValueGap ? 1 : 0,
    flags.volumeImbalance ? 1 : 0, flags.mitigationBlock ? 1 : 0,
    flags.consequentEncroachment ? 1 : 0, flags.rangeLiquidity ? 1 : 0,
    clamp((price - equilibrium) / Math.max(atr, 0.000001), -2, 2) / 2,
  ];
  return {
    ready: true, bias, action, score,
    reason: action === "HOLD"
      ? "ICT/SMC HOLD: sweep, displacement, structure shift and imbalance/order-block confirmation are not all aligned."
      : `ICT/SMC ${action}: liquidity sweep + displacement + MSS/BOS + imbalance/order-block confirmation.`,
    features, equilibrium, consequentEncroachment, flags,
  };
}

export interface PaperTradeLearningState {
  samples: number;
  wins: number;
  losses: number;
  accuracy: number | null;
  probability: number | null;
}

/** Online logistic learner trained only after a paper trade is closed. */
export class PaperTradeStructureLearner {
  private weights = Array(10).fill(0) as number[];
  private bias = 0;
  private samples = 0;
  private wins = 0;
  private losses = 0;
  private correct: boolean[] = [];

  observe(features: number[], realizedPnl: number) {
    if (features.length !== 10 || !features.every(Number.isFinite) || !Number.isFinite(realizedPnl)) return;
    const prediction = this.predict(features);
    const label = realizedPnl > 0 ? 1 : 0;
    const error = prediction - label;
    const rate = 0.025 / Math.sqrt(1 + this.samples / 50);
    this.weights = this.weights.map((weight, index) => weight - rate * error * features[index]);
    this.bias -= rate * error;
    this.samples += 1;
    if (label) this.wins += 1; else this.losses += 1;
    this.correct.push((prediction >= 0.5) === (label === 1));
    if (this.correct.length > 100) this.correct.shift();
  }

  predict(features: number[]) {
    if (features.length !== 10 || !features.every(Number.isFinite)) return 0.5;
    const z = this.weights.reduce((sum, weight, index) => sum + weight * features[index], this.bias);
    return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
  }

  snapshot(): PaperTradeLearningState {
    return {
      samples: this.samples, wins: this.wins, losses: this.losses,
      accuracy: this.correct.length ? this.correct.filter(Boolean).length / this.correct.length : null,
      probability: this.samples >= 20 ? this.predict(Array(10).fill(0)) : null,
    };
  }
}
