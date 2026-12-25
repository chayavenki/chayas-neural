import type { Candle, OptionLeg, OptionStrike } from "../market";

export type OptionSide = "CE" | "PE";

export interface RankedOptionContract {
  instrumentKey: string;
  strike: number;
  expiry: string;
  side: OptionSide;
  ltp: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  iv: number;
  oi: number | null;
  volume: number | null;
  score: number;
  greeksScore: number;
  technicalScore: number | null;
  liquidityScore: number;
  direction: "BULLISH" | "BEARISH";
  reasons: string[];
  technicalAvailable: boolean;
}

const clamp = (value: number, min = 0, max = 100) => Math.min(max, Math.max(min, value));
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

function ema(values: number[], period: number): number {
  if (!values.length) return 0;
  const alpha = 2 / (period + 1);
  return values.slice(1).reduce((previous, value) => value * alpha + previous * (1 - alpha), values[0]);
}

function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  const changes = values.slice(1).map((value, index) => value - values[index]);
  const recent = changes.slice(-period);
  const gains = mean(recent.map((value) => Math.max(0, value)));
  const losses = mean(recent.map((value) => Math.max(0, -value)));
  if (losses === 0) return gains > 0 ? 100 : 50;
  return 100 - 100 / (1 + gains / losses);
}

function technicalAnalysis(candles: Candle[], side: OptionSide): { score: number; reasons: string[] } | null {
  const ordered = candles
    .filter((item) => Number.isFinite(item.time) && Number.isFinite(item.close) && item.close > 0)
    .slice()
    .sort((left, right) => left.time - right.time);
  if (ordered.length < 30) return null;
  const completed = ordered.slice(-60);
  const closes = completed.map((item) => item.close);
  const last = completed[completed.length - 1];
  const fast = ema(closes.slice(-30), 9);
  const medium = ema(closes.slice(-40), 21);
  const slow = ema(closes, 50);
  const momentum = rsi(closes);
  const prior = completed.slice(-11, -1);
  const priorHigh = Math.max(...prior.map((item) => item.high));
  const priorLow = Math.min(...prior.map((item) => item.low));
  const recentVolume = mean(completed.slice(-5).map((item) => item.volume).filter((value) => value > 0));
  const baselineVolume = mean(completed.slice(-25, -5).map((item) => item.volume).filter((value) => value > 0));
  const volumeRatio = baselineVolume > 0 ? recentVolume / baselineVolume : 1;
  const bullish = side === "CE";
  const trendAligned = bullish ? fast > medium && medium > slow && last.close > medium
    : fast < medium && medium < slow && last.close < medium;
  const momentumAligned = momentum !== null && (bullish ? momentum >= 52 && momentum <= 78 : momentum <= 48 && momentum >= 22);
  const breakout = bullish ? last.close > priorHigh : last.close < priorLow;
  const volumeExpansion = volumeRatio >= 1.2;
  const score = clamp(
    (trendAligned ? 35 : 0)
    + (momentumAligned ? 25 : 0)
    + (breakout ? 20 : 0)
    + (volumeExpansion ? 20 : volumeRatio >= 1 ? 10 : 0),
  );
  const reasons = [
    trendAligned ? "EMA 9/21/50 trend aligned" : "EMA trend not fully aligned",
    momentumAligned ? `RSI ${momentum?.toFixed(1)} supports direction` : `RSI ${momentum?.toFixed(1) ?? "—"} lacks confirmation`,
    breakout ? "10-candle price breakout" : "No confirmed 10-candle breakout",
    volumeExpansion ? `Volume expansion ${volumeRatio.toFixed(1)}×` : `Volume ${volumeRatio.toFixed(1)}×`,
  ];
  return { score, reasons };
}

function scoreGreeks(leg: OptionLeg): { score: number; reasons: string[] } {
  const delta = Math.abs(leg.delta ?? 0);
  const deltaScore = clamp(100 - Math.abs(delta - 0.5) * 220);
  const gammaScore = clamp((leg.gamma ?? 0) * 10_000);
  const thetaRatio = Math.abs(leg.theta ?? 0) / Math.max(leg.ltp ?? 0, 0.01);
  const thetaScore = clamp(100 - thetaRatio * 2_500);
  const vegaRatio = Math.abs(leg.vega ?? 0) / Math.max(leg.ltp ?? 0, 0.01);
  const vegaScore = clamp(100 - Math.abs(vegaRatio - 0.12) * 350);
  const ivScore = clamp(100 - Math.max(0, (leg.iv ?? 0) - 35) * 2);
  const score = deltaScore * 0.35 + gammaScore * 0.15 + thetaScore * 0.2 + vegaScore * 0.15 + ivScore * 0.15;
  return {
    score,
    reasons: [
      `|Delta| ${delta.toFixed(2)}`,
      `Gamma ${(leg.gamma ?? 0).toFixed(4)}`,
      `Theta decay ${(leg.theta ?? 0).toFixed(2)}`,
      `Vega ${(leg.vega ?? 0).toFixed(2)}`,
      `IV ${(leg.iv ?? 0).toFixed(1)}%`,
    ],
  };
}

function scoreLiquidity(leg: OptionLeg): number {
  const oi = Math.max(0, leg.oi ?? 0);
  const volume = Math.max(0, leg.volume ?? 0);
  const spread = leg.bid !== null && leg.ask !== null && leg.ltp && leg.ltp > 0
    ? Math.max(0, (leg.ask - leg.bid) / leg.ltp)
    : null;
  const depthScore = clamp((Math.log1p(oi) / Math.log1p(1_000_000)) * 50 + (Math.log1p(volume) / Math.log1p(500_000)) * 50);
  return spread === null ? depthScore * 0.8 : depthScore * 0.7 + clamp(100 - spread * 2_000) * 0.3;
}

/** Scores every CE and PE leg in the supplied chain. No top-N truncation is applied. */
export function rankAllOptionContracts(
  rows: OptionStrike[],
  candles: Candle[],
): RankedOptionContract[] {
  const ranked: RankedOptionContract[] = [];
  for (const row of rows) {
    for (const side of ["CE", "PE"] as const) {
      const leg = side === "CE" ? row.call : row.put;
      if (!leg || !leg.instrumentKey || leg.ltp === null || leg.ltp <= 0
        || leg.delta === null || leg.gamma === null || leg.theta === null || leg.vega === null || leg.iv === null) continue;
      const greeks = scoreGreeks(leg);
      const technical = technicalAnalysis(candles, side);
      const liquidity = scoreLiquidity(leg);
      const score = technical
        ? greeks.score * 0.55 + technical.score * 0.35 + liquidity * 0.1
        : greeks.score * 0.85 + liquidity * 0.15;
      ranked.push({
        instrumentKey: leg.instrumentKey,
        strike: row.strike,
        expiry: row.expiry,
        side,
        ltp: leg.ltp,
        delta: leg.delta,
        gamma: leg.gamma,
        theta: leg.theta,
        vega: leg.vega,
        iv: leg.iv,
        oi: leg.oi,
        volume: leg.volume,
        score: Math.round(score * 10) / 10,
        greeksScore: Math.round(greeks.score * 10) / 10,
        technicalScore: technical ? Math.round(technical.score * 10) / 10 : null,
        liquidityScore: Math.round(liquidity * 10) / 10,
        direction: side === "CE" ? "BULLISH" : "BEARISH",
        reasons: [...greeks.reasons, ...(technical?.reasons ?? ["Underlying 5-minute technical history unavailable"])],
        technicalAvailable: Boolean(technical),
      });
    }
  }
  return ranked.sort((left, right) => right.score - left.score);
}
