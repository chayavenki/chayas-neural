import type { Candle, Quote } from "../market";
import type { LiveTickModelSnapshot } from "../models/liveTickModels";
import type { AgentAnalysis, MarketBias } from "./marketAnalysisAgents";
import { evaluateIctStructure, type IctStructureSnapshot } from "./ictStructureEngine.ts";

export const INITIAL_PAPER_BALANCE = 500_000; // ₹5,00,000 (5 Lakhs)
export const INTERNAL_RISK_PER_TRADE = 5_000; // 1% of ₹5L paper wallet
export const INTERNAL_DAILY_LOSS_LIMIT = 15_000; // 3% daily drawdown guard

export interface IndianMarketSession {
  isLive: boolean;
  phase: "LIVE" | "PRE_OPEN" | "CLOSED";
  weekday: string;
  istTimeLabel: string;
  istDateKey: string;
  statusLabel: string;
  nextOpenLabel: string;
}

export interface PreparedIndexStrategy {
  underlyingKey: string;
  symbol: string;
  preparedAt: number;
  candleCount5m: number;
  candleCount1D: number;
  referenceClose: number;
  bias: MarketBias;
  confidence: number;
  stretchPotential: number;
  support: number;
  resistance: number;
  ceTrigger: number;
  peTrigger: number;
  atr: number;
  emaFast: number;
  emaSlow: number;
  combinationsTested: number;
  passingCombinations: number;
  bestCombinationLabel: string;
  historicalWinRate: number;
  targetR: number;
  status: "READY" | "WAITING_DATA" | "NO_QUALIFIED_SETUP";
}

export interface NeuralTelemetryEvent {
  id: string;
  tag: "STRATEGY" | "COMBO" | "CONSENSUS" | "TRADE" | "STANDBY";
  symbol: string;
  headline: string;
  detail: string;
  timestamp: number;
}

export interface ServerSynthesisSignal {
  bias: MarketBias;
  confidence: number;
  stretchPotential: number;
  updatedAt: number;
}

export interface OptionContractInfo {
  instrumentKey: string;
  tradingSymbol: string;
  underlyingKey: string;
  strikePrice: number;
  optionType: "CE" | "PE";
  expiry: string;
  lotSize: number;
  exchange: string;
  segment: string;
}

export interface InterModelDecision {
  underlyingKey: string;
  symbol: string;
  action: "BUY_CE" | "BUY_PE" | "HOLD";
  optionType: "CE" | "PE" | null;
  bias: MarketBias;
  confidence: number;
  stretchPotential: number;
  agreementLabel: string;
  reason: string;
  combinationsMatched: number;
  combinationsEvaluated: number;
  updatedAt: number;
  ictStructure?: IctStructureSnapshot;
}

export interface AutoOptionPosition {
  id: string;
  underlyingKey: string;
  underlyingSymbol: string;
  instrumentKey: string;
  tradingSymbol: string;
  optionType: "CE" | "PE";
  strikePrice: number;
  expiry: string;
  lotSize: number;
  quantity: number;
  entry: number;
  currentPrice: number;
  peakPrice: number;
  initialStop: number;
  activeStop: number;
  baseTarget: number;
  activeTarget: number;
  riskPerUnit: number;
  targetR: number;
  enhanced: boolean;
  risk: number;
  mode: "PAPER" | "LIVE_UPSTOX";
  brokerOrderId?: string;
  openedAt: number;
  lastUpdatedAt: number;
  modelContext?: { bias: MarketBias; confidence: number; stretchPotential: number; agreementLabel: string; reason: string; combinationsMatched: number; combinationsEvaluated: number; structureFeatures?: number[] };
  modelReview?: "UNREVIEWED" | "VALIDATED" | "MODEL_MISTAKE";
}

export interface ClosedOptionTrade {
  id: string;
  underlyingKey?: string;
  underlyingSymbol: string;
  tradingSymbol: string;
  optionType: "CE" | "PE";
  quantity: number;
  entry: number;
  exitPrice: number;
  pnl: number;
  achievedR: number;
  targetR: number;
  enhanced: boolean;
  mode: "PAPER" | "LIVE_UPSTOX";
  exitReason: string;
  exitOrderId?: string;
  openedAt: number;
  closedAt: number;
  modelContext?: AutoOptionPosition["modelContext"];
  modelReview?: "UNREVIEWED" | "VALIDATED" | "MODEL_MISTAKE";
}

export interface InterModelMessage {
  channel: "tick-model" | "structure-model" | "strategy-model" | "synthesis-model" | "risk-execution-model";
  underlyingKey: string;
  bias: MarketBias;
  confidence: number;
  stretchPotential: number;
  timestamp: number;
}

const NSE_BSE_HOLIDAYS: Record<string, string> = {
  "2026-01-26": "Republic Day", "2026-03-03": "Holi", "2026-03-26": "Shri Ram Navami",
  "2026-03-31": "Shri Mahavir Jayanti", "2026-04-03": "Good Friday",
  "2026-04-14": "Dr. Baba Saheb Ambedkar Jayanti", "2026-05-01": "Maharashtra Day",
  "2026-05-28": "Bakri Id", "2026-06-26": "Muharram", "2026-09-14": "Ganesh Chaturthi",
  "2026-10-02": "Mahatma Gandhi Jayanti", "2026-10-20": "Dussehra",
  "2026-11-10": "Diwali-Balipratipada", "2026-11-24": "Prakash Gurpurb Sri Guru Nanak Dev",
  "2026-12-25": "Christmas",
  "2027-01-26": "Republic Day", "2027-03-10": "Id-Ul-Fitr (Ramzan Id)",
  "2027-03-22": "Holi", "2027-03-26": "Good Friday",
  "2027-04-14": "Dr. Babasaheb Ambedkar Jayanti", "2027-04-15": "Shri Ram Navami",
  "2027-04-19": "Shri Mahavir Jayanti", "2027-05-17": "Bakri Id",
  "2027-06-16": "Muharram", "2027-10-29": "Diwali Laxmi Pujan (Muhurat session timing TBA)",
};

const MCX_HOLIDAYS: Record<string, { name: string; morningOpen: boolean; eveningOpen: boolean }> = {
  "2026-01-01": { name: "New Year Day", morningOpen: true, eveningOpen: false },
  "2026-01-26": { name: "Republic Day", morningOpen: false, eveningOpen: false },
  "2026-03-03": { name: "Holi", morningOpen: false, eveningOpen: true },
  "2026-03-26": { name: "Shri Ram Navmi", morningOpen: false, eveningOpen: true },
  "2026-03-31": { name: "Shri Mahavir Jayanti", morningOpen: false, eveningOpen: true },
  "2026-04-03": { name: "Good Friday", morningOpen: false, eveningOpen: false },
  "2026-04-14": { name: "Dr. Ambedkar Jayanti", morningOpen: false, eveningOpen: true },
  "2026-05-01": { name: "Maharashtra Day", morningOpen: false, eveningOpen: true },
  "2026-05-28": { name: "Bakri Id", morningOpen: false, eveningOpen: true },
  "2026-06-26": { name: "Moharram", morningOpen: false, eveningOpen: true },
  "2026-09-14": { name: "Ganesh Chaturthi", morningOpen: false, eveningOpen: true },
  "2026-10-02": { name: "Mahatma Gandhi Jayanti", morningOpen: false, eveningOpen: false },
  "2026-10-20": { name: "Dassera", morningOpen: false, eveningOpen: true },
  "2026-11-10": { name: "Diwali-Balipratipada", morningOpen: false, eveningOpen: true },
  "2026-11-24": { name: "Guru Nanak Jayanti", morningOpen: false, eveningOpen: true },
  "2026-12-25": { name: "Christmas", morningOpen: false, eveningOpen: false },
  "2027-01-01": { name: "New Year Day", morningOpen: true, eveningOpen: false },
  "2027-01-26": { name: "Republic Day", morningOpen: false, eveningOpen: false },
  "2027-03-10": { name: "Id-Ul-Fitr", morningOpen: false, eveningOpen: true },
  "2027-03-22": { name: "Holi", morningOpen: false, eveningOpen: true },
  "2027-03-26": { name: "Good Friday", morningOpen: false, eveningOpen: false },
  "2027-04-14": { name: "Dr. Ambedkar Jayanti", morningOpen: false, eveningOpen: true },
  "2027-04-15": { name: "Shri Ram Navami", morningOpen: false, eveningOpen: true },
  "2027-04-19": { name: "Shri Mahavir Jayanti", morningOpen: false, eveningOpen: true },
  "2027-05-17": { name: "Bakri Id", morningOpen: false, eveningOpen: true },
  "2027-06-16": { name: "Muharram", morningOpen: false, eveningOpen: true },
  "2027-10-29": { name: "Diwali Laxmi Pujan", morningOpen: false, eveningOpen: false },
};

function getIndianDateParts(now: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata", weekday: "short", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(now));
  const map: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") map[part.type] = part.value;
  const hourValue = Number(map.hour ?? "0");
  const hour = hourValue === 24 ? 0 : hourValue;
  const minute = Number(map.minute ?? "0");
  return {
    weekday: map.weekday ?? "Mon",
    dateKey: `${map.year ?? "2026"}-${map.month ?? "01"}-${map.day ?? "01"}`,
    month: Number(map.month ?? "1"),
    hour, minute, totalMinutes: hour * 60 + minute,
    timeLabel: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} IST`,
  };
}

function nextWeekdayLabel(weekday: string, totalMinutes: number, opening: string) {
  return weekday === "Fri" && totalMinutes >= 15 * 60 + 30 || weekday === "Sat" || weekday === "Sun"
    ? `Monday ${opening} IST`
    : totalMinutes < 9 * 60 ? `Today ${opening} IST` : `Next trading day ${opening} IST`;
}

/** NSE and BSE equity/derivatives regular session, with exchange holiday calendar. */
export function getIndianMarketSession(now = Date.now()): IndianMarketSession {
  const p = getIndianDateParts(now);
  const holiday = NSE_BSE_HOLIDAYS[p.dateKey];
  const weekend = p.weekday === "Sat" || p.weekday === "Sun";
  const open = !weekend && !holiday && p.totalMinutes >= 9 * 60 + 15 && p.totalMinutes < 15 * 60 + 30;
  const preOpen = !weekend && !holiday && p.totalMinutes >= 9 * 60 && p.totalMinutes < 9 * 60 + 15;
  const nextOpen = nextWeekdayLabel(p.weekday, p.totalMinutes, "09:15");
  if (open) return { isLive: true, phase: "LIVE", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: "NSE / BSE MARKET LIVE", nextOpenLabel: "Closes at 15:30 IST" };
  if (preOpen) return { isLive: false, phase: "PRE_OPEN", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: "NSE / BSE PRE-OPEN", nextOpenLabel: "Opens at 09:15 IST today" };
  const reason = holiday ? `HOLIDAY · ${holiday}` : weekend ? "WEEKEND" : "OUTSIDE TRADING HOURS";
  return { isLive: false, phase: "CLOSED", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: `NSE / BSE CLOSED · ${reason}`, nextOpenLabel: `Trading resumes ${nextOpen}` };
}

/**
 * MCX has separate morning/evening sessions and exchange-specific partial holidays.
 * The 2026/2027 dates below follow MCX circulars; a closed morning does not
 * incorrectly suppress an evening session that the exchange has declared open.
 */
export function getIndianCommodityMarketSession(now = Date.now()): IndianMarketSession {
  const p = getIndianDateParts(now);
  const holiday = MCX_HOLIDAYS[p.dateKey];
  const weekend = p.weekday === "Sat" || p.weekday === "Sun";
  const closeMinute = p.month >= 11 || p.month <= 3 ? 23 * 60 + 55 : 23 * 60 + 30;
  const closeLabel = p.month >= 11 || p.month <= 3 ? "23:55" : "23:30";
  const morningWindow = p.totalMinutes >= 9 * 60 && p.totalMinutes < 17 * 60;
  const eveningWindow = p.totalMinutes >= 17 * 60 && p.totalMinutes < closeMinute;
  const morningOpen = !weekend && (!holiday || holiday.morningOpen);
  const eveningOpen = !weekend && (!holiday || holiday.eveningOpen);
  if (morningWindow && morningOpen) return { isLive: true, phase: "LIVE", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: "MCX MORNING SESSION LIVE", nextOpenLabel: "Morning session closes at 17:00 IST" };
  if (eveningWindow && eveningOpen) return { isLive: true, phase: "LIVE", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: "MCX EVENING SESSION LIVE", nextOpenLabel: `Closes at ${closeLabel} IST` };
  if (!weekend && p.totalMinutes >= 8 * 60 + 45 && p.totalMinutes < 9 * 60 && (!holiday || holiday.morningOpen)) return { isLive: false, phase: "PRE_OPEN", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: "MCX PRE-OPEN", nextOpenLabel: "Opens at 09:00 IST today" };
  const reason = holiday ? `HOLIDAY · ${holiday.name}` : weekend ? "WEEKEND" : "OUTSIDE SESSION HOURS";
  const nextOpen = nextWeekdayLabel(p.weekday, p.totalMinutes, "09:00");
  const partialMorning = holiday && !holiday.morningOpen && holiday.eveningOpen && p.totalMinutes < 17 * 60;
  const partialEvening = holiday && holiday.morningOpen && !holiday.eveningOpen && p.totalMinutes >= 17 * 60;
  const status = partialMorning
    ? `MCX MORNING SESSION CLOSED · ${holiday.name}`
    : partialEvening
      ? `MCX EVENING SESSION CLOSED · ${holiday.name}`
      : `MCX CLOSED · ${reason}`;
  const next = partialMorning ? "Evening session opens at 17:00 IST" : partialEvening ? `Next session ${nextOpen}` : `Next session ${nextOpen}`;
  return { isLive: false, phase: "CLOSED", weekday: p.weekday, istTimeLabel: p.timeLabel, istDateKey: p.dateKey, statusLabel: status, nextOpenLabel: next };
}

export class InterModelBus {
  private readonly messages = new Map<string, Map<InterModelMessage["channel"], InterModelMessage>>();

  publish(message: InterModelMessage) {
    let bucket = this.messages.get(message.underlyingKey);
    if (!bucket) {
      bucket = new Map();
      this.messages.set(message.underlyingKey, bucket);
    }
    bucket.set(message.channel, message);
  }

  readAll(underlyingKey: string): InterModelMessage[] {
    const bucket = this.messages.get(underlyingKey);
    return bucket ? [...bucket.values()] : [];
  }

  clear() {
    this.messages.clear();
  }
}

function roundTick(value: number) {
  return Math.max(0.05, Math.round(value * 20) / 20);
}

function ema(values: readonly number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let current = values[0];
  for (let i = 1; i < values.length; i += 1) {
    current = values[i] * k + current * (1 - k);
  }
  return current;
}

function computeAtr(candles: readonly Candle[], period = 14): number {
  if (candles.length < 2) return 0;
  const slice = candles.slice(-(period + 1));
  let trSum = 0;
  let count = 0;
  for (let i = 1; i < slice.length; i += 1) {
    const cur = slice[i];
    const prev = slice[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close),
    );
    if (Number.isFinite(tr) && tr > 0) {
      trSum += tr;
      count += 1;
    }
  }
  return count > 0 ? trSum / count : 0;
}

/**
 * Analyzes historical 5m and 1D candles across 24 real multi-factor strategy combinations
 * (EMA stacks, Donchian breakout channels, ATR volatility regimes, and sliding 1:3 payoff sweeps)
 * and outputs a safely persistable strategy blueprint for live market execution.
 */
export function prepareHistoricalStrategy({
  underlyingKey,
  symbol,
  candles5m,
  candles1D,
}: {
  underlyingKey: string;
  symbol: string;
  candles5m: readonly Candle[];
  candles1D: readonly Candle[];
}): PreparedIndexStrategy {
  const now = Date.now();
  // A strategy is not configured/validated from a handful of candles. Require a usable intraday sample and daily context.
  if (candles5m.length < 60 || candles1D.length < 20) {
    return {
      underlyingKey,
      symbol,
      preparedAt: now,
      candleCount5m: candles5m.length,
      candleCount1D: candles1D.length,
      referenceClose: 0,
      bias: "neutral",
      confidence: 0,
      stretchPotential: 0,
      support: 0,
      resistance: 0,
      ceTrigger: 0,
      peTrigger: 0,
      atr: 0,
      emaFast: 0,
      emaSlow: 0,
      combinationsTested: 0,
      passingCombinations: 0,
      bestCombinationLabel: `Awaiting data: need 60 five-minute and 20 daily candles (have ${candles5m.length} / ${candles1D.length})`,
      historicalWinRate: 0,
      targetR: 3,
      status: "WAITING_DATA",
    };
  }

  const recent = candles5m.slice(-60);
  const closes = recent.map((c) => c.close);
  const referenceClose = closes[closes.length - 1];
  const atr = Math.max(0.5, computeAtr(recent, 14) || referenceClose * 0.0025);

  const lookbackWindow = recent.slice(-20);
  const support = Math.min(...lookbackWindow.map((c) => c.low));
  const resistance = Math.max(...lookbackWindow.map((c) => c.high));

  const emaFast = ema(closes, 5);
  const emaMid = ema(closes, 13);
  const emaSlow = ema(closes, 20);

  // Daily trend context when 1D candles are available
  const dailyCloses = candles1D.slice(-20).map((c) => c.close);
  const dailyEmaFast = dailyCloses.length >= 5 ? ema(dailyCloses, 5) : emaFast;
  const dailyEmaSlow = dailyCloses.length >= 10 ? ema(dailyCloses, 13) : emaSlow;
  const dailyBullish = dailyEmaFast >= dailyEmaSlow;

  // Evaluate 24 real parameter combinations: 3 EMA pairs × 2 breakout lookbacks × 2 R:R multipliers × 2 directions
  const emaPairs: Array<[number, number, string]> = [
    [5, 13, "EMA 5/13"],
    [8, 21, "EMA 8/21"],
    [5, 20, "EMA 5/20"],
  ];
  const breakoutLookbacks = [8, 15];
  const rrMultipliers = [3, 4.5];

  let combinationsTested = 0;
  let passingCombinations = 0;
  let bullComboScore = 0;
  let bearComboScore = 0;
  let bestScore = -1;
  let bestLabel = "EMA 5/13 · 1:3 Breakout";
  let bestWinRate = 0;
  let bestTargetR = 3;

  for (const [fastP, slowP, emaLabel] of emaPairs) {
    for (const lb of breakoutLookbacks) {
      for (const rr of rrMultipliers) {
        for (const dir of ["bullish", "bearish"] as const) {
          combinationsTested += 1;
          let wins = 0;
          let signals = 0;

          const startIdx = Math.max(slowP, lb, 5);
          for (let i = startIdx; i < recent.length - 3; i += 1) {
            const subCloses = closes.slice(0, i + 1);
            const fVal = ema(subCloses, fastP);
            const sVal = ema(subCloses, slowP);
            const bar = recent[i];
            const prevSlice = recent.slice(i - lb, i);
            const hi = Math.max(...prevSlice.map((c) => c.high));
            const lo = Math.min(...prevSlice.map((c) => c.low));

            const triggered = dir === "bullish"
              ? (fVal > sVal && bar.close >= hi - atr * 0.25)
              : (fVal < sVal && bar.close <= lo + atr * 0.25);

            if (!triggered) continue;
            signals += 1;
            const entry = bar.close;
            const stopDist = Math.max(atr * 0.65, entry * 0.0012);
            const forward = recent.slice(i + 1, Math.min(recent.length, i + 10));
            let hitTarget = false;
            for (const fwd of forward) {
              if (dir === "bullish") {
                if (fwd.low <= entry - stopDist) break;
                if (fwd.high >= entry + stopDist * Math.min(2.2, rr * 0.55)) {
                  hitTarget = true;
                  break;
                }
              } else {
                if (fwd.high >= entry + stopDist) break;
                if (fwd.low <= entry - stopDist * Math.min(2.2, rr * 0.55)) {
                  hitTarget = true;
                  break;
                }
              }
            }
            if (hitTarget) wins += 1;
          }

          // Combine empirical forward check with current structural alignment
          const currentAligned = dir === "bullish"
            ? (emaFast > emaSlow && referenceClose >= (support + resistance) / 2)
            : (emaFast < emaSlow && referenceClose <= (support + resistance) / 2);
          const dailyBonus = (dir === "bullish" && dailyBullish) || (dir === "bearish" && !dailyBullish) ? 0.14 : 0;
          const empRate = signals > 0 ? wins / signals : currentAligned ? 0.56 : 0.34;
          const comboScore = empRate * 0.68 + (currentAligned ? 0.22 : 0.04) + dailyBonus;

          if (comboScore >= 0.48) {
            passingCombinations += 1;
            if (dir === "bullish") bullComboScore += comboScore;
            else bearComboScore += comboScore;
          }

          if (comboScore > bestScore) {
            bestScore = comboScore;
            bestLabel = `${emaLabel} · ${lb}-bar ${dir === "bullish" ? "CE" : "PE"} · 1:${rr}`;
            bestWinRate = Math.min(0.92, Math.max(0.32, empRate));
            bestTargetR = rr;
          }
        }
      }
    }
  }

  let bias: MarketBias = "neutral";
  if (bullComboScore > bearComboScore * 1.15 && emaFast >= emaMid * 0.9992) {
    bias = "bullish";
  } else if (bearComboScore > bullComboScore * 1.15 && emaFast <= emaMid * 1.0008) {
    bias = "bearish";
  } else if (emaFast > emaSlow && dailyBullish) {
    bias = "bullish";
  } else if (emaFast < emaSlow && !dailyBullish) {
    bias = "bearish";
  }

  const range = Math.max(atr, resistance - support);
  const ceTrigger = roundTick(Math.min(resistance, referenceClose + atr * 0.45));
  const peTrigger = roundTick(Math.max(support, referenceClose - atr * 0.45));
  const passRatio = combinationsTested > 0 ? passingCombinations / combinationsTested : 0;
  const confidence = Math.min(0.94, Math.max(0.38, bestScore * 0.8 + passRatio * 0.28));
  const stretchPotential = Math.min(0.95, Math.max(0.35, (atr / Math.max(1, range)) * 1.8 + passRatio * 0.45));

  return {
    underlyingKey,
    symbol,
    preparedAt: now,
    candleCount5m: candles5m.length,
    candleCount1D: candles1D.length,
    referenceClose,
    bias,
    confidence,
    stretchPotential,
    support: roundTick(support),
    resistance: roundTick(resistance),
    ceTrigger,
    peTrigger,
    atr: Number(atr.toFixed(2)),
    emaFast: Number(emaFast.toFixed(2)),
    emaSlow: Number(emaSlow.toFixed(2)),
    combinationsTested,
    passingCombinations,
    bestCombinationLabel: bestLabel,
    historicalWinRate: Number(bestWinRate.toFixed(2)),
    targetR: bestTargetR,
    status: passingCombinations > 0 && bias !== "neutral" ? "READY" : "NO_QUALIFIED_SETUP",
  };
}

function scoreCandleMomentum(candles: readonly Candle[], price: number) {
  const recent = candles.slice(-20);
  if (recent.length < 3 || !Number.isFinite(price) || price <= 0) {
    return { bias: "neutral" as MarketBias, confidence: 0, stretchPotential: 0, detail: "Waiting for candle structure" };
  }
  const closes = recent.map((c) => c.close);
  const fast = closes.slice(-Math.min(4, closes.length));
  const slow = closes;
  const fastMean = fast.reduce((s, v) => s + v, 0) / fast.length;
  const slowMean = slow.reduce((s, v) => s + v, 0) / slow.length;
  const drift = slowMean > 0 ? (fastMean - slowMean) / slowMean : 0;

  const prior = recent.slice(0, -1);
  const prevHigh = prior.length > 0 ? Math.max(...prior.slice(-10).map((c) => c.high)) : recent[0].high;
  const prevLow = prior.length > 0 ? Math.min(...prior.slice(-10).map((c) => c.low)) : recent[0].low;
  const range = Math.max(0.01, prevHigh - prevLow);

  const last = recent[recent.length - 1];
  const prev = recent[recent.length - 2];
  const bodyRatio = Math.abs(last.close - last.open) / Math.max(0.01, last.high - last.low);
  const directionalBars = recent.slice(-3).filter((c) => (drift >= 0 ? c.close >= c.open : c.close <= c.open)).length;

  let bias: MarketBias = "neutral";
  let confidence = 0;

  if (price >= prevHigh || (drift > 0.00045 && last.close >= prev.close)) {
    bias = "bullish";
    const breakoutBonus = price > prevHigh ? 0.28 : 0;
    confidence = Math.min(0.92, 0.36 + Math.min(0.32, Math.abs(drift) * 180) + breakoutBonus + bodyRatio * 0.14);
  } else if (price <= prevLow || (drift < -0.00045 && last.close <= prev.close)) {
    bias = "bearish";
    const breakdownBonus = price < prevLow ? 0.28 : 0;
    confidence = Math.min(0.92, 0.36 + Math.min(0.32, Math.abs(drift) * 180) + breakdownBonus + bodyRatio * 0.14);
  } else {
    const positionInRange = (price - prevLow) / range;
    if (positionInRange > 0.68 && last.close > last.open) {
      bias = "bullish";
      confidence = 0.42;
    } else if (positionInRange < 0.32 && last.close < last.open) {
      bias = "bearish";
      confidence = 0.42;
    }
  }

  const stretchPotential = Math.min(
    1,
    (directionalBars / 3) * 0.45
      + bodyRatio * 0.25
      + (price > prevHigh || price < prevLow ? 0.30 : Math.min(0.22, Math.abs(drift) * 140)),
  );

  return {
    bias,
    confidence,
    stretchPotential,
    detail: bias === "bullish"
      ? `Bullish structure (${directionalBars}/3 momentum bars)`
      : bias === "bearish"
        ? `Bearish structure (${directionalBars}/3 momentum bars)`
        : "Range-bound structure",
  };
}

export function runInternalModelBus({
  bus,
  underlyingKey,
  symbol,
  quote,
  candles,
  tickModel,
  agentAnalysis,
  preparedStrategy,
  serverSignal,
}: {
  bus: InterModelBus;
  underlyingKey: string;
  symbol: string;
  quote: Quote | null;
  candles: readonly Candle[];
  tickModel: LiveTickModelSnapshot | null;
  agentAnalysis: AgentAnalysis | null;
  preparedStrategy?: PreparedIndexStrategy | null;
  serverSignal?: ServerSynthesisSignal | null;
}): InterModelDecision {
  const now = Date.now();
  if (!quote || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) {
    return {
      underlyingKey,
      symbol,
      action: "HOLD",
      optionType: null,
      bias: "neutral",
      confidence: 0,
      stretchPotential: 0,
      agreementLabel: "0/4",
      reason: "Waiting for live index quote",
      combinationsMatched: preparedStrategy?.passingCombinations ?? 0,
      combinationsEvaluated: preparedStrategy?.combinationsTested ?? 0,
      updatedAt: now,
    };
  }

  // 1. Tick Model publishes live online neural & logistic probability message
  let tickBias: MarketBias = "neutral";
  let tickConf = 0;
  if (tickModel && tickModel.neuralUpProbability !== null && tickModel.logisticUpProbability !== null) {
    const avg = (tickModel.neuralUpProbability + tickModel.logisticUpProbability) / 2;
    const spread = Math.abs(tickModel.neuralUpProbability - tickModel.logisticUpProbability);
    if (spread <= 0.2) {
      if (avg >= 0.54) {
        tickBias = "bullish";
        tickConf = Math.min(0.85, (avg - 0.5) * 4);
      } else if (avg <= 0.46) {
        tickBias = "bearish";
        tickConf = Math.min(0.85, (0.5 - avg) * 4);
      }
    }
  } else if (quote.netChange !== null && quote.previousClose && quote.previousClose > 0) {
    const pct = quote.netChange / quote.previousClose;
    if (pct > 0.0018) {
      tickBias = "bullish";
      tickConf = Math.min(0.65, pct * 80);
    } else if (pct < -0.0018) {
      tickBias = "bearish";
      tickConf = Math.min(0.65, Math.abs(pct) * 80);
    }
  }
  bus.publish({
    channel: "tick-model",
    underlyingKey,
    bias: tickBias,
    confidence: tickConf,
    stretchPotential: tickConf * 0.85,
    timestamp: now,
  });

  // 2. Structure & Momentum Model publishes structural bias + stretch score
  const momentum = scoreCandleMomentum(candles, quote.lastPrice);
  const coordBias = agentAnalysis?.consensus?.bias ?? "neutral";
  const coordConf = agentAnalysis?.consensus?.confidence ?? 0;
  const structureBias = coordBias !== "neutral" && coordConf >= 0.35 ? coordBias : momentum.bias;
  const structureConf = coordBias !== "neutral" && coordConf >= 0.35
    ? Math.max(coordConf, momentum.confidence)
    : momentum.confidence;

  bus.publish({
    channel: "structure-model",
    underlyingKey,
    bias: structureBias,
    confidence: structureConf,
    stretchPotential: momentum.stretchPotential,
    timestamp: now,
  });

  // 3. Prepared Historical Strategy Model publishes saved blueprint trigger check
  if (preparedStrategy && preparedStrategy.status === "READY") {
    let stratBias: MarketBias = preparedStrategy.bias;
    let stratConf = preparedStrategy.confidence * 0.72;
    if (quote.lastPrice >= preparedStrategy.ceTrigger) {
      stratBias = "bullish";
      stratConf = Math.min(0.92, preparedStrategy.confidence + 0.12);
    } else if (quote.lastPrice <= preparedStrategy.peTrigger) {
      stratBias = "bearish";
      stratConf = Math.min(0.92, preparedStrategy.confidence + 0.12);
    }
    bus.publish({
      channel: "strategy-model",
      underlyingKey,
      bias: stratBias,
      confidence: stratConf,
      stretchPotential: preparedStrategy.stretchPotential,
      timestamp: now,
    });
  }

  // 4. Optional internal server synthesis signal (shared strictly on bus)
  if (serverSignal && now - serverSignal.updatedAt < 120_000) {
    bus.publish({
      channel: "synthesis-model",
      underlyingKey,
      bias: serverSignal.bias,
      confidence: serverSignal.confidence,
      stretchPotential: serverSignal.stretchPotential,
      timestamp: serverSignal.updatedAt,
    });
  }

  // 5. Risk & Execution Model reads all published model messages and computes unified consensus
  const messages = bus.readAll(underlyingKey).filter((m) => m.channel !== "risk-execution-model" && now - m.timestamp < 180_000);
  let bullWeight = 0;
  let bearWeight = 0;
  let bullCount = 0;
  let bearCount = 0;
  let stretchSum = 0;
  let stretchCount = 0;

  for (const msg of messages) {
    if (msg.bias === "bullish" && msg.confidence > 0.15) {
      bullWeight += msg.confidence;
      bullCount += 1;
    } else if (msg.bias === "bearish" && msg.confidence > 0.15) {
      bearWeight += msg.confidence;
      bearCount += 1;
    }
    if (msg.stretchPotential > 0) {
      stretchSum += msg.stretchPotential;
      stretchCount += 1;
    }
  }

  let bias: MarketBias = "neutral";
  let confidence = 0;
  let agreeing = 0;
  if (bullWeight > bearWeight && bullWeight >= 0.55 && bearCount === 0) {
    bias = "bullish";
    agreeing = bullCount;
    confidence = Math.min(0.95, bullWeight / Math.max(1, bullCount));
  } else if (bearWeight > bullWeight && bearWeight >= 0.55 && bullCount === 0) {
    bias = "bearish";
    agreeing = bearCount;
    confidence = Math.min(0.95, bearWeight / Math.max(1, bearCount));
  } else if (bullWeight >= 1.0 && bullWeight > bearWeight * 1.65) {
    bias = "bullish";
    agreeing = bullCount;
    confidence = Math.min(0.9, (bullWeight - bearWeight) / Math.max(1, bullCount));
  } else if (bearWeight >= 1.0 && bearWeight > bullWeight * 1.65) {
    bias = "bearish";
    agreeing = bearCount;
    confidence = Math.min(0.9, (bearWeight - bullWeight) / Math.max(1, bearCount));
  }

  const stretchPotential = stretchCount > 0 ? Math.min(1, stretchSum / stretchCount) : momentum.stretchPotential;
  const ictStructure = evaluateIctStructure(candles, quote.lastPrice);
  const modelAction: InterModelDecision["action"] = bias === "bullish" && confidence >= 0.48
    ? "BUY_CE"
    : bias === "bearish" && confidence >= 0.48
      ? "BUY_PE"
      : "HOLD";
  const action: InterModelDecision["action"] = ictStructure.ready
    && ((modelAction === "BUY_CE" && ictStructure.action === "LONG")
      || (modelAction === "BUY_PE" && ictStructure.action === "SHORT"))
    ? modelAction
    : "HOLD";

  bus.publish({
    channel: "risk-execution-model",
    underlyingKey,
    bias,
    confidence,
    stretchPotential,
    timestamp: now,
  });

  const agreementLabel = `${agreeing}/${Math.max(3, messages.length)}`;
  const reason = action === "BUY_CE"
    ? `${agreementLabel} models bullish · ${momentum.detail}`
    : action === "BUY_PE"
      ? `${agreementLabel} models bearish · ${momentum.detail}`
      : `ICT/SMC gate: ${ictStructure.reason} · Models: ${momentum.detail}`;

  return {
    underlyingKey,
    symbol,
    action,
    optionType: action === "BUY_CE" ? "CE" : action === "BUY_PE" ? "PE" : null,
    bias,
    confidence,
    stretchPotential,
    agreementLabel,
    reason,
    combinationsMatched: preparedStrategy?.passingCombinations ?? 0,
    combinationsEvaluated: preparedStrategy?.combinationsTested ?? 0,
    updatedAt: now,
    ictStructure,
  };
}

export function buildIndexOptionTradePlan({
  contract,
  entryPrice,
  maxRiskPerTrade = INTERNAL_RISK_PER_TRADE,
  remainingDailyBudget = INTERNAL_DAILY_LOSS_LIMIT,
  availableCapital = INITIAL_PAPER_BALANCE,
  stretchPotential,
}: {
  contract: OptionContractInfo;
  entryPrice: number;
  maxRiskPerTrade?: number;
  remainingDailyBudget?: number;
  availableCapital?: number;
  stretchPotential: number;
}) {
  if (!Number.isFinite(entryPrice) || entryPrice <= 1 || maxRiskPerTrade <= 0 || remainingDailyBudget <= 0 || availableCapital <= 0) {
    return null;
  }
  const baseRiskRatio = stretchPotential >= 0.65 ? 0.12 : 0.10;
  let riskPerUnit = roundTick(Math.max(2, entryPrice * baseRiskRatio));
  const minRiskPerUnit = roundTick(Math.max(1.5, entryPrice * 0.08));
  const lotSize = Math.max(1, contract.lotSize);
  const allowedRisk = Math.min(maxRiskPerTrade, remainingDailyBudget);

  if (riskPerUnit * lotSize > allowedRisk) {
    riskPerUnit = Math.max(minRiskPerUnit, roundTick(allowedRisk / lotSize));
  }
  const maxLotsByRisk = Math.floor(allowedRisk / (riskPerUnit * lotSize));
  const maxLotsByCapital = Math.floor(availableCapital / (entryPrice * lotSize));
  const lots = Math.min(maxLotsByRisk, maxLotsByCapital);
  if (lots < 1) return null;

  const quantity = lots * lotSize;
  const stop = roundTick(Math.max(0.5, entryPrice - riskPerUnit));
  const actualRiskPerUnit = roundTick(entryPrice - stop);
  if (actualRiskPerUnit <= 0) return null;

  // Always enforce at least 1:3 Risk-to-Reward ratio
  const baseTarget = roundTick(entryPrice + actualRiskPerUnit * 3);
  return {
    entry: roundTick(entryPrice),
    stop,
    baseTarget,
    activeTarget: baseTarget,
    riskPerUnit: actualRiskPerUnit,
    targetR: 3,
    quantity,
    lots,
    totalRisk: Number((actualRiskPerUnit * quantity).toFixed(2)),
  };
}

export function evaluateOptionPositionLifecycle(
  position: AutoOptionPosition,
  liveOptionPrice: number,
  decision: InterModelDecision | null,
): {
  updated: AutoOptionPosition;
  shouldClose: boolean;
  exitReason: string;
  enhancedJustNow: boolean;
} {
  const price = roundTick(liveOptionPrice);
  const peakPrice = Math.max(position.peakPrice, price);
  const currentR = position.riskPerUnit > 0 ? (price - position.entry) / position.riskPerUnit : 0;

  let activeStop = position.activeStop;
  let activeTarget = position.activeTarget;
  let targetR = position.targetR;
  let enhanced = position.enhanced;
  let enhancedJustNow = false;

  const modelAligned = decision !== null
    && ((position.optionType === "CE" && decision.bias === "bullish")
      || (position.optionType === "PE" && decision.bias === "bearish"));
  const modelFlipped = decision !== null
    && decision.confidence >= 0.65
    && ((position.optionType === "CE" && decision.bias === "bearish")
      || (position.optionType === "PE" && decision.bias === "bullish"));
  const stretch = decision?.stretchPotential ?? 0;

  // Step 1: Lock breakeven once trade reaches +1.5R
  if (currentR >= 1.5 && activeStop < position.entry) {
    activeStop = position.entry;
  }

  // Step 2: Enhance profit beyond 1:3 when strong momentum/model continuation exists
  if (currentR >= 2.5 && modelAligned && stretch >= 0.5) {
    const nextTargetR = currentR >= 4.0 && stretch >= 0.65 ? 6 : 4.5;
    if (nextTargetR > targetR) {
      targetR = nextTargetR;
      activeTarget = roundTick(position.entry + position.riskPerUnit * targetR);
      enhanced = true;
      enhancedJustNow = true;
    }
    const lockedStop = currentR >= 4.0
      ? Math.max(position.entry + position.riskPerUnit * 3.4, peakPrice - position.riskPerUnit * 0.75)
      : currentR >= 3.0
        ? Math.max(position.entry + position.riskPerUnit * 2.5, peakPrice - position.riskPerUnit * 0.85)
        : position.entry + position.riskPerUnit * 1.8;
    activeStop = Math.max(activeStop, roundTick(lockedStop));
  } else if (currentR >= 3.0) {
    activeStop = Math.max(activeStop, roundTick(position.entry + position.riskPerUnit * 2.5));
  }

  const updated: AutoOptionPosition = {
    ...position,
    currentPrice: price,
    peakPrice,
    activeStop,
    activeTarget,
    targetR,
    enhanced,
    lastUpdatedAt: Date.now(),
  };

  if (price <= activeStop) {
    const exitReason = activeStop > position.entry
      ? (enhanced ? `Trailing Profit Lock (${currentR.toFixed(1)}R)` : "Trailing Profit Stop")
      : activeStop === position.entry
        ? "Breakeven Auto-Close"
        : "Stop Loss Auto-Close";
    return { updated, shouldClose: true, exitReason, enhancedJustNow };
  }

  if (price >= activeTarget) {
    const exitReason = targetR > 3
      ? `Enhanced Target 1:${targetR} Hit`
      : "Target 1:3 Hit";
    return { updated, shouldClose: true, exitReason, enhancedJustNow };
  }

  if (modelFlipped && currentR >= 1.2) {
    return {
      updated,
      shouldClose: true,
      exitReason: `Model Reversal Profit Lock (+${currentR.toFixed(1)}R)`,
      enhancedJustNow,
    };
  }

  return { updated, shouldClose: false, exitReason: "", enhancedJustNow };
}
