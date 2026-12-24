import type { Candle, Instrument, Quote } from "../market";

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
  mode?: "PAPER" | "LIVE_UPSTOX";
  brokerOrderId?: string;
}

export interface ClosedPaperMarketTrade extends PaperMarketPosition {
  exitOrderId?: string;
  exitPrice: number;
  pnl: number;
  exitReason: "STOP_LOSS" | "TARGET";
  closedAt: number;
}

function ema(values: number[], period: number) {
  if (values.length === 0) return 0;
  const alpha = 2 / (period + 1);
  return values.slice(1).reduce((value, price) => price * alpha + value * (1 - alpha), values[0]);
}

export function getPaperMarketSignal(candles: Candle[], quote: Quote): "LONG" | "SHORT" | null {
  if (candles.length < 24 || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) return null;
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
  if (fast > slow && last.close > high && quote.lastPrice >= last.close && quote.lastPrice - last.close <= atr * 0.8) return "LONG";
  if (fast < slow && last.close < low && quote.lastPrice <= last.close && last.close - quote.lastPrice <= atr * 0.8) return "SHORT";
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
    mode: "PAPER",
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
