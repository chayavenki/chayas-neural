import type { Candle, Instrument, Quote } from "../market";
import { evaluateIctStructure } from "./ictStructureEngine.ts";

export interface PaperMarketPosition {
  id: string;
  group: "stocks" | "commodity";
  instrumentKey: string;
  symbol: string;
  name: string;
  exchange: string;
  side: "LONG" | "SHORT";
  quantity: number;
  lotSize: number;
  entry: number;
  currentPrice: number;
  stop: number;
  target: number;
  risk: number;
  openedAt: number;
  optionType: "CE" | "PE";
  strikePrice: number;
  expiry?: string;
  openInterest?: number;
  oiChange?: number;
  volume?: number;
  modelContext?: { signal: "LONG" | "SHORT"; neuralUpProbability: number | null; logisticUpProbability: number | null; labeledSamples: number; dailyTrendConfirmed: boolean; openInterest: number | null; previousOpenInterest: number | null; volume: number | null; structureFeatures?: number[]; regime?: string; volatility?: string; selectedStrategy?: string };
  modelReview?: "UNREVIEWED" | "VALIDATED" | "MODEL_MISTAKE";
}

export interface ClosedPaperMarketTrade extends PaperMarketPosition {
  exitPrice: number;
  pnl: number;
  exitReason: "STOP_LOSS" | "TARGET" | "DAILY_SESSION_CLOSE" | "EXPIRED_CONTRACT";
  modelContext?: PaperMarketPosition["modelContext"];
  modelReview?: "UNREVIEWED" | "VALIDATED" | "MODEL_MISTAKE";
  closedAt: number;
}

/** MCX option expiry is a calendar date; keep the contract valid through the expiry-day session in IST. */
export function isPaperContractExpired(expiry?: string, now = Date.now(), group?: "stocks" | "commodity"): boolean {
  if (!expiry) return true;
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(expiry.trim());
  const month = dateOnly ? Number(dateOnly[1].slice(5, 7)) : 0;
  const closeTime = group === "stocks" ? "15:30:59"
    : group === "commodity" ? (month >= 11 || month <= 3 ? "23:55:59" : "23:30:59")
      : "23:59:59";
  const expiryMs = dateOnly
    ? Date.parse(`${dateOnly[1]}T${closeTime}+05:30`)
    : Date.parse(expiry);
  return !Number.isFinite(expiryMs) || now > expiryMs;
}

function ema(values: number[], period: number) {
  if (values.length === 0) return 0;
  const alpha = 2 / (period + 1);
  return values.slice(1).reduce((value, price) => price * alpha + value * (1 - alpha), values[0]);
}

export function getPaperMarketSignal(candles: Candle[], quote: Quote): "LONG" | "SHORT" | null {
  if (candles.length < 30 || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) return null;
  const ict = evaluateIctStructure(candles, quote.lastPrice);
  if (!ict.ready || (ict.action !== "LONG" && ict.action !== "SHORT")) return null;
  const completed = candles.slice(-25, -1);
  const closes = completed.map((c) => c.close);
  const fast = ema(closes.slice(-16), 8);
  const slow = ema(closes.slice(-24), 21);
  const recent = completed.slice(-10);
  const high = Math.max(...recent.slice(0, -1).map((c) => c.high));
  const low = Math.min(...recent.slice(0, -1).map((c) => c.low));
  const last = completed[completed.length - 1];
  const ranges = completed.slice(-14).map((c) => c.high - c.low).filter((v) => Number.isFinite(v) && v > 0);
  const atr = ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : quote.lastPrice * 0.004;
  if (ict.action === "LONG" && fast > slow && quote.lastPrice >= last.close - atr * 0.25) return "LONG";
  if (ict.action === "SHORT" && fast < slow && quote.lastPrice <= last.close + atr * 0.25) return "SHORT";
  return null;
}

export function createPaperMarketPosition(
  instrument: Instrument,
  side: "LONG" | "SHORT",
  quote: Quote,
  candles: Candle[],
  availableCapital: number,
): PaperMarketPosition | null {
  const recent = candles.slice(-15);
  if (recent.length < 5 || quote.lastPrice <= 0 || availableCapital <= 0) return null;
  const ranges = recent.map((c) => c.high - c.low).filter((v) => Number.isFinite(v) && v > 0);
  const atr = ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : quote.lastPrice * 0.004;
  const stopDistance = Math.max(atr * 1.5, quote.lastPrice * 0.002);
  const lotSize = Math.max(1, Math.floor(instrument.lotSize || 1));
  const riskBudget = Math.min(5_000, availableCapital * 0.01);
  const capitalBudget = Math.min(availableCapital * 0.2, 50_000);
  const riskQty = Math.floor(riskBudget / stopDistance / lotSize) * lotSize;
  // MCX futures are margined products; reserve a conservative 20% of notional in the paper wallet.
  const capitalPerUnit = quote.lastPrice * (instrument.group === "commodity" ? 0.2 : 1);
  const capitalQty = Math.floor(capitalBudget / capitalPerUnit / lotSize) * lotSize;
  const quantity = Math.min(riskQty, capitalQty);
  if (quantity < lotSize) return null;
  const stop = side === "LONG" ? quote.lastPrice - stopDistance : quote.lastPrice + stopDistance;
  const target = side === "LONG" ? quote.lastPrice + stopDistance * 3 : quote.lastPrice - stopDistance * 3;
  return {
    id: `${instrument.instrumentKey}:${Date.now()}`,
    group: instrument.group === "commodity" ? "commodity" : "stocks",
    instrumentKey: instrument.instrumentKey,
    symbol: instrument.symbol,
    name: instrument.name,
    exchange: instrument.exchange,
    side,
    quantity,
    lotSize,
    entry: quote.lastPrice,
    currentPrice: quote.lastPrice,
    stop,
    target,
    risk: Number((stopDistance * quantity).toFixed(2)),
    openedAt: Date.now(),
    optionType: instrument.optionType ?? "CE",
    strikePrice: instrument.strikePrice ?? 0,
    expiry: instrument.expiry,
  };
}

export function updatePaperMarketPosition(position: PaperMarketPosition, price: number) {
  if (!Number.isFinite(price) || price <= 0) return { position, closed: null as ClosedPaperMarketTrade | null };
  const updated = { ...position, currentPrice: price };
  const stopped = position.side === "LONG" ? price <= position.stop : price >= position.stop;
  const targeted = position.side === "LONG" ? price >= position.target : price <= position.target;
  if (!stopped && !targeted) return { position: updated, closed: null };
  // Paper stop-losses are hard limits: record the configured SL, not a worse
  // polling price. Live orders would still be subject to market gaps/slippage.
  const exitPrice = stopped ? position.stop : position.target;
  const pnl = Number(((exitPrice - position.entry) * position.quantity * (position.side === "LONG" ? 1 : -1)).toFixed(2));
  return {
    position: updated,
    closed: { ...position, currentPrice: exitPrice, exitPrice, pnl, exitReason: stopped ? "STOP_LOSS" as const : "TARGET" as const, closedAt: Date.now() },
  };
}


/**
 * Selects liquid option contracts using provider-supplied OI and volume only.
 * Stocks are de-duplicated by underlying; MCX contracts are grouped by product.
 * Missing/stale OI, previous OI, or volume is a hard exclusion, never a zero.
 */
export function rankOpenInterestContracts(
  instruments: Instrument[],
  quotes: Record<string, Quote>,
  group: "stocks" | "commodity",
  limit = 10,
): Instrument[] {
  const now = Date.now();
  const eligible = instruments.flatMap((instrument) => {
    if (instrument.group !== group || (instrument.optionType !== "CE" && instrument.optionType !== "PE")
      || isPaperContractExpired(instrument.expiry, now, group)) return [];
    const quote = quotes[instrument.instrumentKey];
    if (!quote || !Number.isFinite(quote.receivedAt) || now - quote.receivedAt > 60_000) return [];
    const oi = quote.openInterest;
    const previousOi = quote.previousOpenInterest;
    const volume = quote.volume;
    if (oi === null || previousOi === null || volume === null
      || !Number.isFinite(oi) || !Number.isFinite(previousOi) || !Number.isFinite(volume)
      || oi <= 0 || previousOi <= 0 || volume <= 0) return [];
    const oiChangePct = (oi - previousOi) / previousOi;
    const liquidityScore = Math.log1p(oi) + Math.log1p(volume);
    const score = Math.abs(oiChangePct) * 100 + liquidityScore * 0.05;
    const productKey = group === "stocks"
      ? (instrument.underlyingSymbol ?? "").trim().toUpperCase()
      : ["CRUDEOIL", "NATURALGAS", "SILVERM", "GOLDM", "COPPER"].find((name) =>
          `${instrument.symbol} ${instrument.name}`.toUpperCase().includes(name),
        ) ?? "";
    if (!productKey) return [];
    return [{ instrument, score, oiChange: oi - previousOi }];
  });

  // Never let an older-but-still-listed expiry win merely because its OI is higher.
  // Restrict each underlying/product to its nearest valid expiry first, then rank liquidity.
  const nearestExpiryByUnderlying = new Map<string, number>();
  for (const candidate of eligible) {
    const key = group === "stocks" ? candidate.instrument.underlyingSymbol!.toUpperCase()
      : ["CRUDEOIL", "NATURALGAS", "SILVERM", "GOLDM", "COPPER"].find((name) =>
          `${candidate.instrument.symbol} ${candidate.instrument.name}`.toUpperCase().includes(name),
        )!;
    const expiry = Date.parse(`${candidate.instrument.expiry}T23:59:59+05:30`);
    const previousExpiry = nearestExpiryByUnderlying.get(key);
    if (Number.isFinite(expiry) && (previousExpiry === undefined || expiry < previousExpiry)) {
      nearestExpiryByUnderlying.set(key, expiry);
    }
  }
  const bestByUnderlying = new Map<string, (typeof eligible)[number]>();
  for (const candidate of eligible) {
    const key = group === "stocks" ? candidate.instrument.underlyingSymbol!.toUpperCase()
      : ["CRUDEOIL", "NATURALGAS", "SILVERM", "GOLDM", "COPPER"].find((name) =>
          `${candidate.instrument.symbol} ${candidate.instrument.name}`.toUpperCase().includes(name),
        )!;
    const expiry = Date.parse(`${candidate.instrument.expiry}T23:59:59+05:30`);
    if (expiry !== nearestExpiryByUnderlying.get(key)) continue;
    const previous = bestByUnderlying.get(key);
    if (!previous || candidate.score > previous.score) bestByUnderlying.set(key, candidate);
  }
  return [...bestByUnderlying.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, Math.max(1, limit))
    .map((candidate) => candidate.instrument);
}

/** Require the daily trend to agree with the intraday breakout direction. */
export function confirmsDailyTrend(candles: Candle[], side: "LONG" | "SHORT"): boolean {
  if (candles.length < 20) return false;
  const ordered = [...candles].filter((candle) => Number.isFinite(candle.time)).sort((left, right) => left.time - right.time);
  const completed = ordered.slice(-20);
  if (completed.length < 20) return false;
  const closes = completed.map((candle) => candle.close).filter((value) => Number.isFinite(value) && value > 0);
  if (closes.length < 19) return false;
  const fast = closes.slice(-5).reduce((sum, value) => sum + value, 0) / 5;
  const slow = closes.reduce((sum, value) => sum + value, 0) / closes.length;
  const latest = closes[closes.length - 1];
  return side === "LONG" ? fast > slow && latest > slow : fast < slow && latest < slow;
}


/** Both online models must be mature and agree before a paper entry is allowed. */
export function confirmsLiveModel(
  snapshot: {
    labeledSamples: number;
    neuralUpProbability: number | null;
    logisticUpProbability: number | null;
  } | null,
  side: "LONG" | "SHORT",
): boolean {
  if (!snapshot || snapshot.labeledSamples < 100
    || snapshot.neuralUpProbability === null || snapshot.logisticUpProbability === null) return false;
  const neural = snapshot.neuralUpProbability;
  const logistic = snapshot.logisticUpProbability;
  if (!Number.isFinite(neural) || !Number.isFinite(logistic) || Math.abs(neural - logistic) > 0.15) return false;
  return side === "LONG"
    ? neural >= 0.55 && logistic >= 0.55
    : neural <= 0.45 && logistic <= 0.45;
}
