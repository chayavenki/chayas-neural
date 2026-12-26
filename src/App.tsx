import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GoogleAuthProvider,
  RecaptchaVerifier,
  onIdTokenChanged,
  signInWithPhoneNumber,
  type ConfirmationResult,
  signInWithPopup,
  signOut,
  type Auth,
} from "firebase/auth";
import {
  fmtCompact,
  fmtPrice,
  formatTime,
  type Candle,
  type EngineLoopTelemetry,
  type Instrument,
  type MarketGroup,
  type OptionLeg,
  type OptionStrike,
  type Quote,
  type Timeframe,
} from "./market";
import {
  decideAppUserClient,
  initializeFirebaseAuth,
  listAppUsersClient,
  loadModelStateClient,
  saveModelStateClient,
  type AppUserRecord,
} from "./firebase";
import { LiveTickModels } from "./models/liveTickModels";
import { rankAllOptionContracts } from "./agents/optionSelectionEngine";
import {
  MarketAgentCoordinator,
  type AgentAnalysis,
} from "./agents/marketAnalysisAgents";
import {
  buildIndexOptionTradePlan,
  evaluateOptionPositionLifecycle,
  getIndianMarketSession,
  getIndianCommodityMarketSession,
  INITIAL_PAPER_BALANCE,
  InterModelBus,
  INTERNAL_DAILY_LOSS_LIMIT,
  INTERNAL_RISK_PER_TRADE,
  prepareHistoricalStrategy,
  runInternalModelBus,
  type AutoOptionPosition,
  type ClosedOptionTrade,
  type IndianMarketSession,
  type InterModelDecision,
  type NeuralTelemetryEvent,
  type OptionContractInfo,
  type PreparedIndexStrategy,
  type ServerSynthesisSignal,
} from "./agents/modelOrchestrator";
import { NeuralNetworkCore, type NeuralNetworkCoreProps } from "./components/NeuralNetworkCore";
import { createPaperMarketPosition, getPaperMarketSignal, isPaperContractExpired, updatePaperMarketPosition, type ClosedPaperMarketTrade, type PaperMarketPosition } from "./agents/marketPaperTrading";
import { evaluateIctStructure, PaperTradeStructureLearner } from "./agents/ictStructureEngine";
import { evaluateResearchValidation } from "./agents/researchValidation";

type Page = "home" | "equity" | "stocks" | "commodity" | "admin";
type FeedStatus = "disconnected" | "connecting" | "connected" | "error";

const createEmptyEngineLoop = (): EngineLoopTelemetry => ({
  phase: "WAITING",
  cycleCount: 0,
  lastCycleAt: null,
  universeCount: 0,
  candidateCount: 0,
  lastError: "",
});
type Profile = {
  user_name?: string;
  user_id?: string;
  email?: string;
  broker?: string;
  exchanges?: string[];
  products?: string[];
};
type FundsSegment = {
  available_margin?: number;
  used_margin?: number;
  payin_amount?: number;
  span_margin?: number;
  adhoc_margin?: number;
  notional_cash?: number;
  exposure_margin?: number;
};
type UpstoxFunds = {
  equity?: FundsSegment;
  commodity?: FundsSegment;
};
type UpstoxAccessRequest = {
  eligible: boolean;
  status: "idle" | "pending" | "approved" | "expired" | "error";
  requestedAt?: number;
  authorizationExpiry?: number | null;
  notifierUrl?: string;
  expectedNotifierUrl?: string;
  registeredNotifierUrl?: string | null;
  notifierMismatch?: boolean;
  lastNotifierReceivedAt?: number | null;
  phoneNumber?: string | null;
  error?: string | null;
};
type AppStatus = {
  appReady: boolean;
  authenticated: boolean;
  user?: {
    uid: string;
    email?: string | null;
    displayName?: string | null;
    role?: "admin" | "user";
    phoneNumber?: string | null;
    photoURL?: string | null;
    emailVerified?: boolean;
    authMethod?: string;
    signedInAt?: number | null;
    accountStatus?: string;
    pinConfigured?: boolean;
    expiresAt?: number;
  };
  projectId?: string;
  upstoxConfigured?: boolean;
  upstoxOAuthConfigured?: boolean;
  upstoxRedirectUri?: string;
  currentOriginCallbackUrl?: string;
  upstoxPostbackUrl?: string;
  upstoxNotifierUrl?: string;
  upstoxConnected?: boolean;
  upstoxAccessRequest?: UpstoxAccessRequest;
  profile?: Profile | null;
  profileError?: string;
  funds?: UpstoxFunds | null;
  fundsError?: string;
  error?: string;
};

function getIndiaDateKey(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function fmtInr(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "—";
}
type FeedOhlc = { interval?: string; high?: unknown; low?: unknown; vol?: unknown };
type FeedInstrument = {
  ltpc?: { ltp?: unknown; ltt?: unknown; cp?: unknown };
  fullFeed?: {
    marketFF?: { ltpc?: FeedInstrument["ltpc"]; marketOHLC?: { ohlc?: FeedOhlc[] }; vtt?: unknown; oi?: unknown };
    indexFF?: { ltpc?: FeedInstrument["ltpc"]; marketOHLC?: { ohlc?: FeedOhlc[] } };
  };
};
type PortfolioUpdate = { update_type?: string; status?: string; trading_symbol?: string; order_id?: string; transaction_type?: string; filled_quantity?: number | string; status_message?: string };
type StreamMessage = { type: string; status?: FeedStatus; error?: string; currentTs?: unknown; feeds?: Record<string, FeedInstrument>; update?: PortfolioUpdate };

class ApiError extends Error {
  status: number;
  code?: string;
  setupRequired?: boolean;

  constructor(message: string, status: number, payload?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = typeof payload?.code === "string" ? payload.code : undefined;
    this.setupRequired = payload?.setupRequired === true;
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");
  const result = isJson ? (await response.json().catch(() => ({}))) as Record<string, unknown> : {};
  if (!response.ok) {
    const errorText = typeof result.error === "string" ? result.error : `Request failed (${response.status}).`;
    throw new ApiError(errorText, response.status, result);
  }
  if (!isJson) throw new ApiError(`Unexpected response from server (${response.status}).`, response.status);
  return result as T;
}

function frameBucket(time: number, timeframe: Timeframe) {
  const date = new Date(time);
  if (timeframe === "1M") return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const duration: Record<Exclude<Timeframe, "1M">, number> = {
    "5m": 5 * 60_000,
    "15m": 15 * 60_000,
    "30m": 30 * 60_000,
    "1h": 60 * 60_000,
    "4h": 4 * 60 * 60_000,
    "1D": 24 * 60 * 60_000,
  };
  return Math.floor(time / duration[timeframe as Exclude<Timeframe, "1M">])
    * duration[timeframe as Exclude<Timeframe, "1M">];
}

function feedNumber(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function authErrorMessage(error: unknown) {
  const code = error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "";
  const known: Record<string, string> = {
    "auth/too-many-requests": "Too many attempts. Wait a moment and try again.",
    "auth/popup-blocked": "The Google sign-in popup was blocked. Allow popups for this site and try again.",
    "auth/popup-closed-by-user": "Google sign-in was closed before it finished.",
    "auth/operation-not-allowed": "Enable Google sign-in in Firebase Authentication settings.",
    "auth/unauthorized-domain": "Add this app's hostname to Authorized domains in Firebase Authentication settings.",
  };
  if (known[code]) return known[code];
  return error instanceof Error ? error.message : "Authentication failed. Try again.";
}

function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try { return window.localStorage.getItem("chayas_theme") === "dark" ? "dark" : "light"; }
    catch { return "light"; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { window.localStorage.setItem("chayas_theme", theme); } catch { /* storage may be unavailable */ }
  }, [theme]);
  const [page, setPage] = useState<Page>("equity");
  const [firebaseAuth, setFirebaseAuth] = useState<Auth | null>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [refreshingAccount, setRefreshingAccount] = useState(false);
  const [requestingUpstoxAccess, setRequestingUpstoxAccess] = useState(false);
  const autoPromptedUpstoxRef = useRef(false);
  const [loginError, setLoginError] = useState("");
  const [loginErrorCode, setLoginErrorCode] = useState("");
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signin");
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [phoneConfirmation, setPhoneConfirmation] = useState<ConfirmationResult | null>(null);
  const [phoneAuthMode, setPhoneAuthMode] = useState<"signin" | "register">("signin");
  const [adminCode, setAdminCode] = useState("");
  const [adminCodeConfirm, setAdminCodeConfirm] = useState("");
  const [adminSetupRequired, setAdminSetupRequired] = useState(false);
  const [pendingRequestCount, setPendingRequestCount] = useState(0);
  const [pageError, setPageError] = useState("");
  const [message, setMessage] = useState("");
  const [groupInstruments, setGroupInstruments] = useState<Record<MarketGroup, Instrument[]>>({
    equity: [],
    stocks: [],
    commodity: [],
  });
  const [commodityFutures, setCommodityFutures] = useState<Instrument[]>([]);
  const [commodityFutureQuotes, setCommodityFutureQuotes] = useState<Record<string, Quote>>({});
  const [commodityFuturesLoading, setCommodityFuturesLoading] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [selectedUnderlyingKey, setSelectedUnderlyingKey] = useState("");
  const [selectedCommodityFutureKey, setSelectedCommodityFutureKey] = useState("");
  const timeframe: Timeframe = "5m";
  const [search, setSearch] = useState("");
  const [rankedStockUnderlyingKeys, setRankedStockUnderlyingKeys] = useState<string[]>([]);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [indexQuotes, setIndexQuotes] = useState<Record<string, Quote>>({});
  const [quoteTrails, setQuoteTrails] = useState<Record<string, number[]>>({});
  const [, setModelSnapshot] = useState<unknown>(null);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [selectedCommodityFutureCandles, setSelectedCommodityFutureCandles] = useState<Candle[]>([]);
  const [selectedCommodityFutureAnalysis, setSelectedCommodityFutureAnalysis] = useState<AgentAnalysis | null>(null);
  const [, setHistoryLoading] = useState(false);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>("disconnected");
  const [, setPortfolioFeedStatus] = useState<FeedStatus>("disconnected");
  const [, setLastPortfolioUpdate] = useState<PortfolioUpdate | null>(null);
  const [showChain, setShowChain] = useState(false);
  const [showConnect, setShowConnect] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [pnlTrendSelection, setPnlTrendSelection] = useState<{ group: MarketGroup; instrumentKey: string; symbol: string; name: string } | null>(null);
  const [oauthConnecting, setOauthConnecting] = useState(false);
  const [oauthError, setOauthError] = useState("");
  const oauthPopupRef = useRef<Window | null>(null);
  const oauthPollRef = useRef<number | null>(null);
  const [chainExpiry, setChainExpiry] = useState("");
  const [chainExpiries, setChainExpiries] = useState<string[]>([]);
  const [chainRows, setChainRows] = useState<OptionStrike[]>([]);
  const [chainLoading, setChainLoading] = useState(false);
  const [chainError, setChainError] = useState("");
  const [liveUpstoxTrading, setLiveUpstoxTrading] = useState(false);
  const [liveAlgoExpanded, setLiveAlgoExpanded] = useState(false);
  const [positions, setPositions] = useState<AutoOptionPosition[]>([]);
  const [closedTrades, setClosedTrades] = useState<ClosedOptionTrade[]>([]);
  const [paperMarketPositions, setPaperMarketPositions] = useState<PaperMarketPosition[]>([]);
  const [paperMarketHydratedUid, setPaperMarketHydratedUid] = useState("");
  const [closedPaperMarketTrades, setClosedPaperMarketTrades] = useState<ClosedPaperMarketTrade[]>([]);
  const [marketRealizedPnl, setMarketRealizedPnl] = useState(0);
  const paperMarketPositionsRef = useRef<PaperMarketPosition[]>([]);
  const paperWalletPayloadRef = useRef<Record<string, unknown> | null>(null);
  const paperStructureLearnerRef = useRef(new PaperTradeStructureLearner());
  const paperStructureTrainedIdsRef = useRef(new Set<string>());
  const paperMarketCandleCacheRef = useRef(new Map<string, { candles: Candle[]; loadedAt: number }>());
  const paperMarketOpeningRef = useRef(new Set<string>());
  const paperMarketScanInFlightRef = useRef(false);
  const paperMarketHydratedUidRef = useRef("");
  const paperSessionDateRef = useRef(getIndiaDateKey());
  paperMarketPositionsRef.current = paperMarketPositions;

  // Train only from completed paper trades; replay persisted history once per trade ID.
  useEffect(() => {
    for (const trade of [...closedPaperMarketTrades, ...closedTrades]) {
      if (paperStructureTrainedIdsRef.current.has(trade.id)) continue;
      const features = trade.modelContext?.structureFeatures;
      if (!features || features.length !== 10) continue;
      paperStructureLearnerRef.current.observe(features, trade.pnl);
      paperStructureTrainedIdsRef.current.add(trade.id);
    }
  }, [closedPaperMarketTrades, closedTrades]);
  const [indexDecisions, setIndexDecisions] = useState<Record<string, InterModelDecision>>({});
  const [preparedStrategies, setPreparedStrategies] = useState<Record<string, PreparedIndexStrategy>>({});
  const [, setNeuralEvents] = useState<NeuralTelemetryEvent[]>([]);
  const [marketSession, setMarketSession] = useState<IndianMarketSession>(() => getIndianMarketSession());
  const [commodityMarketSession, setCommodityMarketSession] = useState<IndianMarketSession>(() => getIndianCommodityMarketSession());
  const [candlesLoadedCount, setCandlesLoadedCount] = useState(0);
  const [totalLabeledTicks, setTotalLabeledTicks] = useState(0);
  const [engineLoops, setEngineLoops] = useState<Record<MarketGroup, EngineLoopTelemetry>>({
    equity: createEmptyEngineLoop(),
    stocks: createEmptyEngineLoop(),
    commodity: createEmptyEngineLoop(),
  });
  const [realizedLoss, setRealizedLoss] = useState(0);
  const [realizedPnl, setRealizedPnl] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<number | null>(null);
  const quoteRef = useRef<Quote | null>(null);
  const indexQuoteRef = useRef<Record<string, Quote>>({});
  const candlesRef = useRef<Candle[]>(candles);
  const selectedCommodityFutureCandlesRef = useRef<Candle[]>(selectedCommodityFutureCandles);
  const commodityFutureCandleCacheRef = useRef(new Map<string, Candle[]>());
  const indexCandlesRef = useRef(new Map<string, Candle[]>());
  const indexDailyCandlesRef = useRef(new Map<string, Candle[]>());
  const preparedStrategiesRef = useRef<Record<string, PreparedIndexStrategy>>({});
  preparedStrategiesRef.current = preparedStrategies;
  const standbyLoggedRef = useRef(false);
  const modelBusRef = useRef(new InterModelBus());
  const serverSignalsRef = useRef(new Map<string, ServerSynthesisSignal>());
  const serverSignalFetchAtRef = useRef(new Map<string, number>());
  const openingIndexRef = useRef(new Set<string>());
  const closingPositionRef = useRef(new Set<string>());
  const cooldownUntilRef = useRef(new Map<string, number>());
  const positionsRef = useRef<AutoOptionPosition[]>(positions);
  positionsRef.current = positions;
  const modelSetRef = useRef(new Map<string, LiveTickModels>());
  const agentCoordinatorsRef = useRef(new Map<string, MarketAgentCoordinator>());
  const modelLoadPromisesRef = useRef(new Map<string, Promise<LiveTickModels>>());
  const modelSavedLabelsRef = useRef(new Map<string, number>());
  const modelSaveTimersRef = useRef(new Map<string, number>());
  const modelSavePromisesRef = useRef(new Map<string, Promise<void>>());
  const modelSaveAttemptAtRef = useRef(new Map<string, number>());
  const modelStorageStatusRef = useRef(new Map<string, "loading" | "ready" | "unavailable">());
  const agentAnalysesRef = useRef(new Map<string, AgentAnalysis>());
  const accountUidRef = useRef("");
  const interactiveAuthRef = useRef(false);
  const adminSetupTokenRef = useRef("");
  const recaptchaVerifierRef = useRef<RecaptchaVerifier | null>(null);
  const [, setAgentAnalysis] = useState<AgentAnalysis | null>(null);
  const timeframeRef = useRef(timeframe);
  indexQuoteRef.current = indexQuotes;
  quoteRef.current = quote;
  candlesRef.current = candles;
  selectedCommodityFutureCandlesRef.current = selectedCommodityFutureCandles;
  const currentGroup: MarketGroup = page === "stocks" ? "stocks" : page === "commodity" ? "commodity" : "equity";
  const activeInstruments = groupInstruments[currentGroup];
  const activePaperTradeBuckets = useMemo(() => {
    if (currentGroup === "equity") return [];
    const open = paperMarketPositions.filter((trade) => trade.group === currentGroup);
    const closed = closedPaperMarketTrades.filter((trade) => trade.group === currentGroup);
    const names = [...new Set([...open, ...closed].map((trade) => trade.name || trade.symbol))];
    return names.map((name) => {
      const openTrades = open.filter((trade) => (trade.name || trade.symbol) === name);
      const closedTradesForName = closed.filter((trade) => (trade.name || trade.symbol) === name);
      const openPnl = openTrades.reduce((sum, trade) => sum + (trade.currentPrice - trade.entry) * trade.quantity * (trade.side === "LONG" ? 1 : -1), 0);
      const closedPnl = closedTradesForName.reduce((sum, trade) => sum + trade.pnl, 0);
      return {
        name,
        openCount: openTrades.length,
        closedCount: closedTradesForName.length,
        pnl: Number((openPnl + closedPnl).toFixed(2)),
      };
    });
  }, [currentGroup, paperMarketPositions, closedPaperMarketTrades]);
  const activeIndexTileInstruments = useMemo(
    () => groupInstruments.equity.filter((item) =>
      positions.some((trade) => trade.underlyingKey === item.instrumentKey)
      || closedTrades.some((trade) => trade.underlyingKey === item.instrumentKey || trade.underlyingSymbol === item.symbol),
    ),
    [groupInstruments.equity, positions, closedTrades],
  );
  const displayMarketSession = currentGroup === "commodity" ? commodityMarketSession : marketSession;
  const selectedCommodityFuture = useMemo(
    () => commodityFutures.find((item) => item.instrumentKey === selectedCommodityFutureKey) ?? null,
    [commodityFutures, selectedCommodityFutureKey],
  );
  const activeInstrument = useMemo(
    () => activeInstruments.find((item) => item.instrumentKey === selectedKey) ?? null,
    [activeInstruments, selectedKey],
  );
  const activeUnderlyingOptions = useMemo(() => {
    if (currentGroup === "equity") return [];
    const seen = new Set<string>();
    return activeInstruments.flatMap((item) => {
      const key = item.underlyingKey;
      if (!key || seen.has(key)) return [];
      seen.add(key);
      const symbol = item.underlyingSymbol || item.symbol;
      return [{ ...item, instrumentKey: key, symbol, name: symbol }];
    });
  }, [activeInstruments, currentGroup]);
  const topStockUnderlyingOptions = useMemo(() => {
    if (currentGroup !== "stocks") return activeUnderlyingOptions;
    const ranked = rankedStockUnderlyingKeys
      .map((key) => activeUnderlyingOptions.find((item) => item.instrumentKey === key))
      .filter((item): item is Instrument => Boolean(item));
    const ordered = ranked.length > 0 ? ranked : activeUnderlyingOptions;
    return ordered.slice(0, 5);
  }, [activeUnderlyingOptions, currentGroup, rankedStockUnderlyingKeys]);
  // Option-chain actions must always target a real CE/PE underlying, never an MCX futures contract.
  const activeChainInstrument = currentGroup === "equity"
    ? activeInstrument
    : (currentGroup === "stocks" ? topStockUnderlyingOptions : activeUnderlyingOptions)
      .find((item) => item.instrumentKey === selectedUnderlyingKey)
    ?? null;
  const commodityPnlInstrument = selectedCommodityFuture;
  const activeInstrumentKeyRef = useRef(activeInstrument?.instrumentKey ?? "");
  activeInstrumentKeyRef.current = activeInstrument?.instrumentKey ?? "";
  const [, setModelStorageStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const filteredInstruments = activeInstruments.filter((item) => {
    const option = item.optionType === "CE" || item.optionType === "PE";
    if (!option) return false;
    if (currentGroup === "commodity") return item.segment === "MCX_FO";
    if (currentGroup === "stocks") {
      if (item.segment !== "NSE_FO" && item.segment !== "BSE_FO") return false;
      const underlying = (item.underlyingSymbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      return !["NIFTY", "SENSEX", "BANKNIFTY", "MIDCPNIFTY", "FINNIFTY"].includes(underlying);
    }
    return true;
  });
  const quoteChange = quote?.netChange ?? (
    quote?.previousClose !== null && quote?.previousClose !== undefined
      ? quote.lastPrice - quote.previousClose
      : null
  );
  const changePercent = quote?.previousClose && quoteChange !== null
    ? quoteChange / quote.previousClose * 100
    : null;
  const price = quote?.lastPrice ?? null;
  const optionOiTotals = (side: "call" | "put") => {
    const legs = chainRows.map((row) => row[side]).filter((leg): leg is NonNullable<typeof leg> => leg !== null);
    const changeLegs = legs.filter((leg) => leg.changeInOi !== null);
    const previousOiLegs = legs.filter((leg) => leg.previousOi !== null && leg.previousOi > 0);
    const openInterestLegs = legs.filter((leg) => leg.oi !== null);
    const change = changeLegs.length > 0 ? changeLegs.reduce((total, leg) => total + (leg.changeInOi ?? 0), 0) : null;
    const previous = previousOiLegs.length > 0 ? previousOiLegs.reduce((total, leg) => total + (leg.previousOi ?? 0), 0) : null;
    const openInterest = openInterestLegs.length > 0 ? openInterestLegs.reduce((total, leg) => total + (leg.oi ?? 0), 0) : null;
    const changePct = change !== null && previous !== null && previous > 0 ? change / previous * 100 : null;
    return { change, changePct, openInterest };
  };
  const callOi = optionOiTotals("call");
  const putOi = optionOiTotals("put");
  const callOiChange = callOi.change;
  const putOiChange = putOi.change;
  const callOpenInterest = callOi.openInterest;
  const putOpenInterest = putOi.openInterest;
  const calculatedPutCallRatio = callOpenInterest !== null && putOpenInterest !== null && callOpenInterest > 0
    ? putOpenInterest / callOpenInterest
    : null;
  // Upstox supplies a chain-level PCR on each strike row for some MCX contracts
  // even when individual option-leg OI fields are omitted from the response.
  const providerPutCallRatio = chainRows.find((row) => row.pcr !== null && row.pcr !== undefined
    && Number.isFinite(row.pcr) && row.pcr >= 0)?.pcr ?? null;
  const putCallRatio = calculatedPutCallRatio ?? providerPutCallRatio;
  const commodityOiDataNote = currentGroup === "commodity"
    ? (callOiChange === null && putOiChange === null
      ? "Change in OI unavailable: Upstox did not provide previous OI or an explicit OI-change value for these contracts."
      : "")
    : "";
  const renderOiFlow = (label: string, value: number | null, side: "call" | "put", pct: number | null = null) => (
    <div className="oi-flow-stat">
      <span className="oi-flow-label"><i className={`oi-candle ${side}`} aria-hidden="true" />{label}</span>
      <b>{value === null ? "—" : `${value > 0 ? "+" : ""}${fmtCompact(value)}`}</b>
      <small className="oi-flow-percent">{pct === null ? "Change % —" : `Change ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`}</small>
    </div>
  );
  const openRisk = positions.reduce((total, position) => total + position.risk, 0)
    + paperMarketPositions.reduce((total, position) => total + position.risk, 0);
  const openUnrealizedPnl = positions.reduce((total, pos) => total + (pos.currentPrice - pos.entry) * pos.quantity, 0);
  const marketPaperRealizedPnl = marketRealizedPnl;
  const marketPaperUnrealizedPnl = paperMarketPositions.reduce((total, pos) => total + (pos.currentPrice - pos.entry) * pos.quantity * (pos.side === "LONG" ? 1 : -1), 0);
  const deployedCapital = positions.reduce((total, pos) => total + pos.entry * pos.quantity, 0)
    + paperMarketPositions.reduce((total, pos) => total + pos.entry * pos.quantity * (pos.group === "commodity" ? 0.2 : 1), 0);
  const paperBalance = Number((INITIAL_PAPER_BALANCE + realizedPnl + marketPaperRealizedPnl + openUnrealizedPnl + marketPaperUnrealizedPnl).toFixed(2));
  const totalPaperGain = Number((realizedPnl + marketPaperRealizedPnl + openUnrealizedPnl + marketPaperUnrealizedPnl).toFixed(2));
  const totalPaperGainPct = (totalPaperGain / INITIAL_PAPER_BALANCE) * 100;
  const availablePaperCapital = Math.max(0, Number((INITIAL_PAPER_BALANCE + realizedPnl + marketPaperRealizedPnl - deployedCapital).toFixed(2)));
  const remainingDailyBudget = Math.max(0, INTERNAL_DAILY_LOSS_LIMIT - realizedLoss - openRisk);
  const dailyGatePass = realizedLoss + openRisk <= INTERNAL_DAILY_LOSS_LIMIT;
  const quoteFresh = quote !== null && Date.now() - quote.receivedAt < 60_000;
  const readyStrategyCount = Object.values(preparedStrategies).filter((s) => s.status === "READY").length;
  // Pre-trade and execution gates remain active internally for trade execution; not displayed in UI.
  const preTradeGates = [
    { label: "Indian market live", pass: marketSession.isLive },
    { label: "Historical strategies ready", pass: readyStrategyCount > 0 },
    { label: "Live market feed", pass: feedStatus === "connected" && quoteFresh },
    { label: "Paper risk cap", pass: dailyGatePass && availablePaperCapital > 0 && remainingDailyBudget >= 0 },
    { label: "Upstox live route", pass: Boolean(status?.upstoxConnected && liveUpstoxTrading) },
  ];
  void preTradeGates;

  const pushNeuralEvent = useCallback((event: Omit<NeuralTelemetryEvent, "id" | "timestamp">) => {
    const now = Date.now();
    setNeuralEvents((current) => {
      if (current[0] && current[0].tag === event.tag && current[0].symbol === event.symbol && current[0].headline === event.headline && now - current[0].timestamp < 15_000) {
        return current;
      }
      const next: NeuralTelemetryEvent = {
        ...event,
        id: `${event.tag}-${event.symbol}-${now}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: now,
      };
      return [next, ...current].slice(0, 20);
    });
  }, []);

  const loadTickModel = useCallback((instrumentKey: string) => {
    const existing = modelSetRef.current.get(instrumentKey);
    if (existing) return Promise.resolve(existing);
    const pending = modelLoadPromisesRef.current.get(instrumentKey);
    if (pending) return pending;
    modelStorageStatusRef.current.set(instrumentKey, "loading");
    const loading = loadModelStateClient(instrumentKey)
      .then((state) => {
        const model = new LiveTickModels(instrumentKey);
        if (state !== null) model.restoreState(state);
        modelSetRef.current.set(instrumentKey, model);
        modelSavedLabelsRef.current.set(instrumentKey, model.snapshot().labeledSamples);
        modelStorageStatusRef.current.set(instrumentKey, "ready");
        if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("ready");
        return model;
      })
      .catch((error: unknown) => {
        const model = new LiveTickModels(instrumentKey);
        modelSetRef.current.set(instrumentKey, model);
        modelSavedLabelsRef.current.set(instrumentKey, 0);
        modelStorageStatusRef.current.set(instrumentKey, "unavailable");
        if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("unavailable");
        setPageError(`Could not load this instrument's saved model state. Starting a fresh session; persistence is unavailable. ${error instanceof Error ? error.message : ""}`.trim());
        return model;
      });
    modelLoadPromisesRef.current.set(instrumentKey, loading);
    return loading;
  }, []);

  const saveTickModel = useCallback(async (instrumentKey: string, model: LiveTickModels) => {
    const pending = modelSavePromisesRef.current.get(instrumentKey);
    if (pending) await pending;
    const state = model.exportState();
    const write = saveModelStateClient(instrumentKey, state).then(() => {
      modelSavedLabelsRef.current.set(instrumentKey, state.labeledSamples);
      modelStorageStatusRef.current.set(instrumentKey, "ready");
      modelSaveAttemptAtRef.current.delete(instrumentKey);
      if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("ready");
    });
    modelSavePromisesRef.current.set(instrumentKey, write);
    try {
      await write;
    } finally {
      if (modelSavePromisesRef.current.get(instrumentKey) === write) {
        modelSavePromisesRef.current.delete(instrumentKey);
      }
    }
  }, []);

  const scheduleModelSave = useCallback((instrumentKey: string, model: LiveTickModels) => {
    const snapshot = model.snapshot();
    const savedLabels = modelSavedLabelsRef.current.get(instrumentKey) ?? 0;
    const lastAttempt = modelSaveAttemptAtRef.current.get(instrumentKey) ?? 0;
    if (snapshot.labeledSamples - savedLabels < 25
      || modelSaveTimersRef.current.has(instrumentKey)
      || modelSavePromisesRef.current.has(instrumentKey)
      || Date.now() - lastAttempt < 60_000) return;
    const timer = window.setTimeout(() => {
      modelSaveTimersRef.current.delete(instrumentKey);
      modelSaveAttemptAtRef.current.set(instrumentKey, Date.now());
      void saveTickModel(instrumentKey, model).catch((error: unknown) => {
          modelStorageStatusRef.current.set(instrumentKey, "unavailable");
          if (activeInstrumentKeyRef.current === instrumentKey) setModelStorageStatus("unavailable");
          setPageError(`Could not save trained model data to Firestore. ${error instanceof Error ? error.message : "Check database configuration."}`);
        });
    }, 3_000);
    modelSaveTimersRef.current.set(instrumentKey, timer);
  }, [saveTickModel]);

  const flushModelCheckpoints = useCallback(async () => {
    for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
    modelSaveTimersRef.current.clear();
    await Promise.all([...modelSetRef.current.entries()].map(async ([instrumentKey, model]) => {
      try {
        await saveTickModel(instrumentKey, model);
      } catch (error) {
        setPageError(`Could not persist ${instrumentKey} model state before account change. ${error instanceof Error ? error.message : ""}`.trim());
      }
    }));
  }, [saveTickModel]);

  const clearAccountState = useCallback(() => {
    socketRef.current?.close();
    socketRef.current = null;
    for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
    modelSaveTimersRef.current.clear();
    modelSavePromisesRef.current.clear();
    modelSaveAttemptAtRef.current.clear();
    modelSetRef.current.clear();
    modelLoadPromisesRef.current.clear();
    modelSavedLabelsRef.current.clear();
    modelStorageStatusRef.current.clear();
    agentCoordinatorsRef.current.clear();
    agentAnalysesRef.current.clear();
    modelBusRef.current.clear();
    indexCandlesRef.current.clear();
    indexDailyCandlesRef.current.clear();
    preparedStrategiesRef.current = {};
    standbyLoggedRef.current = false;
    serverSignalsRef.current.clear();
    serverSignalFetchAtRef.current.clear();
    openingIndexRef.current.clear();
    closingPositionRef.current.clear();
    cooldownUntilRef.current.clear();
    paperMarketPositionsRef.current = [];
    paperMarketCandleCacheRef.current.clear();
    paperMarketOpeningRef.current.clear();
    paperMarketScanInFlightRef.current = false;
    paperMarketHydratedUidRef.current = "";
    setPaperMarketHydratedUid("");
    setPaperMarketPositions([]);
    setClosedPaperMarketTrades([]);
    quoteRef.current = null;
    indexQuoteRef.current = {};
    setQuote(null);
    setIndexQuotes({});
    setQuoteTrails({});
    setRankedStockUnderlyingKeys([]);
    setCandles([]);
    setPositions([]);
    setClosedTrades([]);
    setIndexDecisions({});
    setPreparedStrategies({});
    setNeuralEvents([]);
    setCandlesLoadedCount(0);
    setTotalLabeledTicks(0);
    setEngineLoops({ equity: createEmptyEngineLoop(), stocks: createEmptyEngineLoop(), commodity: createEmptyEngineLoop() });
    setRealizedLoss(0);
    setRealizedPnl(0);
    setLiveUpstoxTrading(false);
    setModelSnapshot(null);
    setAgentAnalysis(null);
    setModelStorageStatus("loading");
    setFeedStatus("disconnected");
    setStatus({ appReady: true, authenticated: false });
    autoPromptedUpstoxRef.current = false;
  }, []);

  const refreshStatus = useCallback(async (forceRefresh = false, autoRequest = false) => {
    if (forceRefresh) setRefreshingAccount(true);
    setStatusLoading(true);
    try {
      const params = new URLSearchParams();
      if (forceRefresh) params.set("refresh", "1");
      if (autoRequest) params.set("autoRequest", "1");
      const query = params.toString();
      const current = await api<AppStatus>(query ? `/api/status?${query}` : "/api/status");
      setStatus(current);
      setPageError("");
      if (current.upstoxConnected) {
        try {
          const liveSettings = await api<{ enabled: boolean }>("/api/upstox/live-trading");
          setLiveUpstoxTrading(liveSettings.enabled === true);
        } catch {
          setLiveUpstoxTrading(false);
        }
      } else {
        setLiveUpstoxTrading(false);
      }
      if (current.authenticated && !current.upstoxConnected && current.upstoxAccessRequest?.status === "pending" && !autoPromptedUpstoxRef.current) {
        autoPromptedUpstoxRef.current = true;
        setMessage("Upstox approval notification requested. Approve it in the Upstox app or WhatsApp; Chayas will connect automatically.");
      }
      return current;
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Could not load server status.");
      return null;
    } finally {
      setStatusLoading(false);
      if (forceRefresh) setRefreshingAccount(false);
    }
  }, []);

  const requestUpstoxAccess = useCallback(async () => {
    setRequestingUpstoxAccess(true);
    setOauthError("");
    setPageError("");
    try {
      const result = await api<{ connected?: boolean; message?: string }>("/api/auth/upstox/request-access", {
        method: "POST",
      });
      if (result.message) setMessage(result.message);
      await refreshStatus(true, false);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : "Could not request Upstox access.";
      setOauthError(errMsg);
      setPageError(errMsg);
      await refreshStatus(false, false);
    } finally {
      setRequestingUpstoxAccess(false);
    }
  }, [refreshStatus]);

  const stopOAuthPopupWatch = useCallback(() => {
    if (oauthPollRef.current !== null) {
      window.clearInterval(oauthPollRef.current);
      oauthPollRef.current = null;
    }
    oauthPopupRef.current = null;
    setOauthConnecting(false);
  }, []);

  const connectUpstoxOAuth = useCallback(async () => {
    setOauthConnecting(true);
    setOauthError("");
    setPageError("");
    if (oauthPollRef.current !== null) {
      window.clearInterval(oauthPollRef.current);
      oauthPollRef.current = null;
    }
    try {
      const { url } = await api<{ url: string; redirectUri?: string }>("/api/auth/upstox/url");
      const popup = window.open(url, "upstox_oauth_popup", "width=600,height=740");
      if (!popup) {
        setOauthConnecting(false);
        setOauthError("Popup was blocked by your browser. Allow popups for this site and click Sign in with Upstox OAuth again.");
        return;
      }
      oauthPopupRef.current = popup;
      try {
        popup.focus();
      } catch {
        // Ignore cross-origin focus restrictions
      }
      oauthPollRef.current = window.setInterval(() => {
        if (!oauthPopupRef.current || oauthPopupRef.current.closed) {
          stopOAuthPopupWatch();
          void refreshStatus(true, false).then((next) => {
            if (next?.upstoxConnected) {
              setMessage("Upstox connected. Loading account and market data.");
              setShowConnect(false);
            }
          });
        }
      }, 500);
    } catch (error) {
      stopOAuthPopupWatch();
      const errMsg = error instanceof Error ? error.message : "Could not start Upstox OAuth sign-in.";
      setOauthError(errMsg);
      setPageError(errMsg);
    }
  }, [refreshStatus, stopOAuthPopupWatch]);

  useEffect(() => {
    const handleOAuthMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (oauthPopupRef.current && event.source && event.source !== oauthPopupRef.current) return;
      const payload = event.data as { type?: string; error?: string } | null;
      if (!payload || typeof payload !== "object") return;
      if (payload.type === "UPSTOX_OAUTH_SUCCESS") {
        stopOAuthPopupWatch();
        setOauthError("");
        setMessage("Upstox connected. Loading account and market data.");
        setShowConnect(false);
        void refreshStatus(true, false);
      } else if (payload.type === "UPSTOX_OAUTH_ERROR") {
        stopOAuthPopupWatch();
        const detail = typeof payload.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : "Upstox authorization was cancelled or failed. Try connecting again.";
        setOauthError(detail);
        setMessage(detail);
      }
    };
    window.addEventListener("message", handleOAuthMessage);
    return () => {
      window.removeEventListener("message", handleOAuthMessage);
      if (oauthPollRef.current !== null) {
        window.clearInterval(oauthPollRef.current);
        oauthPollRef.current = null;
      }
    };
  }, [refreshStatus, stopOAuthPopupWatch]);

  useEffect(() => {
    void refreshStatus(false, true);
    const query = new URLSearchParams(window.location.search);
    if (query.has("connected")) setMessage("Upstox connected. Loading account and market data.");
    if (query.has("connection_error")) setMessage("Upstox authorization was cancelled or failed. Try connecting again.");
    if (query.has("connected") || query.has("connection_error")) {
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [refreshStatus]);

  useEffect(() => {
    if (!status?.authenticated || status.upstoxConnected || status.upstoxAccessRequest?.status !== "pending") return;
    let stopped = false;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (stopped || document.hidden) return;
      if (Date.now() - startedAt > 5 * 60 * 1000) {
        window.clearInterval(timer);
        return;
      }
      void api<AppStatus>("/api/status").then((next) => {
        if (stopped) return;
        setStatus(next);
        if (next.upstoxConnected) {
          setMessage("Upstox connected automatically after PIN approval.");
          setShowConnect(false);
        }
      }).catch(() => {
        // Ignore transient poll errors while waiting for webhook delivery
      });
    }, 4_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [status?.authenticated, status?.upstoxConnected, status?.upstoxAccessRequest?.status]);

  useEffect(() => {
    let disposed = false;
    void initializeFirebaseAuth()
      .then((auth) => {
        if (!disposed) setFirebaseAuth(auth);
      })
      .catch((error: unknown) => {
        if (!disposed) setPageError(error instanceof Error ? error.message : "Could not load authentication configuration.");
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    if (!firebaseAuth) return;
    const unsubscribe = onIdTokenChanged(firebaseAuth, async (user) => {
      if (interactiveAuthRef.current) return;
      try {
        if (!user) {
          if (accountUidRef.current) {
            await flushModelCheckpoints();
            accountUidRef.current = "";
            clearAccountState();
            await api("/api/logout", { method: "POST" }).catch(() => undefined);
          }
          return;
        }
        const current = await refreshStatus();
        if (current?.authenticated && current.user?.uid === user.uid) {
          accountUidRef.current = user.uid;
        } else if (current && (!current.authenticated || current.user?.uid !== user.uid)) {
          // Only sign out after a successful status response confirms that this
          // Firebase user has no matching app session. A network/server failure
          // returns null and must not be treated as an authentication failure.
          if (accountUidRef.current) {
            await flushModelCheckpoints();
            accountUidRef.current = "";
            clearAccountState();
          }
          await signOut(firebaseAuth).catch(() => undefined);
        }
      } catch {
        // Ignore transient token sync errors
      }
    });
    return unsubscribe;
  }, [clearAccountState, firebaseAuth, flushModelCheckpoints, refreshStatus]);

  useEffect(() => {
    if (!status?.authenticated || status.user?.role !== "admin") {
      setPendingRequestCount(0);
      return;
    }
    let cancelled = false;
    void listAppUsersClient()
      .then((users) => {
        if (!cancelled) {
          setPendingRequestCount(users.filter((item) => item.status === "pending").length);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [status?.authenticated, status?.user?.role]);

  useEffect(() => {
    const expiresAt = status?.authenticated ? status.user?.expiresAt : undefined;
    if (!expiresAt) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        await api("/api/logout", { method: "POST" }).catch(() => undefined);
        accountUidRef.current = "";
        adminSetupTokenRef.current = "";
        clearAccountState();
        if (firebaseAuth) await signOut(firebaseAuth).catch(() => undefined);
        setLoginError("");
        setLoginErrorCode("");
        setAuthNotice("Your session expired. Sign in again with Google.");
        setStatus({ appReady: true, authenticated: false });
      })();
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [clearAccountState, firebaseAuth, status?.authenticated, status?.user?.expiresAt]);

  useEffect(() => {
    timeframeRef.current = timeframe;
  }, [timeframe]);

  // Live Indian market hours ticker (re-evaluates every 15s for 09:15–15:30 IST transition)
  useEffect(() => {
    const syncSession = () => {
      setMarketSession(getIndianMarketSession());
      setCommodityMarketSession(getIndianCommodityMarketSession());
    };
    syncSession();
    const timer = window.setInterval(syncSession, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Restore paper positions and history from the server-owned per-user Firestore wallet.
  // Browser storage is used only as a one-time migration fallback for existing accounts.
  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid) {
      paperMarketHydratedUidRef.current = "";
      paperWalletPayloadRef.current = null;
      setPaperMarketHydratedUid("");
      return;
    }
    if (paperMarketHydratedUidRef.current === uid) return;
    let cancelled = false;
    paperMarketHydratedUidRef.current = "";
    paperWalletPayloadRef.current = null;
    paperMarketPositionsRef.current = [];
    setPaperMarketPositions([]);
    setPositions([]);
    setClosedTrades([]);
    setClosedPaperMarketTrades([]);
    void (async () => {
      let restoredFromServer = false;
      try {
        const result = await api<{
          state: {
            positions?: AutoOptionPosition[];
            closedTrades?: ClosedOptionTrade[];
            marketPositions?: PaperMarketPosition[];
            marketClosedTrades?: ClosedPaperMarketTrade[];
            marketRealizedPnl?: number;
            realizedPnl?: number;
            realizedLoss?: number;
            clientSavedAt?: number;
          } | null;
          sessionDate: string;
        }>("/api/paper-trading/state");
        if (cancelled) return;
        if (result.state) {
          const wallet = result.state;
          // A refresh can happen before the debounced Firestore write completes.
          // Prefer a newer browser snapshot, but only when its timestamp is newer
          // than the last snapshot acknowledged by the server.
          let localMarketWallet: { positions?: PaperMarketPosition[]; closedTrades?: ClosedPaperMarketTrade[]; realizedPnl?: number; savedAt?: number } = {};
          let localIndexWallet: { positions?: AutoOptionPosition[]; closedTrades?: ClosedOptionTrade[]; realizedPnl?: number; realizedLoss?: number; savedAt?: number } = {};
          try {
            const marketRaw = window.localStorage.getItem(`chayas_market_paper_v1_${uid}`);
            const indexRaw = window.localStorage.getItem(`chayas_paper_wallet_v1_${uid}`);
            if (marketRaw) localMarketWallet = JSON.parse(marketRaw);
            if (indexRaw) localIndexWallet = JSON.parse(indexRaw);
          } catch { /* Invalid local cache is ignored; Firestore remains authoritative. */ }
          const localSavedAt = Math.max(Number(localMarketWallet.savedAt) || 0, Number(localIndexWallet.savedAt) || 0);
          const useNewerLocalSnapshot = localSavedAt > (Number(wallet.clientSavedAt) || 0);
          const restoredWallet = useNewerLocalSnapshot ? {
            ...wallet,
            positions: Array.isArray(localIndexWallet.positions) ? localIndexWallet.positions : wallet.positions,
            closedTrades: Array.isArray(localIndexWallet.closedTrades) ? localIndexWallet.closedTrades : wallet.closedTrades,
            marketPositions: Array.isArray(localMarketWallet.positions) ? localMarketWallet.positions : wallet.marketPositions,
            marketClosedTrades: Array.isArray(localMarketWallet.closedTrades) ? localMarketWallet.closedTrades : wallet.marketClosedTrades,
            marketRealizedPnl: Number.isFinite(localMarketWallet.realizedPnl) ? localMarketWallet.realizedPnl : wallet.marketRealizedPnl,
            realizedPnl: Number.isFinite(localIndexWallet.realizedPnl) ? localIndexWallet.realizedPnl : wallet.realizedPnl,
            realizedLoss: Number.isFinite(localIndexWallet.realizedLoss) ? localIndexWallet.realizedLoss : wallet.realizedLoss,
          } : wallet;
          const safeIndexPositions = (restoredWallet.positions ?? []).filter((position) => position?.mode === "PAPER"
            && Number.isFinite(position.entry) && Number.isFinite(position.activeStop)
            && Number.isFinite(position.activeTarget) && position.quantity > 0);
          const safeMarketPositions = (restoredWallet.marketPositions ?? []).filter((position) => position
            && ["CE", "PE"].includes(position.optionType) && position.quantity > 0);
          setPositions(safeIndexPositions);
          positionsRef.current = safeIndexPositions;
          setClosedTrades((restoredWallet.closedTrades ?? []).slice(0, 500));
          setPaperMarketPositions(safeMarketPositions);
          paperMarketPositionsRef.current = safeMarketPositions;
          setClosedPaperMarketTrades((restoredWallet.marketClosedTrades ?? []).slice(0, 500));
          setMarketRealizedPnl(Number.isFinite(restoredWallet.marketRealizedPnl) ? restoredWallet.marketRealizedPnl! : (restoredWallet.marketClosedTrades ?? []).reduce((sum, trade) => sum + trade.pnl, 0));
          setRealizedPnl(Number.isFinite(restoredWallet.realizedPnl) ? restoredWallet.realizedPnl! : 0);
          setRealizedLoss(Number.isFinite(restoredWallet.realizedLoss) ? restoredWallet.realizedLoss! : 0);
          restoredFromServer = true;
        }
      } catch {
        // Continue with the local migration cache if the cloud wallet is temporarily unavailable.
      }
      if (cancelled) return;
      if (!restoredFromServer) {
        try {
          const savedStratRaw = window.localStorage.getItem(`chayas_strategies_v1_${uid}`);
          if (savedStratRaw) {
            const parsed = JSON.parse(savedStratRaw) as Record<string, PreparedIndexStrategy>;
            if (parsed && typeof parsed === "object") {
              setPreparedStrategies(parsed);
              preparedStrategiesRef.current = parsed;
            }
          }
          const savedMarketRaw = window.localStorage.getItem(`chayas_market_paper_v1_${uid}`);
          if (savedMarketRaw) {
            const marketWallet = JSON.parse(savedMarketRaw) as { positions?: PaperMarketPosition[]; closedTrades?: ClosedPaperMarketTrade[]; realizedPnl?: number };
            const safeMarketPositions = (marketWallet.positions ?? []).filter((position) => position && ["CE", "PE"].includes(position.optionType));
            setPaperMarketPositions(safeMarketPositions);
            paperMarketPositionsRef.current = safeMarketPositions;
            setClosedPaperMarketTrades((marketWallet.closedTrades ?? []).slice(0, 500));
            setMarketRealizedPnl(Number.isFinite(marketWallet.realizedPnl) ? marketWallet.realizedPnl! : (marketWallet.closedTrades ?? []).reduce((sum, trade) => sum + trade.pnl, 0));
          }
          const savedWalletRaw = window.localStorage.getItem(`chayas_paper_wallet_v1_${uid}`);
          if (savedWalletRaw) {
            const wallet = JSON.parse(savedWalletRaw) as { realizedPnl?: number; realizedLoss?: number; closedTrades?: ClosedOptionTrade[]; positions?: AutoOptionPosition[] };
            if (typeof wallet.realizedPnl === "number" && Number.isFinite(wallet.realizedPnl)) setRealizedPnl(wallet.realizedPnl);
            if (typeof wallet.realizedLoss === "number" && Number.isFinite(wallet.realizedLoss)) setRealizedLoss(wallet.realizedLoss);
            if (Array.isArray(wallet.closedTrades)) setClosedTrades(wallet.closedTrades.slice(0, 500));
            if (Array.isArray(wallet.positions)) {
              const safePositions = wallet.positions.filter((position) => position && position.mode === "PAPER"
                && Number.isFinite(position.entry) && Number.isFinite(position.activeStop)
                && Number.isFinite(position.activeTarget) && position.quantity > 0);
              setPositions(safePositions);
              positionsRef.current = safePositions;
            }
          }
        } catch {
          // Ignore malformed local migration data.
        }
      }
      if (cancelled) return;
      paperSessionDateRef.current = getIndiaDateKey();
      paperMarketHydratedUidRef.current = uid;
      setPaperMarketHydratedUid(uid);
    })();
    return () => { cancelled = true; };
  }, [status?.authenticated, status?.user?.uid]);

  // Keep a local cache for fast startup, and synchronise the authoritative wallet to Firestore.
  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid || paperMarketHydratedUid !== uid) return;
    const payload = {
      sessionDate: getIndiaDateKey(),
      clientSavedAt: Date.now(),
      positions: positions.filter((position) => position.mode === "PAPER"),
      closedTrades: closedTrades.slice(0, 500),
      marketPositions: paperMarketPositions,
      marketClosedTrades: closedPaperMarketTrades.slice(0, 500),
      marketRealizedPnl,
      realizedPnl,
      realizedLoss,
    };
    paperWalletPayloadRef.current = payload;
    try {
      window.localStorage.setItem(`chayas_market_paper_v1_${uid}`, JSON.stringify({ positions: paperMarketPositions, closedTrades: closedPaperMarketTrades.slice(0, 500), realizedPnl: marketRealizedPnl, savedAt: payload.clientSavedAt }));
      window.localStorage.setItem(`chayas_paper_wallet_v1_${uid}`, JSON.stringify({ realizedPnl, realizedLoss, closedTrades: closedTrades.slice(0, 500), positions: payload.positions, savedAt: payload.clientSavedAt }));
    } catch { /* Browser cache is optional; Firestore is authoritative. */ }
    const timer = window.setTimeout(() => {
      void api("/api/paper-trading/state", { method: "PUT", body: JSON.stringify(payload) }).catch(async (error) => {
        if (error instanceof ApiError && error.status === 409) {
          try {
            const latest = await api<{ state: { positions?: AutoOptionPosition[]; closedTrades?: ClosedOptionTrade[]; marketPositions?: PaperMarketPosition[]; marketClosedTrades?: ClosedPaperMarketTrade[]; realizedPnl?: number; realizedLoss?: number } | null; sessionDate: string }>("/api/paper-trading/state");
            if (latest.state) {
              const indexOpen = (latest.state.positions ?? []).filter((position) => position?.mode === "PAPER");
              const marketOpen = (latest.state.marketPositions ?? []).filter((position) => position && ["CE", "PE"].includes(position.optionType));
              setPositions(indexOpen); positionsRef.current = indexOpen;
              setClosedTrades((latest.state.closedTrades ?? []).slice(0, 500));
              setPaperMarketPositions(marketOpen); paperMarketPositionsRef.current = marketOpen;
              setClosedPaperMarketTrades((latest.state.marketClosedTrades ?? []).slice(0, 500));
              setRealizedPnl(latest.state.realizedPnl ?? 0); setRealizedLoss(latest.state.realizedLoss ?? 0);
              paperSessionDateRef.current = latest.sessionDate;
            }
          } catch { setPageError("The previous IST paper session could not be rolled over yet. Refresh the workspace to recover the saved wallet."); }
          return;
        }
        setPageError(error instanceof Error ? "Paper wallet sync failed: " + error.message : "Paper wallet sync failed.");
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [closedPaperMarketTrades, closedTrades, marketRealizedPnl, paperMarketHydratedUid, paperMarketPositions, positions, realizedLoss, realizedPnl, status?.authenticated, status?.user?.uid]);

  // Flush the latest wallet snapshot during refresh/navigation; the debounced save
  // remains the normal path, while keepalive protects trades made just before refresh.
  useEffect(() => {
    const flushPaperWallet = () => {
      const payload = paperWalletPayloadRef.current;
      if (!payload) return;
      void fetch("/api/paper-trading/state", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => { /* The next authenticated load still restores the server wallet. */ });
    };
    window.addEventListener("pagehide", flushPaperWallet);
    return () => window.removeEventListener("pagehide", flushPaperWallet);
  }, []);

  // Close paper positions once at the IST date boundary. The server also performs this
  // rollover on the first request after midnight, so sleeping browsers cannot lose it.
  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid : "";
    if (!uid || paperMarketHydratedUid !== uid) return;
    const closeAtIstMidnight = () => {
      const dayKey = getIndiaDateKey();
      if (paperSessionDateRef.current === dayKey) return;
      paperSessionDateRef.current = dayKey;
      const closedAt = Date.now();
      const indexToClose = positionsRef.current.filter((position) => position.mode === "PAPER");
      const marketToClose = paperMarketPositionsRef.current;
      if (indexToClose.length > 0) {
        const closed = indexToClose.map((position) => {
          const exitPrice = Number.isFinite(position.currentPrice) ? position.currentPrice : position.entry;
          const pnl = Number(((exitPrice - position.entry) * position.quantity).toFixed(2));
          const risk = position.riskPerUnit * position.quantity;
          return {
            id: position.id, underlyingKey: position.underlyingKey, underlyingSymbol: position.underlyingSymbol,
            tradingSymbol: position.tradingSymbol, optionType: position.optionType, quantity: position.quantity,
            entry: position.entry, exitPrice, pnl, achievedR: risk > 0 ? Number((pnl / risk).toFixed(2)) : 0,
            targetR: position.targetR, enhanced: position.enhanced, mode: "PAPER" as const,
            exitReason: "DAILY_SESSION_CLOSE", openedAt: position.openedAt, closedAt,
            modelContext: position.modelContext, modelReview: position.modelReview ?? "UNREVIEWED" as const,
          };
        });
        setPositions((current) => current.filter((position) => position.mode !== "PAPER"));
        positionsRef.current = positionsRef.current.filter((position) => position.mode !== "PAPER");
        setClosedTrades((current) => [...closed, ...current].slice(0, 500));
        setRealizedPnl((current) => Number((current + closed.reduce((sum, trade) => sum + trade.pnl, 0)).toFixed(2)));
      }
      if (marketToClose.length > 0) {
        const closed = marketToClose.map((position) => {
          const exitPrice = Number.isFinite(position.currentPrice) ? position.currentPrice : position.entry;
          const direction = position.side === "SHORT" ? -1 : 1;
          const pnl = Number(((exitPrice - position.entry) * position.quantity * direction).toFixed(2));
          return { ...position, currentPrice: exitPrice, exitPrice, pnl, exitReason: "DAILY_SESSION_CLOSE" as const, closedAt };
        });
        setPaperMarketPositions([]);
        paperMarketPositionsRef.current = [];
        setClosedPaperMarketTrades((current) => [...closed, ...current].slice(0, 500));
        setMarketRealizedPnl((current) => Number((current + closed.reduce((sum, trade) => sum + trade.pnl, 0)).toFixed(2)));
      }
      setRealizedLoss(0);
      setMessage("IST daily paper session closed at 12:00 AM. Open paper positions were recorded in history.");
    };
    closeAtIstMidnight();
    const timer = window.setInterval(closeAtIstMidnight, 10_000);
    return () => window.clearInterval(timer);
  }, [paperMarketHydratedUid, status?.authenticated, status?.user?.uid]);

  useEffect(() => {
    setModelSnapshot(activeInstrument
      ? modelSetRef.current.get(activeInstrument.instrumentKey)?.snapshot() ?? null
      : null);
    setAgentAnalysis(activeInstrument
      ? agentAnalysesRef.current.get(activeInstrument.instrumentKey) ?? null
      : null);
    setModelStorageStatus(activeInstrument
      ? modelStorageStatusRef.current.get(activeInstrument.instrumentKey) ?? "loading"
      : "loading");
  }, [activeInstrument?.instrumentKey]);

  useEffect(() => {
    if (!status?.authenticated) return;
    const trimmedSearch = search.trim();
    const controller = new AbortController();
    const delay = currentGroup === "stocks" && trimmedSearch.length >= 2 ? 300 : 0;
    setCatalogLoading(true);
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ group: currentGroup });
      if (currentGroup === "stocks" && trimmedSearch.length >= 2) params.set("q", trimmedSearch);
      void api<{ instruments: Instrument[] }>(`/api/instruments?${params}`, { signal: controller.signal })
        .then(({ instruments }) => {
          const safeInstruments = Array.isArray(instruments) ? instruments : [];
          setGroupInstruments((current) => ({ ...current, [currentGroup]: safeInstruments }));
          setPageError("");
          if (selectedKey && !safeInstruments.some((item) => item.instrumentKey === selectedKey)) {
            setSelectedKey("");
          }
          if (currentGroup !== "equity") {
            const underlyingOptions = safeInstruments.filter((item) => Boolean(item.underlyingKey));
            const underlyingKeys = new Set(underlyingOptions.map((item) => item.underlyingKey as string));
            setSelectedUnderlyingKey((currentKey) => underlyingKeys.has(currentKey)
              ? currentKey
              : "");
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setPageError(error instanceof Error ? error.message : "Could not load the Upstox instrument master.");
        })
        .finally(() => {
          if (!controller.signal.aborted) setCatalogLoading(false);
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [currentGroup, search, selectedKey, status?.authenticated]);

  useEffect(() => {
    if (page !== "commodity" || !status?.authenticated) {
      setCommodityFutureQuotes({});
      return;
    }
    let disposed = false;
    let activeContracts: Instrument[] = [];
    const loadContracts = async () => {
      try {
        const result = await api<{ instruments: Instrument[] }>("/api/instruments?group=commodity-futures");
        if (disposed) return;
        activeContracts = Array.isArray(result.instruments) ? result.instruments : [];
        setCommodityFutures(activeContracts);
        setCommodityFuturesLoading(false);
        const validKeys = new Set(activeContracts.map((item) => item.instrumentKey));
        setCommodityFutureQuotes((current) => Object.fromEntries(Object.entries(current).filter(([key]) => validKeys.has(key))));
      } catch (error) {
        if (!disposed) {
          setCommodityFutures([]);
          setCommodityFuturesLoading(false);
          setPageError(error instanceof Error ? error.message : "Could not load MCX futures contracts.");
        }
      }
    };
    const loadQuotes = async () => {
      const keys = activeContracts.map((item) => item.instrumentKey);
      if (!keys.length) return;
      try {
        const result = await api<{ quotes: Record<string, Quote> }>(`/api/quotes?keys=${encodeURIComponent(keys.join(","))}`);
        if (!disposed) setCommodityFutureQuotes(result?.quotes ?? {});
      } catch { /* Keep the last verified quote; never synthesize a replacement. */ }
    };
    setCommodityFuturesLoading(true);
    void loadContracts().then(() => { void loadQuotes(); });
    const quoteTimer = status?.upstoxConnected ? null : window.setInterval(loadQuotes, 15_000);
    const contractTimer = window.setInterval(() => { void loadContracts().then(() => { if (!status?.upstoxConnected) void loadQuotes(); }); }, 60_000);
    return () => { disposed = true; if (quoteTimer !== null) window.clearInterval(quoteTimer); window.clearInterval(contractTimer); };
  }, [page, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    if (!activeInstrument) return;
    if (quoteRef.current?.instrumentKey !== activeInstrument.instrumentKey) {
      setQuote(null);
      quoteRef.current = null;
    }
    if (!status?.authenticated) return;
    const controller = new AbortController();
    const loadQuote = () => api<{ quotes: Record<string, Quote> }>(
      `/api/quotes?keys=${encodeURIComponent(activeInstrument.instrumentKey)}`,
      { signal: controller.signal },
    ).then((result) => {
      const quotesMap = result && typeof result.quotes === "object" && result.quotes !== null ? result.quotes : {};
      const next = quotesMap[activeInstrument.instrumentKey];
      if (next) {
        setQuote(next);
        quoteRef.current = next;
        setIndexQuotes((current) => ({ ...current, [activeInstrument.instrumentKey]: next }));
      } else {
        setPageError("Market feed returned no quote for the selected instrument.");
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : "Could not load quote.");
    });
    void loadQuote();
    const timer = status?.upstoxConnected ? null : window.setInterval(loadQuote, 15_000);
    return () => {
      controller.abort();
      if (timer !== null) window.clearInterval(timer);
    };
  }, [activeInstrument, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    const visibleKeys = [...new Set([
      ...groupInstruments.equity.map((item) => item.instrumentKey),
      ...(groupInstruments[currentGroup] ?? []).slice(0, 15).map((item) => item.instrumentKey),
      ...(currentGroup === "stocks" ? topStockUnderlyingOptions : activeUnderlyingOptions).slice(0, 30).map((item) => item.instrumentKey),
    ])];
    if (!status?.authenticated || visibleKeys.length === 0) return;
    const controller = new AbortController();
    const loadIndexQuotes = () => api<{ quotes: Record<string, Quote> }>(
      `/api/quotes?keys=${encodeURIComponent(visibleKeys.join(","))}`,
      { signal: controller.signal },
    ).then((result) => {
      const quotesMap = result && typeof result.quotes === "object" && result.quotes !== null ? result.quotes : {};
      setIndexQuotes((current) => ({ ...current, ...quotesMap }));
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPageError(error instanceof Error ? error.message : "Could not load market quotes.");
    });
    void loadIndexQuotes();
    const timer = status?.upstoxConnected ? null : window.setInterval(loadIndexQuotes, 15_000);
    return () => {
      controller.abort();
      if (timer !== null) window.clearInterval(timer);
    };
  }, [currentGroup, groupInstruments, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    setSelectedCommodityFutureCandles([]);
    setSelectedCommodityFutureAnalysis(null);
    if (!status?.authenticated || !selectedCommodityFuture) return;
    const controller = new AbortController();
    void api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: selectedCommodityFuture.instrumentKey, timeframe: "5m" })}`, { signal: controller.signal })
      .then(({ candles: loaded }) => {
        if (!controller.signal.aborted) setSelectedCommodityFutureCandles(Array.isArray(loaded) ? loaded : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSelectedCommodityFutureCandles([]);
      });
    return () => controller.abort();
  }, [selectedCommodityFuture?.instrumentKey, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    if (!status?.authenticated || !activeInstrument) {
      setHistoryLoading(false);
      return;
    }
    const controller = new AbortController();
    setHistoryLoading(true);
    const params = new URLSearchParams({
      instrumentKey: activeInstrument.instrumentKey,
      timeframe,
    });
    void api<{ candles: Candle[] }>(`/api/candles?${params}`, { signal: controller.signal })
      .then(({ candles: loaded }) => {
        setCandles(Array.isArray(loaded) ? loaded : []);
        setPageError("");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setCandles([]);
          setPageError(error instanceof Error ? error.message : "Could not load historical candles.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setHistoryLoading(false);
      });
    return () => controller.abort();
  }, [activeInstrument, timeframe, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    if (!status?.authenticated || !activeInstrument) {
      setFeedStatus("disconnected");
      return;
    }
    let disposed = false;
    let retryDelay = 1000;
    const connect = () => {
      if (disposed) return;
      setFeedStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      socketRef.current = socket;
      socket.onopen = async () => {
        retryDelay = 1000;
        const keys = [...new Set([...groupInstruments.equity.map((item) => item.instrumentKey), ...activeInstruments.map((item) => item.instrumentKey), ...(currentGroup === "stocks" ? topStockUnderlyingOptions : activeUnderlyingOptions).slice(0, 30).map((item) => item.instrumentKey), ...commodityFutures.map((item) => item.instrumentKey), activeInstrument.instrumentKey])];
        const modelKeys = [...new Set([...groupInstruments.equity.map((item) => item.instrumentKey), activeInstrument.instrumentKey, ...commodityFutures.map((item) => item.instrumentKey)])];
        try {
          await Promise.all(modelKeys.map((key) => loadTickModel(key)));
          if (currentGroup === "commodity") {
            await Promise.all(commodityFutures.map(async (contract) => {
              if (commodityFutureCandleCacheRef.current.has(contract.instrumentKey)) return;
              try {
                const result = await api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: contract.instrumentKey, timeframe: "5m" })}`);
                commodityFutureCandleCacheRef.current.set(contract.instrumentKey,
                  (Array.isArray(result.candles) ? result.candles : []).slice().sort((left, right) => left.time - right.time));
              } catch {
                commodityFutureCandleCacheRef.current.set(contract.instrumentKey, []);
              }
            }));
          }
          if (disposed || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ type: "subscribe", keys }));
        } catch (error) {
          setFeedStatus("error");
          setPageError(error instanceof Error ? error.message : "Could not initialize persisted model state.");
          socket.close();
        }
      };
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as StreamMessage;
          if (message.type === "status") {
            setFeedStatus(message.status ?? "connecting");
            return;
          }
          if (message.type === "portfolio_status") {
            setPortfolioFeedStatus(message.status ?? "connecting");
            return;
          }
          if (message.type === "portfolio_update") {
            if (message.update) setLastPortfolioUpdate(message.update);
            setPortfolioFeedStatus("connected");
            return;
          }
          if (message.type === "error") {
            setFeedStatus("error");
            setPageError(message.error ?? "Upstox market feed error.");
            return;
          }
          if (message.type !== "feed") return;
          const currentTs = feedNumber(message.currentTs);
          for (const [instrumentKey, data] of Object.entries(message.feeds ?? {})) {
            const marketFeed = data?.fullFeed?.marketFF;
            const full = marketFeed ?? data?.fullFeed?.indexFF;
            const ltpc = data?.ltpc ?? full?.ltpc;
            const lastPrice = feedNumber(ltpc?.ltp);
            if (lastPrice === null) continue;
            const tradeTs = feedNumber(ltpc?.ltt);
            const tickTime = currentTs !== null
              ? (currentTs > 1e14 ? currentTs / 1e6 : currentTs)
              : tradeTs !== null ? (tradeTs > 1e14 ? tradeTs / 1e6 : tradeTs) : Date.now();
            const tickModel = modelSetRef.current.get(instrumentKey) ?? new LiveTickModels(instrumentKey);
            modelSetRef.current.set(instrumentKey, tickModel);
            const model = tickModel.observe(lastPrice, tickTime);
            const isCoreInstrument = instrumentKey === activeInstrument.instrumentKey
              || commodityFutures.some((item) => item.instrumentKey === instrumentKey)
              || groupInstruments.equity.some((item) => item.instrumentKey === instrumentKey);
            if (isCoreInstrument) scheduleModelSave(instrumentKey, tickModel);
            if (instrumentKey === activeInstrument.instrumentKey) setModelSnapshot(model);
            let tickSum = 0;
            for (const m of modelSetRef.current.values()) tickSum += m.snapshot().labeledSamples;
            setTotalLabeledTicks(tickSum);
            const previous = instrumentKey === activeInstrument.instrumentKey
              ? quoteRef.current
              : indexQuoteRef.current[instrumentKey];
            const previousClose = feedNumber(ltpc?.cp) ?? previous?.previousClose ?? null;
            const dayOhlc = full?.marketOHLC?.ohlc?.find((item) => item.interval?.toLowerCase() === "1d");
            const nextQuote: Quote = {
              instrumentKey,
              lastPrice,
              previousClose,
              netChange: previousClose === null ? null : lastPrice - previousClose,
              volume: feedNumber(marketFeed?.vtt) ?? feedNumber(dayOhlc?.vol) ?? previous?.volume ?? null,
              openInterest: feedNumber(marketFeed?.oi) ?? previous?.openInterest ?? null,
              previousOpenInterest: previous?.previousOpenInterest ?? null,
              high: feedNumber(dayOhlc?.high) ?? previous?.high ?? null,
              low: feedNumber(dayOhlc?.low) ?? previous?.low ?? null,
              lastTradeTime: tradeTs !== null ? (tradeTs > 1e14 ? tradeTs / 1e6 : tradeTs) : tickTime,
              receivedAt: Date.now(),
            };
            if (isCoreInstrument) {
              let coordinator = agentCoordinatorsRef.current.get(instrumentKey);
              if (!coordinator) {
                coordinator = new MarketAgentCoordinator();
                agentCoordinatorsRef.current.set(instrumentKey, coordinator);
              }
              const contextCandles = instrumentKey === activeInstrument.instrumentKey
                ? candlesRef.current
                : commodityFutureCandleCacheRef.current.get(instrumentKey) ?? [];
              void coordinator.analyze({
                instrumentKey,
                price: lastPrice,
                time: tickTime,
                candles: [...contextCandles],
                quote: nextQuote,
                model,
              }, (analysis) => {
                agentAnalysesRef.current.set(instrumentKey, analysis);
                if (instrumentKey === activeInstrument.instrumentKey) setAgentAnalysis(analysis);
                if (instrumentKey === selectedCommodityFuture?.instrumentKey) setSelectedCommodityFutureAnalysis(analysis);
              });
            }
            if (instrumentKey === activeInstrument.instrumentKey) {
              quoteRef.current = nextQuote;
              setQuote(nextQuote);
              const tickBucket = frameBucket(tickTime, timeframeRef.current);
              setCandles((current) => {
                if (current.length === 0) return current;
                const last = current[current.length - 1];
                const lastBucket = frameBucket(last.time, timeframeRef.current);
                if (tickBucket < lastBucket) return current;
                const updated: Candle = tickBucket === lastBucket
                  ? { ...last, high: Math.max(last.high, lastPrice), low: Math.min(last.low, lastPrice), close: lastPrice, oi: nextQuote.openInterest ?? last.oi }
                  : { time: tickBucket, open: lastPrice, high: lastPrice, low: lastPrice, close: lastPrice, volume: 0, oi: nextQuote.openInterest ?? 0 };
                return tickBucket === lastBucket ? [...current.slice(0, -1), updated] : [...current, updated];
              });
            }
            setIndexQuotes((current) => ({ ...current, [instrumentKey]: nextQuote }));
            setQuoteTrails((current) => { const prior = current[instrumentKey] ?? []; if (prior[prior.length - 1] === lastPrice) return current; return { ...current, [instrumentKey]: [...prior, lastPrice].slice(-24) }; });
            if (commodityFutures.some((item) => item.instrumentKey === instrumentKey)) {
              setCommodityFutureQuotes((current) => ({ ...current, [instrumentKey]: nextQuote }));
            }
          }
        } catch {
          setFeedStatus("error");
          setPageError("Received an invalid market-feed message.");
        }
      };
      socket.onerror = () => setFeedStatus("error");
      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        if (!disposed) {
          setFeedStatus("disconnected");
          reconnectRef.current = window.setTimeout(connect, retryDelay);
          retryDelay = Math.min(30_000, retryDelay * 2);
        }
      };
    };
    connect();
    return () => {
      disposed = true;
      if (reconnectRef.current !== null) window.clearTimeout(reconnectRef.current);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [activeInstrument, activeInstruments, commodityFutures, groupInstruments.equity, loadTickModel, scheduleModelSave, selectedCommodityFuture?.instrumentKey, status?.authenticated, status?.upstoxConnected]);

  useEffect(() => {
    if (!activeChainInstrument || !status?.upstoxConnected) return;
    const controller = new AbortController();
    setChainLoading(true);
    setChainError("");
    setChainRows([]);
    const params = new URLSearchParams({ instrumentKey: activeChainInstrument.instrumentKey });
    if (chainExpiry) params.set("expiry", chainExpiry);
    const loadChain = () => api<{ strikes: OptionStrike[]; expiry: string; expiries: string[] }>(`/api/option-chain?${params}`, { signal: controller.signal })
      .then(({ strikes, expiry, expiries }) => {
        setChainRows(Array.isArray(strikes) ? strikes : []);
        setChainExpiries(Array.isArray(expiries) ? expiries : []);
        if (expiry !== chainExpiry) setChainExpiry(expiry);
        setChainError("");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setChainRows([]);
          setChainError(error instanceof Error ? error.message : "Could not load the option chain.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setChainLoading(false);
      });
    void loadChain();
    const timer = window.setInterval(loadChain, 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeChainInstrument?.instrumentKey, chainExpiry, status?.upstoxConnected]);

  useEffect(() => {
    setChainExpiry("");
    setChainExpiries([]);
  }, [activeChainInstrument?.instrumentKey]);

  // Load historical 5m + 1D candles across all 5 indices, run 24-combination historical analysis, and save strategies safely
  useEffect(() => {
    if (!status?.authenticated || paperMarketHydratedUid !== (status.user?.uid ?? "") || groupInstruments.equity.length === 0) return;
    let disposed = false;
    const uid = status.user?.uid ?? "";

    const loadAndPrepareStrategies = async () => {
      const preparedNext: Record<string, PreparedIndexStrategy> = { ...preparedStrategiesRef.current };
      let loadedCount = 0;

      await Promise.all(groupInstruments.equity.map(async (indexItem) => {
        try {
          const [res5m, res1D] = await Promise.all([
            api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: indexItem.instrumentKey, timeframe: "5m" })}`).catch(() => ({ candles: [] as Candle[] })),
            api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: indexItem.instrumentKey, timeframe: "1D" })}`).catch(() => ({ candles: [] as Candle[] })),
          ]);
          if (disposed) return;
          const candles5m = Array.isArray(res5m.candles) ? res5m.candles : [];
          const candles1D = Array.isArray(res1D.candles) ? res1D.candles : [];
          if (candles5m.length > 0) indexCandlesRef.current.set(indexItem.instrumentKey, candles5m);
          if (candles1D.length > 0) indexDailyCandlesRef.current.set(indexItem.instrumentKey, candles1D);
          if (candles5m.length >= 60 && candles1D.length >= 20) loadedCount += 1;

          const strategy = prepareHistoricalStrategy({
            underlyingKey: indexItem.instrumentKey,
            symbol: indexItem.symbol,
            candles5m,
            candles1D,
          });
          const prev = preparedStrategiesRef.current[indexItem.instrumentKey];
          preparedNext[indexItem.instrumentKey] = strategy;

          if (strategy.status === "READY" && (!prev || prev.status !== "READY" || prev.bias !== strategy.bias || prev.passingCombinations !== strategy.passingCombinations)) {
            pushNeuralEvent({
              tag: "STRATEGY",
              symbol: indexItem.symbol,
              headline: `Prepared & saved ${strategy.bias.toUpperCase()} blueprint (${strategy.passingCombinations}/${strategy.combinationsTested} combos)`,
              detail: `${strategy.bestCombinationLabel} · CE ≥ ₹${fmtPrice(strategy.ceTrigger)} / PE ≤ ₹${fmtPrice(strategy.peTrigger)}`,
            });
          }
        } catch {
          // Ignore transient individual candle fetch errors
        }
      }));

      if (disposed) return;
      setCandlesLoadedCount(loadedCount);
      setPreparedStrategies(preparedNext);
      preparedStrategiesRef.current = preparedNext;

      if (uid) {
        try {
          window.localStorage.setItem(`chayas_strategies_v1_${uid}`, JSON.stringify(preparedNext));
        } catch {
          // Ignore storage quota errors
        }
      }

      const sessionNow = getIndianMarketSession();
      if (!sessionNow.isLive && !standbyLoggedRef.current && loadedCount > 0) {
        standbyLoggedRef.current = true;
        pushNeuralEvent({
          tag: "STANDBY",
          symbol: "NSE/BSE",
          headline: `Market closed — ${loadedCount} index strategies saved safely`,
          detail: `${sessionNow.nextOpenLabel} · zero trades while market closed`,
        });
      }
    };

    void loadAndPrepareStrategies();
    const timer = window.setInterval(() => {
      void loadAndPrepareStrategies();
    }, 60_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [groupInstruments.equity, paperMarketHydratedUid, pushNeuralEvent, status?.authenticated, status?.user?.uid]);

  const executeOptionExit = useCallback(async (position: AutoOptionPosition, exitPrice: number, exitReason: string) => {
    if (closingPositionRef.current.has(position.id)) return;
    closingPositionRef.current.add(position.id);
    try {
      let exitOrderId: string | undefined;
      if (position.mode === "LIVE_UPSTOX") {
        const orderRes = await api<{ orderId: string }>("/api/upstox/order", {
          method: "POST",
          body: JSON.stringify({
            liveConfirmed: true,
            requestId: crypto.randomUUID(),
            instrumentKey: position.instrumentKey,
            transactionType: "SELL",
            orderType: "MARKET",
            product: "I",
            quantity: position.quantity,
            tag: "chayas_exit",
          }),
        });
        exitOrderId = orderRes.orderId;
      }
      const pnl = Number(((exitPrice - position.entry) * position.quantity).toFixed(2));
      const achievedR = position.riskPerUnit > 0 ? Number(((exitPrice - position.entry) / position.riskPerUnit).toFixed(2)) : 0;
      const closed: ClosedOptionTrade = {
        id: position.id,
        underlyingKey: position.underlyingKey,
        underlyingSymbol: position.underlyingSymbol,
        tradingSymbol: position.tradingSymbol,
        optionType: position.optionType,
        quantity: position.quantity,
        entry: position.entry,
        exitPrice,
        pnl,
        achievedR,
        targetR: position.targetR,
        enhanced: position.enhanced,
        mode: position.mode,
        exitReason,
        exitOrderId,
        openedAt: position.openedAt,
        closedAt: Date.now(),
        modelContext: position.modelContext,
        modelReview: position.modelReview ?? "UNREVIEWED",
      };
      cooldownUntilRef.current.set(position.underlyingKey, Date.now() + 30_000);
      setPositions((current) => current.filter((item) => item.id !== position.id));
      setClosedTrades((current) => [closed, ...current].slice(0, 60));
      setRealizedPnl((current) => Number((current + pnl).toFixed(2)));
      if (pnl < 0) setRealizedLoss((current) => Number((current + Math.abs(pnl)).toFixed(2)));
      pushNeuralEvent({
        tag: "TRADE",
        symbol: position.underlyingSymbol,
        headline: `Closed ${position.tradingSymbol} (${pnl >= 0 ? "+" : ""}₹${fmtPrice(pnl)})`,
        detail: `${exitReason} · ${achievedR >= 0 ? "+" : ""}${achievedR}R`,
      });
      setMessage(
        `${position.mode === "LIVE_UPSTOX" ? "LIVE UPSTOX" : "PAPER"} auto-closed ${position.tradingSymbol} at ₹${fmtPrice(exitPrice)} (${exitReason} · ${pnl >= 0 ? "+" : ""}₹${fmtPrice(pnl)})`,
      );
    } catch (error) {
      setPageError(error instanceof Error ? `Exit failed for ${position.tradingSymbol}: ${error.message}` : `Exit failed for ${position.tradingSymbol}.`);
    } finally {
      closingPositionRef.current.delete(position.id);
    }
  }, [pushNeuralEvent]);

  // Internal 5-index model bus & STRICT LIVE MARKET HOURS automatic 1:3+ execution
  useEffect(() => {
    if (!status?.authenticated || groupInstruments.equity.length === 0) return;
    let disposed = false;

    const evaluateAllIndices = async () => {
      setEngineLoops((current) => ({
        ...current,
        equity: { ...current.equity, phase: "ANALYZING", universeCount: groupInstruments.equity.length, lastError: "" },
      }));
      const sessionNow = getIndianMarketSession();
      const nextDecisions: Record<string, InterModelDecision> = {};
      for (const indexItem of groupInstruments.equity) {
        const indexQuote = indexQuoteRef.current[indexItem.instrumentKey]
          ?? (quoteRef.current?.instrumentKey === indexItem.instrumentKey ? quoteRef.current : null);
        const indexCandles = indexCandlesRef.current.get(indexItem.instrumentKey)
          ?? (activeInstrumentKeyRef.current === indexItem.instrumentKey ? candlesRef.current : []);
        const tickSnap = modelSetRef.current.get(indexItem.instrumentKey)?.snapshot() ?? null;
        const agentSnap = agentAnalysesRef.current.get(indexItem.instrumentKey) ?? null;
        const serverSig = serverSignalsRef.current.get(indexItem.instrumentKey) ?? null;
        const preparedStrat = preparedStrategiesRef.current[indexItem.instrumentKey] ?? null;

        let decision = runInternalModelBus({
          bus: modelBusRef.current,
          underlyingKey: indexItem.instrumentKey,
          symbol: indexItem.symbol,
          quote: indexQuote,
          candles: indexCandles,
          tickModel: tickSnap,
          agentAnalysis: agentSnap,
          preparedStrategy: preparedStrat,
          serverSignal: serverSig,
        });
        const learnedStructureSamples = paperStructureLearnerRef.current.snapshot().samples;
        if (decision.action !== "HOLD" && decision.ictStructure?.features
          && learnedStructureSamples >= 20
          && paperStructureLearnerRef.current.predict(decision.ictStructure.features) < 0.48) {
          decision = { ...decision, action: "HOLD", optionType: null, reason: "Paper-outcome learner veto: this ICT setup class has low observed win probability." };
        }
        nextDecisions[indexItem.instrumentKey] = decision;

        // Background inter-model synthesis worker (only during live market or fresh prep)
        const lastServerAt = serverSignalFetchAtRef.current.get(indexItem.instrumentKey) ?? 0;
        if (sessionNow.isLive && indexQuote && indexCandles.length >= 5 && Date.now() - lastServerAt > 90_000) {
          serverSignalFetchAtRef.current.set(indexItem.instrumentKey, Date.now());
          void api<{ available: boolean; signal: ServerSynthesisSignal | null }>("/api/models/synthesize", {
            method: "POST",
            body: JSON.stringify({
              context: {
                symbol: indexItem.symbol,
                price: indexQuote.lastPrice,
                netChange: indexQuote.netChange,
                candles: indexCandles.slice(-8).map((c) => ({ o: c.open, h: c.high, l: c.low, c: c.close })),
                localDecision: { bias: decision.bias, confidence: decision.confidence, stretchPotential: decision.stretchPotential },
              },
            }),
          }).then((res) => {
            if (res?.available && res.signal) {
              serverSignalsRef.current.set(indexItem.instrumentKey, res.signal);
            }
          }).catch(() => undefined);
        }

        // CRITICAL MARKET-HOURS GUARD: Never open paper or live option trades when Indian market is closed!
        if (!sessionNow.isLive) continue;
        if (!dailyGatePass || !indexQuote || indexCandles.length < 3) continue;
        if (decision.action === "HOLD" || !decision.optionType) continue;
        if (positionsRef.current.some((pos) => pos.underlyingKey === indexItem.instrumentKey)) continue;
        if (openingIndexRef.current.has(indexItem.instrumentKey)) continue;
        if ((cooldownUntilRef.current.get(indexItem.instrumentKey) ?? 0) > Date.now()) continue;

        openingIndexRef.current.add(indexItem.instrumentKey);
        try {
          pushNeuralEvent({
            tag: "CONSENSUS",
            symbol: indexItem.symbol,
            headline: `Live ${decision.action.replace("_", " ")} aligned (${decision.agreementLabel} models)`,
            detail: `${decision.combinationsMatched}/${decision.combinationsEvaluated} combos · stretch ${(decision.stretchPotential * 100).toFixed(0)}%`,
          });
          const resolveParams = new URLSearchParams({
            underlyingKey: indexItem.instrumentKey,
            spot: String(indexQuote.lastPrice),
            optionType: decision.optionType,
          });
          const resolved = await api<{ contract: OptionContractInfo; quote: Quote | null }>(`/api/options/resolve?${resolveParams}`);
          if (disposed || !resolved?.contract || !resolved.quote?.lastPrice) continue;
          const openRiskNow = positionsRef.current.reduce((sum, pos) => sum + pos.risk, 0);
          const deployedNow = positionsRef.current.reduce((sum, pos) => sum + pos.entry * pos.quantity, 0);
          const remainingBudgetNow = Math.max(0, INTERNAL_DAILY_LOSS_LIMIT - realizedLoss - openRiskNow);
          const availableCapNow = Math.max(0, INITIAL_PAPER_BALANCE + realizedPnl - deployedNow);
          const plan = buildIndexOptionTradePlan({
            contract: resolved.contract,
            entryPrice: resolved.quote.lastPrice,
            maxRiskPerTrade: INTERNAL_RISK_PER_TRADE,
            remainingDailyBudget: remainingBudgetNow,
            availableCapital: availableCapNow,
            stretchPotential: decision.stretchPotential,
          });
          if (!plan) continue;
          if (positionsRef.current.some((pos) => pos.underlyingKey === indexItem.instrumentKey)) continue;
          const strategyApproval = await api<{ qualified: boolean; reasons: string[] }>("/api/strategy/evaluate", {
            method: "POST",
            body: JSON.stringify({
              group: "equity",
              side: decision.action === "BUY_CE" ? "LONG" : "SHORT",
              instrumentKey: resolved.contract.instrumentKey,
              candleKey: indexItem.instrumentKey,
              underlyingPrice: indexQuote.lastPrice,
              quantity: plan.quantity,
              entryPrice: plan.entry,
              stretchPotential: decision.stretchPotential,
            }),
          });
          if (!strategyApproval.qualified) {
            pushNeuralEvent({
              tag: "STANDBY",
              symbol: indexItem.symbol,
              headline: "Paper setup rejected by backend gates",
              detail: (strategyApproval.reasons ?? []).join(" · ").slice(0, 240) || "Required evidence unavailable.",
            });
            continue;
          }

          // This structure-learning rollout is strictly paper-only; live order placement remains disabled.
          const useLiveUpstox = false;
          let brokerOrderId: string | undefined;
          if (useLiveUpstox) {
            const orderRes = await api<{ orderId: string }>("/api/upstox/order", {
              method: "POST",
              body: JSON.stringify({
                liveConfirmed: true,
                requestId: crypto.randomUUID(),
                instrumentKey: resolved.contract.instrumentKey,
                transactionType: "BUY",
                orderType: "MARKET",
                product: "I",
                quantity: plan.quantity,
                tag: "chayas_entry",
              }),
            });
            brokerOrderId = orderRes.orderId;
          }

          const newPosition: AutoOptionPosition = {
            id: `${resolved.contract.instrumentKey}:${Date.now()}`,
            underlyingKey: indexItem.instrumentKey,
            underlyingSymbol: indexItem.symbol,
            instrumentKey: resolved.contract.instrumentKey,
            tradingSymbol: resolved.contract.tradingSymbol,
            optionType: resolved.contract.optionType,
            strikePrice: resolved.contract.strikePrice,
            expiry: resolved.contract.expiry,
            lotSize: resolved.contract.lotSize,
            quantity: plan.quantity,
            entry: plan.entry,
            currentPrice: plan.entry,
            peakPrice: plan.entry,
            initialStop: plan.stop,
            activeStop: plan.stop,
            baseTarget: plan.baseTarget,
            activeTarget: plan.activeTarget,
            riskPerUnit: plan.riskPerUnit,
            targetR: plan.targetR,
            enhanced: false,
            risk: plan.totalRisk,
            mode: useLiveUpstox ? "LIVE_UPSTOX" : "PAPER",
            modelContext: {
              bias: decision.bias,
              confidence: decision.confidence,
              stretchPotential: decision.stretchPotential,
              agreementLabel: decision.agreementLabel,
              reason: decision.reason,
              combinationsMatched: decision.combinationsMatched,
              combinationsEvaluated: decision.combinationsEvaluated,
              structureFeatures: decision.ictStructure?.features,
            },
            brokerOrderId,
            openedAt: Date.now(),
            lastUpdatedAt: Date.now(),
          };
          setPositions((current) => (
            current.some((item) => item.underlyingKey === indexItem.instrumentKey)
              ? current
              : [newPosition, ...current]
          ));
          pushNeuralEvent({
            tag: "TRADE",
            symbol: indexItem.symbol,
            headline: `Auto-opened ${resolved.contract.tradingSymbol} (${plan.quantity} qty)`,
            detail: `Entry ₹${fmtPrice(plan.entry)} · SL ₹${fmtPrice(plan.stop)} · 1:3 Target ₹${fmtPrice(plan.baseTarget)}`,
          });
          setMessage(
            `${useLiveUpstox ? "LIVE UPSTOX" : "PAPER"} auto-opened ${resolved.contract.tradingSymbol} (${plan.quantity} qty · 1:3 target ₹${fmtPrice(plan.baseTarget)})`,
          );
        } catch (error) {
          if (liveUpstoxTrading && error instanceof Error) {
            setPageError(`Upstox live order error (${indexItem.symbol}): ${error.message}`);
          }
        } finally {
          openingIndexRef.current.delete(indexItem.instrumentKey);
        }
      }
      if (!disposed) {
        setIndexDecisions(nextDecisions);
        setEngineLoops((current) => ({
          ...current,
          equity: {
            ...current.equity,
            phase: "IDLE",
            cycleCount: current.equity.cycleCount + 1,
            lastCycleAt: Date.now(),
            universeCount: groupInstruments.equity.length,
            candidateCount: Object.values(nextDecisions).filter((decision) => decision.action !== "HOLD").length,
            lastError: "",
          },
        }));
      }
    };

    void evaluateAllIndices();
    const timer = window.setInterval(() => {
      void evaluateAllIndices();
    }, 6_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [
    dailyGatePass,
    groupInstruments.equity,
    indexQuotes,
    liveUpstoxTrading,
    marketSession.isLive,
    pushNeuralEvent,
    realizedLoss,
    realizedPnl,
    status?.authenticated,
    status?.upstoxConnected,
  ]);

  // Independent paper-only engine for NSE/BSE stock options and MCX commodity options.
  // It never calls the Upstox order endpoint and is separate from index option execution.
  useEffect(() => {
    const uid = status?.authenticated ? status.user?.uid ?? "" : "";
    if (!uid || paperMarketHydratedUid !== uid || ((currentGroup !== "stocks" && currentGroup !== "commodity" || activeInstruments.length === 0) && paperMarketPositionsRef.current.length === 0)) return;
    let disposed = false;

    const isPaperSessionOpen = () => {
      if (currentGroup === "stocks") return marketSession.isLive;
      // Use the same exchange-calendar-aware MCX session shown in the market status.
      return commodityMarketSession.isLive;
    };

    const scanCashAndCommodity = async () => {
      if (paperMarketScanInFlightRef.current) return;
      paperMarketScanInFlightRef.current = true;
      let cycleError = "";
      let rankedCandidateCount = 0;
      const universe = (currentGroup === "stocks" || currentGroup === "commodity")
        ? activeInstruments.filter((item) => item.optionType === "CE" || item.optionType === "PE").slice(0, 300)
        : [];
      setEngineLoops((current) => ({
        ...current,
        [currentGroup]: { ...current[currentGroup], phase: "SCANNING", universeCount: universe.length, lastError: "" },
      }));
      const openBefore = paperMarketPositionsRef.current;
      const keys = [...new Set([...universe.map((item) => item.instrumentKey), ...openBefore.map((item) => item.instrumentKey)])];
      if (keys.length === 0) {
        setEngineLoops((current) => ({
          ...current,
          [currentGroup]: { ...current[currentGroup], phase: "WAITING", universeCount: universe.length, candidateCount: 0 },
        }));
        paperMarketScanInFlightRef.current = false;
        return;
      }
      try {
        const ranking = await api<{
          quotes: Record<string, Quote>;
          candidateKeys: string[];
          rankings: Array<{ instrumentKey: string; score: number }>;
        }>("/api/strategy/rank", {
          method: "POST",
          body: JSON.stringify({ group: currentGroup, instrumentKeys: keys }),
        });
        if (disposed) return;
        const quotesMap: Record<string, Quote> = ranking?.quotes ?? {};
        const instrumentByKey = new Map(universe.map((item) => [item.instrumentKey, item]));
        const candidates = (ranking?.candidateKeys ?? [])
          .map((key) => instrumentByKey.get(key))
          .filter((item): item is Instrument => Boolean(item));
        rankedCandidateCount = candidates.length;
        if (currentGroup === "stocks") {
          const rankedKeys = [...new Set(candidates.map((item) => item.underlyingKey).filter((key): key is string => Boolean(key)))].slice(0, 5);
          if (rankedKeys.length > 0) setRankedStockUnderlyingKeys(rankedKeys);
        }
        setEngineLoops((current) => ({
          ...current,
          [currentGroup]: { ...current[currentGroup], phase: "ANALYZING", universeCount: universe.length, candidateCount: rankedCandidateCount },
        }));
        const nextOpen: PaperMarketPosition[] = [];
        const newlyClosed: ClosedPaperMarketTrade[] = [];

        for (const position of openBefore) {
          if (isPaperContractExpired(position.expiry)) {
            const exitPrice = Number.isFinite(position.currentPrice) && position.currentPrice > 0 ? position.currentPrice : position.entry;
            const pnl = Number(((exitPrice - position.entry) * position.quantity * (position.side === "LONG" ? 1 : -1)).toFixed(2));
            newlyClosed.push({ ...position, currentPrice: exitPrice, exitPrice, pnl, exitReason: "EXPIRED_CONTRACT", closedAt: Date.now() });
            continue;
          }
          const liveQuote = quotesMap[position.instrumentKey];
          // Missing/stale quotes are not exit prices. Keep the position open until
          // a fresh broker quote can confirm a stop or target crossing.
          if (!liveQuote || !Number.isFinite(liveQuote.lastPrice) || liveQuote.lastPrice <= 0
            || !Number.isFinite(liveQuote.receivedAt) || Date.now() - liveQuote.receivedAt > 120_000) {
            nextOpen.push(position);
            continue;
          }
          const evaluated = updatePaperMarketPosition(position, liveQuote.lastPrice);
          if (evaluated.closed) newlyClosed.push(evaluated.closed);
          else nextOpen.push(evaluated.position);
        }

        if (newlyClosed.length > 0) {
          setClosedPaperMarketTrades((current) => [...newlyClosed, ...current].slice(0, 500));
          setMarketRealizedPnl((current) => Number((current + newlyClosed.reduce((sum, trade) => sum + trade.pnl, 0)).toFixed(2)));
          for (const trade of newlyClosed) {
            setMessage(`PAPER ${trade.exitReason === "TARGET" ? "target reached" : trade.exitReason === "EXPIRED_CONTRACT" ? "contract expired" : "stop loss"}: ${trade.symbol} ${trade.pnl >= 0 ? "+" : ""}₹${fmtPrice(trade.pnl)}`);
            pushNeuralEvent({
              tag: "TRADE",
              symbol: trade.symbol,
              headline: `Paper ${trade.exitReason === "TARGET" ? "target hit" : trade.exitReason === "EXPIRED_CONTRACT" ? "contract expired" : "stop hit"} · ${trade.pnl >= 0 ? "+" : ""}₹${fmtPrice(trade.pnl)}`,
              detail: `${trade.group === "stocks" ? "NSE/BSE stock options" : "MCX commodity options"} · ${trade.optionType} · ${trade.side} · ${trade.quantity} qty`,
            });
          }
        }

        if (isPaperSessionOpen()) {
          const realized = marketRealizedPnl + newlyClosed.reduce((sum, trade) => sum + trade.pnl, 0);
          let deployed = nextOpen.reduce((sum, pos) => sum + pos.entry * pos.quantity * (pos.group === "commodity" ? 0.2 : 1), 0);
          for (const instrument of candidates) {
            if (nextOpen.some((pos) => pos.instrumentKey === instrument.instrumentKey)
              || paperMarketOpeningRef.current.has(instrument.instrumentKey)) continue;
            const liveQuote = quotesMap[instrument.instrumentKey];
            if (!liveQuote || !Number.isFinite(liveQuote.lastPrice) || liveQuote.lastPrice <= 0
              || Date.now() - liveQuote.receivedAt > 120_000) continue;

            let cached = paperMarketCandleCacheRef.current.get(instrument.instrumentKey);
            if (!cached || Date.now() - cached.loadedAt > 60_000) {
              paperMarketOpeningRef.current.add(instrument.instrumentKey);
              try {
                const candlesRes = await api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: instrument.instrumentKey, timeframe: "5m" })}`);
                cached = { candles: (Array.isArray(candlesRes.candles) ? candlesRes.candles : []).slice().sort((left, right) => left.time - right.time), loadedAt: Date.now() };
                paperMarketCandleCacheRef.current.set(instrument.instrumentKey, cached);
              } catch {
                continue;
              } finally {
                paperMarketOpeningRef.current.delete(instrument.instrumentKey);
              }
            }
            if (!cached || cached.candles.length < 30) continue;
            const ictStructure = evaluateIctStructure(cached.candles, liveQuote.lastPrice);
            if (!ictStructure.ready || ictStructure.action === "HOLD") continue;
            const learnedSamples = paperStructureLearnerRef.current.snapshot().samples;
            if (learnedSamples >= 20 && paperStructureLearnerRef.current.predict(ictStructure.features) < 0.48) continue;
            const side = getPaperMarketSignal(cached.candles, liveQuote);
            if (!side) continue;

            // A valid setup must also agree with the completed daily-candle trend.
            const dailyCacheKey = `${instrument.instrumentKey}:1D`;
            let dailyCached = paperMarketCandleCacheRef.current.get(dailyCacheKey);
            if (!dailyCached || Date.now() - dailyCached.loadedAt > 15 * 60_000) {
              try {
                const dailyRes = await api<{ candles: Candle[] }>(`/api/candles?${new URLSearchParams({ instrumentKey: instrument.instrumentKey, timeframe: "1D" })}`);
                dailyCached = { candles: (Array.isArray(dailyRes.candles) ? dailyRes.candles : []).slice().sort((left, right) => left.time - right.time), loadedAt: Date.now() };
                paperMarketCandleCacheRef.current.set(dailyCacheKey, dailyCached);
              } catch {
                continue;
              }
            }
            if (!dailyCached) continue;
            const liveModel = modelSetRef.current.get(instrument.instrumentKey)?.snapshot() ?? null;
            const completedRegimeCandles = cached.candles.filter((candle) => candle.time + 5 * 60_000 <= Date.now());
            const research = evaluateResearchValidation(completedRegimeCandles);
            const regimeAligned = (research.regime === "TRENDING_UP" && side === "LONG")
              || (research.regime === "TRENDING_DOWN" && side === "SHORT")
              || (research.regime === "RANGING" && ictStructure.ready && ictStructure.action === side);
            if (!regimeAligned || research.regime === "UNCLASSIFIED" || research.volatility === "UNCLASSIFIED") {
              pushNeuralEvent({
                tag: "STANDBY",
                symbol: instrument.symbol,
                headline: "Paper setup filtered by market regime",
                detail: `${research.regime} / ${research.volatility} is not aligned with the ${side} setup.`,
              });
              continue;
            }
            if (research.volatility === "HIGH") {
              const neural = liveModel?.neuralUpProbability;
              const logistic = liveModel?.logisticUpProbability;
              const strongAgreement = Boolean(liveModel && liveModel.labeledSamples >= 100
                && typeof neural === "number" && typeof logistic === "number"
                && Math.abs(neural - logistic) <= 0.15
                && (side === "LONG" ? neural >= 0.60 && logistic >= 0.60 : neural <= 0.40 && logistic <= 0.40));
              if (!strongAgreement) continue;
            }

            const currentDeployedOptions = positionsRef.current.reduce((sum, pos) => sum + pos.entry * pos.quantity, 0);
            const currentDeployed = deployed + currentDeployedOptions;
            const available = Math.max(0, INITIAL_PAPER_BALANCE + realizedPnl + realized - currentDeployed);
            // High-volatility setups use half the normal paper capital/risk budget; existing hard caps remain in force.
            const regimeAdjustedCapital = research.volatility === "HIGH" ? available * 0.5 : available;
            const createdPosition = createPaperMarketPosition(instrument, side, liveQuote, cached.candles, regimeAdjustedCapital);
            if (!createdPosition) continue;
            const strategyApproval = await api<{ qualified: boolean; reasons: string[] }>("/api/strategy/evaluate", {
              method: "POST",
              body: JSON.stringify({
                group: currentGroup,
                side,
                instrumentKey: instrument.instrumentKey,
                candleKey: instrument.instrumentKey,
                underlyingPrice: liveQuote.lastPrice,
                quantity: createdPosition.quantity,
                entryPrice: createdPosition.entry,
              }),
            });
            if (!strategyApproval.qualified) {
              pushNeuralEvent({
                tag: "STANDBY",
                symbol: instrument.symbol,
                headline: "Paper setup rejected by backend gates",
                detail: (strategyApproval.reasons ?? []).join(" · ").slice(0, 240) || "Required evidence unavailable.",
              });
              continue;
            }
            // Keep the local position metadata type-safe; backend approval is authoritative.
            if (liveQuote.openInterest === null || liveQuote.previousOpenInterest === null || liveQuote.volume === null) continue;
            const newPosition = {
              ...createdPosition,
              modelContext: {
                signal: side,
                neuralUpProbability: liveModel?.neuralUpProbability ?? null,
                logisticUpProbability: liveModel?.logisticUpProbability ?? null,
                labeledSamples: liveModel?.labeledSamples ?? 0,
                dailyTrendConfirmed: true,
                openInterest: liveQuote.openInterest,
                previousOpenInterest: liveQuote.previousOpenInterest,
                volume: liveQuote.volume,
                structureFeatures: ictStructure.features,
                regime: research.regime,
                volatility: research.volatility,
                selectedStrategy: research.regime === "RANGING" ? "ICT_RANGE_SWEEP" : "ICT_EMA_TREND",
              },
              openInterest: liveQuote.openInterest,
              oiChange: liveQuote.openInterest - liveQuote.previousOpenInterest,
              volume: liveQuote.volume,
            };
            nextOpen.push(newPosition);
            deployed += newPosition.entry * newPosition.quantity * (newPosition.group === "commodity" ? 0.2 : 1);
            pushNeuralEvent({
              tag: "TRADE",
              symbol: instrument.symbol,
              headline: `Paper ${side} opened · ${newPosition.quantity} qty`,
              detail: `${currentGroup === "stocks" ? "NSE/BSE stock options" : "MCX commodity options"} · Entry ₹${fmtPrice(newPosition.entry)} · SL ₹${fmtPrice(newPosition.stop)} · Target ₹${fmtPrice(newPosition.target)}`,
            });
          }
        }

        if (!disposed) setPaperMarketPositions(nextOpen);
      } catch (error) {
        cycleError = error instanceof Error ? error.message : "Could not scan stock and commodity paper trades.";
        if (!disposed) setPageError(cycleError);
      } finally {
        paperMarketScanInFlightRef.current = false;
        if (!disposed) setEngineLoops((current) => ({
          ...current,
          [currentGroup]: {
            ...current[currentGroup],
            phase: cycleError ? "ERROR" : "IDLE",
            cycleCount: current[currentGroup].cycleCount + 1,
            lastCycleAt: Date.now(),
            universeCount: universe.length,
            candidateCount: rankedCandidateCount,
            lastError: cycleError,
          },
        }));
      }
    };

    void scanCashAndCommodity();
    const timer = window.setInterval(() => { void scanCashAndCommodity(); }, 15_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [activeInstruments, closedPaperMarketTrades, currentGroup, marketRealizedPnl, marketSession.isLive, commodityMarketSession.isLive, paperMarketHydratedUid, pushNeuralEvent, realizedPnl, status?.authenticated, status?.user?.uid]);

  useEffect(() => {
    if (!status?.authenticated || positions.length === 0) return;
    let disposed = false;

    const monitorOpenOptionPositions = async () => {
      const openList = positionsRef.current;
      if (openList.length === 0) return;
      const optionKeys = [...new Set(openList.map((pos) => pos.instrumentKey))];
      try {
        const res = await api<{ quotes: Record<string, Quote> }>(`/api/quotes?keys=${encodeURIComponent(optionKeys.join(","))}`);
        if (disposed) return;
        const quotesMap = res?.quotes ?? {};
        const exitsToRun: Array<{ pos: AutoOptionPosition; price: number; reason: string }> = [];
        const enhancedMessages: string[] = [];

        setPositions((current) => current.map((pos) => {
          const liveQuote = quotesMap[pos.instrumentKey];
          if (!liveQuote || !Number.isFinite(liveQuote.lastPrice) || liveQuote.lastPrice <= 0
            || !Number.isFinite(liveQuote.receivedAt) || Date.now() - liveQuote.receivedAt > 120_000) return pos;
          const decision = indexDecisions[pos.underlyingKey] ?? null;
          const evalResult = evaluateOptionPositionLifecycle(pos, liveQuote.lastPrice, decision);
          if (evalResult.enhancedJustNow) {
            enhancedMessages.push(
              `Profit target enhanced on ${pos.tradingSymbol} to 1:${evalResult.updated.targetR} (₹${fmtPrice(evalResult.updated.activeTarget)}) with trailing profit lock at ₹${fmtPrice(evalResult.updated.activeStop)}.`,
            );
            pushNeuralEvent({
              tag: "TRADE",
              symbol: pos.underlyingSymbol,
              headline: `Enhanced ${pos.tradingSymbol} target to 1:${evalResult.updated.targetR}`,
              detail: `Trailing lock ₹${fmtPrice(evalResult.updated.activeStop)} · TGT ₹${fmtPrice(evalResult.updated.activeTarget)}`,
            });
          }
          if (evalResult.shouldClose) {
            const isStopExit = /stop|breakeven/i.test(evalResult.exitReason);
            const isTargetExit = /target/i.test(evalResult.exitReason);
            const paperExitPrice = isStopExit ? evalResult.updated.activeStop
              : isTargetExit ? evalResult.updated.activeTarget : liveQuote.lastPrice;
            exitsToRun.push({
              pos: evalResult.updated,
              price: evalResult.updated.mode === "PAPER" ? paperExitPrice : liveQuote.lastPrice,
              reason: evalResult.exitReason,
            });
          }
          return evalResult.updated;
        }));

        if (enhancedMessages.length > 0) setMessage(enhancedMessages[0]);
        for (const exit of exitsToRun) {
          void executeOptionExit(exit.pos, exit.price, exit.reason);
        }
      } catch {
        // Ignore transient option quote polling errors
      }
    };

    void monitorOpenOptionPositions();
    const timer = window.setInterval(() => {
      void monitorOpenOptionPositions();
    }, 5_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [executeOptionExit, indexDecisions, positions.length, pushNeuralEvent, status?.authenticated]);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 5000);
    return () => window.clearTimeout(timer);
  }, [message]);

  function choosePage(next: Page) {
    if (next === "commodity") {
      setSelectedCommodityFutureKey("");
      setSelectedUnderlyingKey("");
    }
    setPage(next);
    setSearch("");
  }

  function switchAuthMode(nextMode: "signin" | "signup") {
    setAuthMode(nextMode);
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    setAdminSetupRequired(false);
    setAdminCodeConfirm("");
    adminSetupTokenRef.current = "";
    setPhoneConfirmation(null);
    setVerificationCode("");
    recaptchaVerifierRef.current?.clear();
    recaptchaVerifierRef.current = null;
    if (firebaseAuth?.currentUser) void signOut(firebaseAuth).catch(() => undefined);
  }

  async function signInWithGoogle() {
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    setAuthBusy(true);
    interactiveAuthRef.current = true;
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const credential = await signInWithPopup(firebaseAuth, provider);
      const idToken = await credential.user.getIdToken(true);
      await api("/api/auth/session", {
        method: "POST",
        body: JSON.stringify({ idToken }),
      });
      accountUidRef.current = credential.user.uid;
      setPage("equity");
      await refreshStatus(false, true);
    } catch (error) {
      await signOut(firebaseAuth).catch(() => undefined);
      if (error instanceof ApiError && error.code === "pending") {
        setAuthNotice(error.message);
        setLoginError("");
        setLoginErrorCode("pending");
      } else {
        setLoginError(authErrorMessage(error));
        setLoginErrorCode(error instanceof ApiError ? (error.code ?? "") : "");
      }
    } finally {
      interactiveAuthRef.current = false;
      setAuthBusy(false);
    }
  }

  async function registerWithGoogle() {
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    setAuthBusy(true);
    interactiveAuthRef.current = true;
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const credential = await signInWithPopup(firebaseAuth, provider);
      const idToken = await credential.user.getIdToken(true);
      const result = await api<{ status?: string; message?: string }>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          idToken,
          name: credential.user.displayName ?? "",
        }),
      });
      await signOut(firebaseAuth).catch(() => undefined);
      setAuthNotice(
        result.message
          || "Login request sent to Admin. You will be able to login using Google once the Admin approves your request.",
      );
      if (result.status === "approved") {
        setAuthMode("signin");
      }
    } catch (error) {
      await signOut(firebaseAuth).catch(() => undefined);
      setLoginError(authErrorMessage(error));
    } finally {
      interactiveAuthRef.current = false;
      setAuthBusy(false);
    }
  }

  async function requestPhoneCode(event: React.FormEvent, mode: "signin" | "register") {
    event.preventDefault();
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    const phone = phoneNumber.trim();
    if (!/^\\+[1-9]\\d{7,14}$/.test(phone)) {
      setLoginError("Enter a valid phone number in international format, such as +919876543210.");
      return;
    }
    setAuthBusy(true);
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    try {
      recaptchaVerifierRef.current?.clear();
      const verifier = new RecaptchaVerifier(firebaseAuth, "phone-recaptcha", { size: "invisible" });
      recaptchaVerifierRef.current = verifier;
      const confirmation = await signInWithPhoneNumber(firebaseAuth, phone, verifier);
      setPhoneAuthMode(mode);
      setPhoneConfirmation(confirmation);
      setVerificationCode("");
    } catch (error) {
      setLoginError(authErrorMessage(error));
      recaptchaVerifierRef.current?.clear();
      recaptchaVerifierRef.current = null;
    } finally {
      setAuthBusy(false);
    }
  }

  async function confirmPhoneCode(event: React.FormEvent) {
    event.preventDefault();
    if (!phoneConfirmation || !firebaseAuth) return;
    setAuthBusy(true);
    interactiveAuthRef.current = true;
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    try {
      const credential = await phoneConfirmation.confirm(verificationCode.trim());
      const idToken = await credential.user.getIdToken(true);
      if (phoneAuthMode === "register") {
        const result = await api<{ status?: string; message?: string }>("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ idToken, name: credential.user.displayName ?? "" }),
        });
        await signOut(firebaseAuth).catch(() => undefined);
        setAuthNotice(result.message || "Phone verification complete. Your access request has been sent to Admin.");
        setLoginErrorCode("pending");
        if (result.status === "approved") setAuthMode("signin");
      } else {
        await api("/api/auth/session", {
          method: "POST",
          body: JSON.stringify({ idToken }),
        });
        accountUidRef.current = credential.user.uid;
        setPage("equity");
        await refreshStatus(false, true);
      }
      setPhoneConfirmation(null);
      setVerificationCode("");
      recaptchaVerifierRef.current?.clear();
      recaptchaVerifierRef.current = null;
    } catch (error) {
      await signOut(firebaseAuth).catch(() => undefined);
      if (error instanceof ApiError && error.code === "pending") {
        setAuthNotice(error.message);
        setLoginError("");
        setLoginErrorCode("pending");
      } else {
        setLoginError(authErrorMessage(error));
        setLoginErrorCode(error instanceof ApiError ? (error.code ?? "") : "");
      }
    } finally {
      interactiveAuthRef.current = false;
      setAuthBusy(false);
    }
  }

  async function loginAsAdminWithGoogle(event: React.FormEvent) {
    event.preventDefault();
    if (!firebaseAuth) {
      setLoginError("Firebase authentication is not configured for this deployment.");
      return;
    }
    const cleanCode = adminCode.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      setLoginError("Enter the 6-digit Admin code.");
      return;
    }
    if (adminSetupRequired && cleanCode !== adminCodeConfirm.trim()) {
      setLoginError("Enter the same 6-digit Admin code in both fields to save it in Firestore.");
      return;
    }
    setAuthBusy(true);
    interactiveAuthRef.current = true;
    setLoginError("");
    setLoginErrorCode("");
    setAuthNotice("");
    try {
      // Always clear any cached Firebase session so Admin login via code requires fresh Google authentication every time
      if (firebaseAuth.currentUser) {
        await signOut(firebaseAuth).catch(() => undefined);
      }
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const credential = await signInWithPopup(firebaseAuth, provider);
      const idToken = await credential.user.getIdToken(true);
      const uid = credential.user.uid;
      await api("/api/auth/admin/login", {
        method: "POST",
        body: JSON.stringify({
          idToken,
          code: cleanCode,
          setupCode: adminSetupRequired,
        }),
      });
      adminSetupTokenRef.current = "";
      setAdminSetupRequired(false);
      setAdminCode("");
      setAdminCodeConfirm("");
      accountUidRef.current = uid;
      setPage("admin");
      await refreshStatus(false, true);
    } catch (error) {
      adminSetupTokenRef.current = "";
      await signOut(firebaseAuth).catch(() => undefined);
      if (error instanceof ApiError && error.setupRequired) {
        setAdminSetupRequired(true);
        setAdminCodeConfirm("");
        setAuthNotice(error.message);
        setLoginError("");
      } else {
        setAdminSetupRequired(false);
        setAdminCodeConfirm("");
        setLoginError(authErrorMessage(error));
      }
    } finally {
      interactiveAuthRef.current = false;
      setAuthBusy(false);
    }
  }

  function cancelAdminSetup() {
    adminSetupTokenRef.current = "";
    setAdminSetupRequired(false);
    setAdminCode("");
    setAdminCodeConfirm("");
    setLoginError("");
    setAuthNotice("");
    if (firebaseAuth?.currentUser) void signOut(firebaseAuth).catch(() => undefined);
  }

  async function logout() {
    try {
      await Promise.all([...modelSetRef.current.entries()].map(async ([instrumentKey, model]) => {
        try {
          await saveTickModel(instrumentKey, model);
        } catch (error) {
          setPageError(`Could not persist ${instrumentKey} model state before sign out. ${error instanceof Error ? error.message : ""}`.trim());
        }
      }));
      for (const timer of modelSaveTimersRef.current.values()) window.clearTimeout(timer);
      modelSaveTimersRef.current.clear();
      accountUidRef.current = "";
      adminSetupTokenRef.current = "";
      setPendingRequestCount(0);
      await api("/api/logout", { method: "POST" });
      if (firebaseAuth) await signOut(firebaseAuth);
      clearAccountState();
    } catch (error) {
      setPageError(error instanceof Error ? error.message : "Could not sign out.");
    }
  }

  async function toggleLiveUpstoxTrading(nextEnabled: boolean) {
    if (nextEnabled && !status?.upstoxConnected) {
      setShowConnect(true);
      setMessage("Connect your own Upstox account first. Paper trading remains active.");
      return;
    }
    try {
      const result = await api<{ enabled: boolean }>("/api/upstox/live-trading", {
        method: "PUT",
        body: JSON.stringify({ enabled: nextEnabled, acknowledged: nextEnabled }),
      });
      setLiveUpstoxTrading(result.enabled === true);
      setMessage(
        result.enabled
          ? "Live execution is armed for this signed-in session and your connected Upstox account."
          : "Paper mode is active. Live order execution is disabled for this session.",
      );
    } catch (error) {
      if (nextEnabled) setLiveUpstoxTrading(false);
      setPageError(error instanceof Error ? error.message : "Could not update live-trading authorization.");
    }
  }

  function closePosition(position: AutoOptionPosition) {
    void executeOptionExit(position, position.currentPrice || position.entry, "Manual Close");
  }

  if (statusLoading && status === null) {
    return <GatePage title="Connecting to Chayas" detail="Checking private workspace configuration…" />;
  }
  if (!status?.appReady) {
    return <GatePage title="Workspace setup required" detail={status?.error ?? pageError ?? "Configure the server environment before continuing."} />;
  }
  if (!status.authenticated) {
    return (
      <div className="auth-page">
        <section className="auth-card">
          <div className="brand auth-brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div>
          <div className="auth-mode" role="tablist" aria-label="Account action">
            <button type="button" role="tab" aria-selected={authMode === "signin"} className={authMode === "signin" ? "active" : ""} onClick={() => switchAuthMode("signin")}>Sign in</button>
            <button type="button" role="tab" aria-selected={authMode === "signup"} className={authMode === "signup" ? "active" : ""} onClick={() => switchAuthMode("signup")}>Admin</button>
          </div>
          <h1>{authMode === "signin" ? "Sign in to Chayas" : adminSetupRequired ? "Set static Admin code" : "Admin login"}</h1>
          <p>{authMode === "signin"
            ? "Sign in securely with your Google account. New users can submit an access request for Admin approval."
            : adminSetupRequired
              ? "Confirm your 6-digit static Admin code below to store it securely in Firestore and enter with Admin privileges."
              : "Enter your 6-digit static Admin code and authenticate with Google for Admin privileges."}</p>
          {!firebaseAuth && <div className="auth-error" role="alert">{pageError || "Firebase authentication configuration is missing or still loading. Refresh to retry."}</div>}
          {loginError && <div className="auth-error" role="alert">{loginError}</div>}
          {authNotice && <div className="auth-success" role="status">{authNotice}</div>}

          {authMode === "signin" ? (
            <>
              <form className="google-signin-form" onSubmit={(event) => { event.preventDefault(); void signInWithGoogle(); }}>
                <button className="google-button" type="submit" disabled={authBusy || !firebaseAuth}><span aria-hidden="true">G</span>{authBusy ? "Signing in…" : "Continue with Google"}</button>
              </form>
              <div className="auth-divider"><span>new to Chayas?</span></div>
              <button className="secondary-button full-button auth-submit" type="button" onClick={() => void registerWithGoogle()} disabled={authBusy || !firebaseAuth}>
                {authBusy ? "Submitting request…" : "Register with Google (Send request to Admin)"}
              </button>
            </>
          ) : (
            <>
              <form onSubmit={(event) => void loginAsAdminWithGoogle(event)}>
                <div className="auth-section-label">{adminSetupRequired ? "SAVE STATIC ADMIN CODE TO DB" : "ADMINISTRATOR ACCESS"}</div>
                <label>6-digit Admin code
                  <input
                    type="password"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="Enter 6-digit code"
                    value={adminCode}
                    onChange={(event) => setAdminCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                    required
                    minLength={6}
                    maxLength={6}
                  />
                </label>
                {adminSetupRequired && (
                  <label>Confirm 6-digit Admin code
                    <input
                      type="password"
                      inputMode="numeric"
                      autoComplete="new-password"
                      placeholder="Re-enter 6-digit code"
                      value={adminCodeConfirm}
                      onChange={(event) => setAdminCodeConfirm(event.target.value.replace(/\D/g, "").slice(0, 6))}
                      required
                      minLength={6}
                      maxLength={6}
                    />
                  </label>
                )}
                <button className="primary-button full-button" type="submit" disabled={authBusy || !firebaseAuth || adminCode.length !== 6 || (adminSetupRequired && adminCodeConfirm.length !== 6)}>{authBusy ? "Verifying…" : adminSetupRequired ? "Save Admin code & sign in" : "Continue with Google"}</button>
              </form>
            </>
          )}
        </section>
      </div>
    );
  }

  const isAdminUser = status.user?.role === "admin";
  const currentPageTitle = page === "home"
    ? "Overview"
    : page === "admin"
      ? "Admin"
      : page === "equity"
        ? "Index"
        : page === "stocks"
          ? "Stock Options"
          : "Commodity Options";
  const liveBadge = feedStatus === "connected"
    ? (status.upstoxConnected ? "LIVE · UPSTOX" : "LIVE · INDIA MARKETS")
    : feedStatus === "connecting"
      ? "CONNECTING FEED"
      : "MARKET FEED IDLE";
  const canOpenOptions = Boolean(activeChainInstrument);

  return (
    <div className="app-shell">
      <main className="main">
        <header className="topbar">
          <div className="brand topbar-brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div>
          <nav className="main-nav header-nav" aria-label="Main navigation">
            <NavButton active={page === "home"} icon="⌂" label="Overview" onClick={() => choosePage("home")} />
            <NavButton active={page === "equity"} icon="◫" label="Index" onClick={() => choosePage("equity")} />
            <NavButton active={page === "stocks"} icon="▤" label="Stock Options" onClick={() => choosePage("stocks")} />
            <NavButton active={page === "commodity"} icon="◇" label="Commodity Options" onClick={() => choosePage("commodity")} />
            {isAdminUser && <NavButton active={page === "admin"} icon="⛨" label={pendingRequestCount > 0 ? `Admin (${pendingRequestCount})` : "Admin"} onClick={() => choosePage("admin")} />}
          </nav>
          <div className="top-actions">
            <button type="button" className="theme-toggle" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")} aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`} title={`Switch to ${theme === "light" ? "dark" : "light"} theme`}><span aria-hidden="true">{theme === "light" ? "☾" : "☀"}</span><span>{theme === "light" ? "Dark" : "Light"} mode</span></button>
            <span className="mobile-market-status"><i />{displayMarketSession.isLive ? liveBadge : displayMarketSession.statusLabel}</span>
            <span className={`feed-pill ${displayMarketSession.isLive && feedStatus === "connected" ? "feed-live" : ""}`}><i /> {displayMarketSession.isLive ? liveBadge : displayMarketSession.statusLabel}</span>
            <span className="market-time">{marketSession.istTimeLabel}</span>
            <button type="button" className="profile-topbar-btn" onClick={() => setShowProfile(true)} aria-label="Open user profile">
              <span className="profile-topbar-avatar" aria-hidden="true">
                {(status.user?.photoURL || firebaseAuth?.currentUser?.photoURL) ? <img src={status.user?.photoURL ?? firebaseAuth?.currentUser?.photoURL ?? ""} alt="" referrerPolicy="no-referrer" /> : String(status.user?.displayName || status.user?.email || "A").slice(0, 1).toUpperCase()}
              </span>
              <span className="profile-topbar-meta"><b>{status.user?.displayName ?? status.user?.email?.split("@")[0] ?? "Account"}</b><small className={isAdminUser ? "role-admin-text" : "role-user-text"}>{isAdminUser ? "Admin" : "User"}</small></span>
            </button>
            <button className="connect-button" onClick={() => setShowConnect(true)}>{status.upstoxConnected ? "Upstox Account" : "Connect Upstox"} <span>↗</span></button>
          </div>
        </header>

        <section className={`live-algo-top-bar ${liveAlgoExpanded ? "is-expanded" : ""}`} aria-label="Connect to Live Algo">
          <button
            type="button"
            className="live-algo-top-trigger"
            aria-expanded={liveAlgoExpanded}
            onClick={() => setLiveAlgoExpanded((prev) => !prev)}
          >
            <span className="live-algo-top-left">
              <strong>Connect to Live Algo</strong>
              <span className="live-algo-top-summary">
                <span className={status.upstoxConnected ? "positive" : ""}>
                  1. Upstox: {status.upstoxConnected ? "Connected & Ready" : "Not connected"}
                </span>
                <span aria-hidden="true">·</span>
                <span className={liveUpstoxTrading && status.upstoxConnected ? "positive" : ""}>
                  2. Live Options: {liveUpstoxTrading && status.upstoxConnected ? "Enabled" : "Off (Paper ₹5L)"}
                </span>
              </span>
            </span>
            <span className="live-algo-expand-cue">
              {liveAlgoExpanded ? "Hide details ▴" : "Expand ▾"}
            </span>
          </button>

          {liveAlgoExpanded && (
            <div className="live-algo-expanded-body">
              <div className="live-algo-step">
                <div className="live-algo-step-info">
                  <span className="live-algo-step-num">1</span>
                  <div>
                    <b>Connect to Upstox Account</b>
                    <small>
                      {status.upstoxConnected
                        ? `Connected${status.profile?.user_id ? ` (${status.profile.user_id})` : ""} — ready to perform live algo trades during NSE/BSE hours.`
                        : "Link your Upstox broker account so the engine is ready to place live algo trades."}
                    </small>
                  </div>
                </div>
                <button
                  type="button"
                  className={status.upstoxConnected ? "secondary-button" : "primary-button"}
                  onClick={() => setShowConnect(true)}
                >
                  {status.upstoxConnected ? "Upstox Account" : "Connect Upstox"} <span>→</span>
                </button>
              </div>

              <div className="live-algo-step-divider" aria-hidden="true" />

              <div className="live-algo-step">
                <div className="live-algo-step-info">
                  <span className="live-algo-step-num">2</span>
                  <div>
                    <b>Enable Live Options Trading</b>
                    <small>
                      {liveUpstoxTrading && status.upstoxConnected
                        ? "Live options execution is active — qualified 1:3+ setups execute in your Upstox account."
                        : status.upstoxConnected
                          ? "Toggle on to execute live index options in Upstox; leave off to run on ₹5,00,000 Paper."
                          : "Connect Upstox in Step 1 first to enable live index options execution."}
                    </small>
                  </div>
                </div>
                <label className="toggle-control live-algo-inline-toggle">
                  <input
                    aria-label="Enable live options trading in Upstox account"
                    type="checkbox"
                    checked={liveUpstoxTrading && Boolean(status.upstoxConnected)}
                    onChange={(event) => toggleLiveUpstoxTrading(event.target.checked)}
                  />
                  <span className="toggle" />
                  <span className="live-algo-toggle-label">
                    {liveUpstoxTrading && status.upstoxConnected ? "Live ON" : "Live OFF"}
                  </span>
                </label>
              </div>
            </div>
          )}
        </section>

        {pageError && <div className="page-error" role="alert">{pageError}<button onClick={() => setPageError("")} aria-label="Dismiss error">×</button></div>}

        {page === "admin" && isAdminUser ? (
          <AdminPage
            currentUid={status.user?.uid ?? ""}
            firebaseAuth={firebaseAuth}
            onPendingCountChange={setPendingRequestCount}
            onToast={setMessage}
          />
        ) : page === "home" ? (
          <HomePage
            status={status}
            positions={positions}
            closedTrades={closedTrades}
            closedPaperMarketTrades={closedPaperMarketTrades}
            onReviewTrade={(source, id, review) => {
              if (source === "index") setClosedTrades((current) => current.map((trade) => trade.id === id ? { ...trade, modelReview: review } : trade));
              else setClosedPaperMarketTrades((current) => current.map((trade) => trade.id === id ? { ...trade, modelReview: review } : trade));
            }}
            paperBalance={paperBalance}
            totalPaperGain={totalPaperGain}
            marketSession={marketSession}
            readyStrategyCount={readyStrategyCount}
            instruments={groupInstruments.equity}
            quotes={indexQuotes}
            pendingRequestCount={pendingRequestCount}
            requestingAccess={requestingUpstoxAccess}
            onRequestAccess={() => void requestUpstoxAccess()}
            onConnect={() => setShowConnect(true)}
            onNavigate={choosePage}
            onRefreshStatus={() => void refreshStatus(true, false)}
            neuralCoreProps={{
              marketSession,
              strategies: preparedStrategies,
              decisions: indexDecisions,
              totalIndexCount: groupInstruments.equity.length,
              candlesLoadedCount,
              totalLabeledTicks,
              openPositionsCount: positions.length,
              paperBalance,
              liveExecutionActive: Boolean(liveUpstoxTrading && status.upstoxConnected),
              marketGroup: "equity",
              engineLoops,
              feedStatus,
              authenticated: Boolean(status.authenticated),
              upstoxConnected: Boolean(status.upstoxConnected),
              quoteFresh,
              instrumentCount: groupInstruments.equity.length,
              modelCount: modelSetRef.current.size,
              marketOpenPositionsCount: paperMarketPositions.filter((item) => item.group === "stocks" || item.group === "commodity").length,
            }}
          />
        ) : (
          <div className="content">
            <div className="page-heading">
              <div><div className="eyebrow">{page === "equity" ? "INDIA MARKETS · INDEX" : page === "stocks" ? "INDIA MARKETS · NSE / BSE STOCK OPTIONS" : "INDIA MARKETS · MCX COMMODITY OPTIONS"}</div><h1>{currentPageTitle}</h1><p>{status.upstoxConnected ? "Live quotes and candles from your connected Upstox broker feed." : "Automatic live quotes and official Upstox candlestick data — no broker login required."}</p></div>
              <div className="heading-actions">
                <button className="secondary-button" onClick={() => void refreshStatus()}>↻ <span>Refresh</span></button>
              </div>
            </div>

            {page === "equity" && (
              <section className="instrument-strip" aria-label="Index instruments">
                {activeInstruments.map((item) => <InstrumentCard key={item.instrumentKey} item={item} active={selectedKey === item.instrumentKey} onClick={() => setSelectedKey(item.instrumentKey)} quote={quote?.instrumentKey === item.instrumentKey ? quote : indexQuotes?.[item.instrumentKey] ?? null} trail={quoteTrails[item.instrumentKey] ?? []} />)}
                {catalogLoading && <span className="empty-search">Loading indices…</span>}
                {!catalogLoading && activeInstruments.length === 0 && <span className="empty-search">No index instruments found.</span>}
              </section>
            )}

            {page === "equity" && activeInstrument && (
            <section className="instrument-summary">
              <div className="instrument-title">
                <div className="symbol-badge">{activeInstrument?.symbol?.slice(0, 2) ?? "—"}</div>
                <div><h2>{activeInstrument?.name ?? "Select an instrument"}</h2><span>{activeInstrument?.symbol ?? "—"} <i className="bullet" /> {activeInstrument?.exchange ?? "—"}</span></div>
              </div>
              <div className="quote">
                <strong>{quote ? `₹${fmtPrice(quote.lastPrice)}` : "—"}</strong>
                <span className={quoteChange === null ? "muted" : quoteChange >= 0 ? "positive" : "negative"}>
                  {quoteChange === null ? "Loading live quote…" : `${quoteChange >= 0 ? "▲" : "▼"} ₹${fmtPrice(Math.abs(quoteChange))} (${changePercent?.toFixed(2) ?? "—"}%)`}
                </span>
              </div>
              <div className="quote-stats">
                <Stat label="DAY HIGH" value={quote?.high === null || quote?.high === undefined ? "—" : `₹${fmtPrice(quote.high)}`} />
                <Stat label="DAY LOW" value={quote?.low === null || quote?.low === undefined ? "—" : `₹${fmtPrice(quote.low)}`} />
                <Stat label="OPEN INTEREST Δ" value={quote?.openInterest !== null && quote?.openInterest !== undefined && quote.previousOpenInterest !== null ? fmtCompact(quote.openInterest - quote.previousOpenInterest) : "—"} />
                <Stat label="VOLUME" value={quote?.volume === null || quote?.volume === undefined ? "—" : fmtCompact(quote.volume)} />
                {renderOiFlow("CALL OI CHANGE", callOiChange, "call", callOi.changePct)}
                {renderOiFlow("PUT OI CHANGE", putOiChange, "put", putOi.changePct)}
                <div className="oi-flow-stat"><span className="oi-flow-label">PCR (PUT / CALL OI)</span><b>{putCallRatio === null ? "—" : putCallRatio.toFixed(2)}</b></div>
              </div>
              <div className="option-oi-actions instrument-summary-actions">
                <button type="button" className="secondary-button pnl-trend-action" onClick={() => activeInstrument && setPnlTrendSelection({ group: "equity", instrumentKey: activeInstrument.instrumentKey, symbol: activeInstrument.symbol, name: activeInstrument.name })}>↗ <span>P&amp;L trend</span></button>
                <button type="button" className="secondary-button option-oi-chain-action" disabled={!status.upstoxConnected || !activeChainInstrument} title={status.upstoxConnected ? "Open the selected index option chain" : "Connect Upstox to view the option chain"} onClick={() => setShowChain(true)}>▦ <span>Option chain</span></button>
              </div>
            </section>
            )}

            {page === "stocks" && (
              <section className="panel underlying-selector" aria-label="Option-chain underlying">
                <div className="panel-head"><div><h3>{page === "stocks" ? "Choose stock" : "Choose commodity"}</h3><span className="panel-subtitle">Top 5 OI/volume leaders · remaining stocks stay in the strategy scan</span></div><span className="position-count">TOP {topStockUnderlyingOptions.length} / {activeUnderlyingOptions.length} STOCKS</span></div>
                <div className="underlying-chip-list">
                  {topStockUnderlyingOptions.map((item) => { const live = indexQuotes[item.instrumentKey]; return <button type="button" key={item.instrumentKey} className={`underlying-chip ${activeChainInstrument?.instrumentKey === item.instrumentKey ? "active" : ""}`} onClick={() => setSelectedUnderlyingKey(item.instrumentKey)}><span className="underlying-chip-main"><b>{item.symbol}</b><small>{item.exchange || item.segment || "Options"}</small></span><span className="underlying-chip-market"><strong>{live ? fmtInr(live.lastPrice) : "—"}</strong><small className={live?.netChange == null ? "muted" : live.netChange >= 0 ? "positive" : "negative"}>{live?.netChange == null ? "Waiting for quote" : `${live.netChange >= 0 ? "+" : ""}${fmtPrice(live.netChange)}`}</small><MiniSparkline values={quoteTrails[item.instrumentKey] ?? []} /></span></button>; })}
                  {catalogLoading && <span className="empty-search">Loading underlyings…</span>}
                  {!catalogLoading && activeUnderlyingOptions.length === 0 && <span className="empty-search">No option underlyings found in the current instrument master.</span>}
                </div>
              </section>
            )}

            {page === "commodity" && (
              <section className="panel commodity-futures-panel" aria-label="MCX next-expiry futures prices">
                <div className="panel-head"><div><h3>MCX Futures · Next Expiry</h3><span className="panel-subtitle">Live futures prices · automatically rolls to the next unexpired futures contract</span></div><span className="position-count">UPSTOX MARKET DATA</span></div>
                <div className="commodity-futures-grid">
                  {commodityFutures.filter((contract) => {
                    const allowedProducts = ["CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM", "COPPER"];
                    const candidates = [contract.underlyingSymbol, contract.symbol, contract.name]
                      .filter((value): value is string => Boolean(value))
                      .map((value) => value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                    return allowedProducts.some((product) => candidates.some((candidate) => candidate === product || candidate.startsWith(product)));
                  }).map((contract) => {
                    const symbolCandidates = [contract.underlyingSymbol, contract.symbol, contract.name]
                      .filter((value): value is string => Boolean(value))
                      .map((value) => value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                    const label = contract.name || contract.underlyingSymbol || contract.symbol;
                    const liveQuote = commodityFutureQuotes[contract.instrumentKey] ?? null;
                    const fresh = Boolean(liveQuote && Number.isFinite(liveQuote.lastPrice) && liveQuote.lastPrice > 0
                      && Number.isFinite(liveQuote.receivedAt) && Date.now() - liveQuote.receivedAt <= 60_000);
                    const matchingUnderlying = activeUnderlyingOptions
                      .map((item) => {
                        const underlying = (item.underlyingSymbol || item.symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
                        const matched = symbolCandidates.some((candidate) => candidate === underlying
                          || candidate.startsWith(underlying) || underlying.startsWith(candidate));
                        return matched ? { item, length: underlying.length } : null;
                      })
                      .filter((match): match is { item: Instrument; length: number } => match !== null)
                      .sort((left, right) => right.length - left.length)[0]?.item ?? null;
                    return <button
                      type="button"
                      className={`commodity-future-tile ${selectedCommodityFuture?.instrumentKey === contract.instrumentKey ? "is-selected" : ""}`}
                      key={contract.instrumentKey}
                      aria-pressed={selectedCommodityFuture?.instrumentKey === contract.instrumentKey}
                      onClick={() => {
                        setSelectedCommodityFutureKey(contract.instrumentKey);
                        setSelectedUnderlyingKey(matchingUnderlying?.instrumentKey ?? "");
                      }}
                    >
                      <span className="commodity-future-topline"><b>{label}</b><strong>{fresh ? fmtInr(liveQuote?.lastPrice) : commodityFuturesLoading ? "Loading…" : "—"}</strong></span>
                      <small>FUT {contract.expiry ?? "—"} · OPT {matchingUnderlying?.expiry ?? "—"}{fresh && liveQuote?.netChange !== null && liveQuote?.netChange !== undefined ? ` · ${liveQuote.netChange >= 0 ? "▲" : "▼"} ₹${fmtPrice(Math.abs(liveQuote.netChange))}` : ""}</small>
                    </button>;
                  })}
                  {!commodityFuturesLoading && commodityFutures.length === 0 && <span className="empty-search">No active MCX futures contracts found.</span>}
                </div>
                <div className="commodity-actions-row" aria-label="Commodity analysis actions">
                  <div className="commodity-actions-copy">
                    <b>Commodity analysis</b>
                    <small>{commodityPnlInstrument ? `Selected: ${commodityPnlInstrument.name || commodityPnlInstrument.symbol}` : "Waiting for MCX futures catalog"}</small>
                  </div>
                  <div className="option-oi-actions">
                    <button
                      type="button"
                      className="secondary-button pnl-trend-action"
                      disabled={!commodityPnlInstrument}
                      onClick={() => commodityPnlInstrument && setPnlTrendSelection({
                        group: "commodity",
                        instrumentKey: commodityPnlInstrument.instrumentKey,
                        symbol: commodityPnlInstrument.symbol,
                        name: commodityPnlInstrument.name || commodityPnlInstrument.symbol,
                      })}
                    >↗ <span>P&amp;L trend</span></button>
                    <button
                      type="button"
                      className="secondary-button option-oi-chain-action"
                      disabled={!status.upstoxConnected || !activeChainInstrument}
                      title={!status.upstoxConnected ? "Connect Upstox to view the option chain" : !activeChainInstrument ? "No MCX option contracts are available in the instrument catalog" : "Open the selected MCX option chain"}
                      onClick={() => {
                        if (!activeChainInstrument) return;
                        setSelectedUnderlyingKey(activeChainInstrument.instrumentKey);
                        setShowChain(true);
                      }}
                    >▦ <span>Option chain</span></button>
                  </div>
                  {!activeChainInstrument && <small className="commodity-actions-note">Option chain will be enabled when MCX option contracts are available.</small>}
                </div>
              </section>
            )}



            {page === "commodity" && selectedCommodityFuture && (
              <section className="instrument-summary commodity-instrument-summary" aria-label="Selected MCX futures instrument details">
                {(() => {
                  const selectedQuote = commodityFutureQuotes[selectedCommodityFuture.instrumentKey] ?? null;
                  const changePercent = selectedQuote?.netChange !== null && selectedQuote?.netChange !== undefined
                    && selectedQuote.previousClose !== null && selectedQuote.previousClose !== undefined
                    && selectedQuote.previousClose !== 0
                    ? selectedQuote.netChange / selectedQuote.previousClose * 100
                    : null;
                  return (
                    <>
                      <div className="instrument-title">
                        <div className="symbol-badge">{selectedCommodityFuture.symbol?.slice(0, 2) ?? "MCX"}</div>
                        <div>
                          <h2>{selectedCommodityFuture.name || selectedCommodityFuture.symbol}</h2>
                          <span>{selectedCommodityFuture.symbol} <i className="bullet" /> {selectedCommodityFuture.exchange || "MCX"} <i className="bullet" /> FUTURES <i className="bullet" /> EXPIRY {selectedCommodityFuture.expiry || "—"}</span>
                        </div>
                      </div>
                      <div className="quote">
                        <strong>{selectedQuote ? `₹${fmtPrice(selectedQuote.lastPrice)}` : "—"}</strong>
                        <span className={selectedQuote?.netChange == null ? "muted" : selectedQuote.netChange >= 0 ? "positive" : "negative"}>
                          {selectedQuote?.netChange == null ? "Waiting for live quote…" : `${selectedQuote.netChange >= 0 ? "▲" : "▼"} ₹${fmtPrice(Math.abs(selectedQuote.netChange))} (${changePercent === null ? "—" : `${changePercent.toFixed(2)}%`})`}
                        </span>
                      </div>
                      <div className="quote-stats">
                        <Stat label="DAY HIGH" value={selectedQuote?.high == null ? "—" : `₹${fmtPrice(selectedQuote.high)}`} />
                        <Stat label="DAY LOW" value={selectedQuote?.low == null ? "—" : `₹${fmtPrice(selectedQuote.low)}`} />
                        <Stat label="OPEN INTEREST Δ" value={selectedQuote?.openInterest != null && selectedQuote.previousOpenInterest != null ? fmtCompact(selectedQuote.openInterest - selectedQuote.previousOpenInterest) : "—"} />
                        <Stat label="VOLUME" value={selectedQuote?.volume == null ? "—" : fmtCompact(selectedQuote.volume)} />
                        <Stat label="LOT SIZE" value={String(selectedCommodityFuture.lotSize || "—")} />
                        <Stat label="LAST TRADE" value={formatTime(selectedQuote?.lastTradeTime ?? null)} />
                      </div>
                    </>
                  );
                })()}
              </section>
            )}

            {page === "stocks" && activeChainInstrument && (
              <section className="instrument-summary option-oi-summary" aria-label="Selected underlying option open-interest change">
                <div className="instrument-title">
                  <div className="symbol-badge">{activeChainInstrument?.symbol?.slice(0, 2) ?? "MCX"}</div>
                  <div><h2>{activeChainInstrument?.symbol ?? "Commodity options"}</h2><span>OPTION OPEN INTEREST FLOW</span></div>
                </div>
                <div className="quote-stats">
                  {renderOiFlow("CALL OI CHANGE", callOiChange, "call")}
                  {renderOiFlow("PUT OI CHANGE", putOiChange, "put")}
                  <div className="oi-flow-stat"><span className="oi-flow-label">PCR (PUT / CALL OI)</span><b>{putCallRatio === null ? "—" : putCallRatio.toFixed(2)}</b></div>
                </div>
                {commodityOiDataNote && <small className="oi-flow-data-note">{commodityOiDataNote}</small>}
                <div className="option-oi-actions">
                  <button type="button" className="secondary-button pnl-trend-action" disabled={!activeChainInstrument} onClick={() => activeChainInstrument && setPnlTrendSelection({ group: currentGroup, instrumentKey: activeChainInstrument.instrumentKey, symbol: activeChainInstrument.symbol, name: activeChainInstrument.name || activeChainInstrument.symbol })}>↗ <span>P&amp;L trend</span></button>
                  <button type="button" className="secondary-button option-oi-chain-action" disabled={!status.upstoxConnected || !activeChainInstrument} title={!status.upstoxConnected ? "Connect Upstox to view the option chain" : !activeChainInstrument ? "Commodity instruments are still loading" : "Open the selected underlying option chain"} onClick={() => setShowChain(true)}>▦ <span>Open option chain</span></button>
                </div>
              </section>
            )}

            <NeuralNetworkCore
              marketSession={displayMarketSession}
              strategies={preparedStrategies}
              decisions={indexDecisions}
              totalIndexCount={groupInstruments.equity.length}
              candlesLoadedCount={candlesLoadedCount}
              totalLabeledTicks={totalLabeledTicks}
              openPositionsCount={positions.length}
              paperBalance={paperBalance}
              liveExecutionActive={Boolean(liveUpstoxTrading && status.upstoxConnected)}
              marketGroup={currentGroup}
              engineLoops={engineLoops}
              feedStatus={feedStatus}
              authenticated={Boolean(status.authenticated)}
              upstoxConnected={Boolean(status.upstoxConnected)}
              quoteFresh={currentGroup === "commodity"
                ? Boolean(selectedCommodityFuture && commodityFutureQuotes[selectedCommodityFuture.instrumentKey] && Date.now() - commodityFutureQuotes[selectedCommodityFuture.instrumentKey].receivedAt < 60_000)
                : Boolean(quote && Date.now() - quote.receivedAt < 60_000)}
              instrumentCount={activeInstruments.length}
              modelCount={modelSetRef.current.size}
              marketOpenPositionsCount={paperMarketPositions.filter((item) => item.group === currentGroup).length}
              selectedCommodity={currentGroup === "commodity" && selectedCommodityFuture ? {
                label: selectedCommodityFuture.name || selectedCommodityFuture.symbol,
                expiry: selectedCommodityFuture.expiry ?? "—",
                price: commodityFutureQuotes[selectedCommodityFuture.instrumentKey]?.lastPrice ?? null,
                netChange: commodityFutureQuotes[selectedCommodityFuture.instrumentKey]?.netChange ?? null,
                candlesLoaded: selectedCommodityFutureCandles.length,
                model: modelSetRef.current.get(selectedCommodityFuture.instrumentKey)?.snapshot() ?? null,
                analysis: selectedCommodityFutureAnalysis,
              } : null}
            />

            {(page === "equity" || page === "stocks" || page === "commodity") && (
            <section className="panel unified-algo-panel" aria-label="Algo and Paper Trade">
              <div className="algo-live-header">
                <div className="algo-live-title">
                  <h3>Algo &amp; Paper Trade</h3>
                  <span className="panel-subtitle">
                    {liveUpstoxTrading && status.upstoxConnected
                      ? `Live Upstox Algo active · ${currentGroup === "equity" ? "Index" : currentGroup === "stocks" ? "Stock Options" : "Commodity Options"}`
                      : displayMarketSession.isLive
                        ? `Live ${currentGroup === "commodity" ? "MCX" : "NSE/BSE"} session · autonomous 1:3+ paper options`
                        : `Standby (${displayMarketSession.nextOpenLabel}) · ${currentGroup === "equity" ? "Index" : currentGroup === "stocks" ? "Stock Options" : "Commodity Options"} paper P&L`}
                  </span>
                </div>

                <div className="algo-header-metrics" aria-label="Paper capital and live profit and loss">
                  <div className="algo-hdr-stat">
                    <span>Paper Balance</span>
                    <b>₹{fmtPrice(paperBalance)}</b>
                  </div>
                  <div className="algo-hdr-stat">
                    <span>Start Capital</span>
                    <b>₹{INITIAL_PAPER_BALANCE.toLocaleString("en-IN")}</b>
                  </div>
                  <div className="algo-hdr-stat">
                    <span>Available Capital</span>
                    <b>₹{fmtPrice(availablePaperCapital)}</b>
                  </div>
                  <div className="algo-hdr-stat algo-hdr-pnl">
                    <span>Live P&amp;L</span>
                    <b className={totalPaperGain > 0 ? "positive" : totalPaperGain < 0 ? "negative" : ""}>
                      {totalPaperGain >= 0 ? "+" : ""}₹{fmtPrice(totalPaperGain)}
                      <small> ({totalPaperGainPct >= 0 ? "+" : ""}{totalPaperGainPct.toFixed(2)}%)</small>
                    </b>
                  </div>
                </div>
              </div>

              {currentGroup === "equity" ? (
              <div className="index-gains-grid live-curved-grid" aria-label="Live per-index profit and loss tiles">
                {activeIndexTileInstruments.length === 0 ? (
                  <div className="empty-positions">Index tiles appear here after an index paper trade is opened or closed.</div>
                ) : activeIndexTileInstruments.map((item) => {
                  const idxClosed = closedTrades.filter(
                    (t) => t.underlyingKey === item.instrumentKey || t.underlyingSymbol === item.symbol,
                  );
                  const idxOpen = positions.filter((p) => p.underlyingKey === item.instrumentKey);
                  const idxRealized = idxClosed.reduce((s, t) => s + t.pnl, 0);
                  const idxOpenPnl = idxOpen.reduce((s, p) => s + (p.currentPrice - p.entry) * p.quantity, 0);
                  const idxNetPnl = Number((idxRealized + idxOpenPnl).toFixed(2));
                  const idxPct = (idxNetPnl / INITIAL_PAPER_BALANCE) * 100;
                  const idxQuote = quote?.instrumentKey === item.instrumentKey
                    ? quote
                    : indexQuotes?.[item.instrumentKey] ?? null;
                  const idxSpotChangePct = idxQuote && idxQuote.previousClose && idxQuote.previousClose > 0 && idxQuote.netChange !== null
                    ? (idxQuote.netChange / idxQuote.previousClose) * 100
                    : null;
                  const idxCandles = indexCandlesRef.current.get(item.instrumentKey) ?? [];
                  const sparkSeries = idxCandles.slice(-18).map((c) => c.close);
                  const sparkPoints = (() => {
                    if (sparkSeries.length < 2) return "0,20 120,20";
                    const minVal = Math.min(...sparkSeries);
                    const maxVal = Math.max(...sparkSeries);
                    const span = Math.max(1e-6, maxVal - minVal);
                    return sparkSeries
                      .map((v, i) => {
                        const x = (i / (sparkSeries.length - 1)) * 120;
                        const y = 30 - ((v - minVal) / span) * 24;
                        return `${x.toFixed(1)},${y.toFixed(1)}`;
                      })
                      .join(" ");
                  })();
                  const toneClass = idxNetPnl > 0 ? "is-profit" : idxNetPnl < 0 ? "is-loss" : "is-flat";
                  const strokeColor = idxNetPnl > 0
                    ? "#34d399"
                    : idxNetPnl < 0
                      ? "#fb7185"
                      : idxSpotChangePct !== null && idxSpotChangePct >= 0
                        ? "#38bdf8"
                        : "#64748b";
                  const isSelected = selectedKey === item.instrumentKey;
                  return (
                    <button
                      type="button"
                      className={`live-curved-tile ${toneClass} ${isSelected ? "is-selected" : ""}`}
                      key={item.instrumentKey}
                      onClick={() => setSelectedKey(item.instrumentKey)}
                    >
                      <div className="lct-head">
                        <div className="lct-symbol-wrap">
                          <b>{item.symbol}</b>
                          <span className="lct-spot">
                            {idxQuote ? `₹${fmtPrice(idxQuote.lastPrice)}` : "—"}
                          </span>
                        </div>
                        <span className={`lct-live-state ${idxOpen.length > 0 || marketSession.isLive ? "is-active" : ""}`}>
                          {marketSession.isLive && feedStatus === "connected" && <i aria-hidden="true" />}
                          {idxOpen.length > 0 ? `${idxOpen.length} Open` : marketSession.isLive ? "Live" : "Standby"}
                        </span>
                      </div>

                      <div className="lct-pnl-block">
                        <strong className={idxNetPnl > 0 ? "positive" : idxNetPnl < 0 ? "negative" : ""}>
                          {idxNetPnl >= 0 ? "+" : ""}₹{fmtPrice(idxNetPnl)}
                        </strong>
                        <span className={idxNetPnl > 0 ? "positive" : idxNetPnl < 0 ? "negative" : "muted"}>
                          {idxPct >= 0 ? "+" : ""}{idxPct.toFixed(2)}%
                        </span>
                      </div>

                      <svg className="lct-spark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true">
                        <polyline
                          fill="none"
                          stroke={strokeColor}
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          points={sparkPoints}
                        />
                      </svg>

                      <div className="lct-foot">
                        <span>{idxClosed.length} closed</span>
                        <span aria-hidden="true">·</span>
                        <span className={idxSpotChangePct === null ? "muted" : idxSpotChangePct >= 0 ? "positive" : "negative"}>
                          {idxSpotChangePct === null ? "Spot —" : `Spot ${idxSpotChangePct >= 0 ? "+" : ""}${idxSpotChangePct.toFixed(2)}%`}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
              ) : (
                <div className="index-gains-grid live-curved-grid" aria-label="Per-market paper trade tiles">
                  {activePaperTradeBuckets.length === 0 ? (
                    <div className="empty-positions">No {currentGroup === "stocks" ? "stock" : "commodity"} paper trades yet. Tiles will appear automatically when this market records its first open or closed trade.</div>
                  ) : activePaperTradeBuckets.map((bucket) => (
                    <article className={`live-curved-tile ${bucket.pnl > 0 ? "is-profit" : bucket.pnl < 0 ? "is-loss" : "is-flat"}`} key={bucket.name}>
                      <div className="lct-head">
                        <div className="lct-symbol-wrap"><b>{bucket.name}</b><span className="lct-spot">{currentGroup === "stocks" ? "STOCK OPTIONS" : "MCX OPTIONS"}</span></div>
                        <span className="lct-live-state">{bucket.openCount} OPEN</span>
                      </div>
                      <div className="lct-pnl-block"><strong className={bucket.pnl >= 0 ? "positive" : "negative"}>{bucket.pnl >= 0 ? "+" : ""}₹{fmtPrice(bucket.pnl)}</strong><span>{bucket.pnl === 0 ? "No net P&L" : "Net paper P&L"}</span></div>
                      <div className="lct-foot"><span>{bucket.openCount} open</span><span>{bucket.closedCount} closed</span></div>
                    </article>
                  ))}
                </div>
              )}
            </section>
            )}

            {(page === "stocks" || page === "commodity") && (
              <section className="panel positions-panel" aria-label="Stock and commodity paper trades">
                <div className="panel-head">
                  <div>
                    <h3>{page === "stocks" ? "Stock Options" : "Commodity Options"} Paper Trades</h3>
                    <span className="panel-subtitle">
                      OI-ranked candidates · 5m breakout + daily trend confirmation · 1:3 risk/reward · paper only
                    </span>
                  </div>
                  <span className="position-count">
                    {paperMarketPositions.filter((item) => item.group === (page === "stocks" ? "stocks" : "commodity")).length} OPEN · PAPER ONLY
                  </span>
                </div>
                {paperMarketPositions.filter((item) => item.group === (page === "stocks" ? "stocks" : "commodity")).length === 0 ? (
                  <div className="empty-positions">
                    No active trades. The scanner ranks liquid contracts using live OI change and volume, then requires fresh quotes, 5-minute price structure and an agreeing daily trend. Missing OI or history blocks entry.
                  </div>
                ) : (
                  <div className="index-gains-grid live-curved-grid" aria-label="Active paper trade tiles">
                    {paperMarketPositions.filter((item) => item.group === (page === "stocks" ? "stocks" : "commodity")).map((position) => {
                      const pnl = (position.currentPrice - position.entry) * position.quantity * (position.side === "LONG" ? 1 : -1);
                      return (
                        <article className={`live-curved-tile ${pnl >= 0 ? "is-profit" : "is-loss"}`} key={position.id}>
                          <div className="lct-head">
                            <div className="lct-symbol-wrap">
                              <b>{position.symbol}</b>
                              <span className="lct-spot">{position.optionType} {position.strikePrice ? fmtPrice(position.strikePrice) : ""} · {position.expiry ?? "—"}</span>
                            </div>
                            <span className="lct-live-state is-active">PAPER · {position.side}</span>
                          </div>
                          <div className="lct-pnl-block">
                            <strong className={pnl >= 0 ? "positive" : "negative"}>{pnl >= 0 ? "+" : ""}₹{fmtPrice(pnl)}</strong>
                            <span>{position.quantity} qty · {position.exchange}</span>
                          </div>
                          <div className="lct-foot">
                            <span>Entry ₹{fmtPrice(position.entry)}</span>
                            <span>LTP ₹{fmtPrice(position.currentPrice)}</span>
                          </div>
                          <div className="lct-foot">
                            <span className="negative">SL ₹{fmtPrice(position.stop)}</span>
                            <span className="positive">TGT ₹{fmtPrice(position.target)}</span>
                          </div>
                          <div className="lct-foot">
                            <span>OI {position.openInterest ? fmtCompact(position.openInterest) : "—"}</span>
                            <span>OI Δ {position.oiChange !== undefined ? fmtCompact(position.oiChange) : "—"}</span>
                            <span>Vol {position.volume ? fmtCompact(position.volume) : "—"}</span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
                {closedPaperMarketTrades.filter((trade) => trade.group === (page === "stocks" ? "stocks" : "commodity")).length > 0 && (
                  <>
                    <div className="panel-head">
                      <div><h3>Paper Trade History</h3><span className="panel-subtitle">Latest 50 shown · {closedPaperMarketTrades.filter((trade) => trade.group === (page === "stocks" ? "stocks" : "commodity")).length} saved · up to 500 retained per account</span></div>
                    </div>
                    <div className="position-list paper-history-list">
                      {closedPaperMarketTrades.filter((trade) => trade.group === (page === "stocks" ? "stocks" : "commodity")).slice(0, 50).map((trade) => (
                        <div className="position-row option-pos-row" key={trade.id}>
                          <div><b>{trade.symbol}</b><small className="muted"> PAPER · {trade.optionType} {trade.strikePrice ? fmtPrice(trade.strikePrice) : ""} · {trade.side} · {trade.quantity} qty</small></div>
                          <span className="tag-neutral">{trade.exitReason === "TARGET" ? "TARGET HIT" : trade.exitReason === "DAILY_SESSION_CLOSE" ? "DAILY CLOSE" : trade.exitReason === "EXPIRED_CONTRACT" ? "CONTRACT EXPIRED" : "STOP LOSS"}</span>
                          <span>Entry ₹{fmtPrice(trade.entry)}</span>
                          <span>Exit ₹{fmtPrice(trade.exitPrice)}</span>
                          <span className={trade.pnl >= 0 ? "positive" : "negative"}><b>{trade.pnl >= 0 ? "+" : ""}₹{fmtPrice(trade.pnl)}</b></span>
                          <span className="muted">{formatTime(trade.closedAt)} IST</span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}

                        {page === "equity" && (
            <section className="panel positions-panel">
              <div className="panel-head">
                <div>
                  <h3>Open Auto Index Option Trades</h3>
                  <span className="panel-subtitle">
                    {marketSession.isLive
                      ? "Live market active — models scan saved strategies & combinations for automatic 1:3+ option entries"
                      : "Market closed — models have prepared & safely saved historical strategies; auto-trades start at 09:15 IST"}
                  </span>
                </div>
                <span className="position-count">{marketSession.isLive ? `${positions.length} OPEN` : "MARKET CLOSED"}</span>
              </div>
              {!marketSession.isLive && positions.length === 0 ? (
                <div className="market-standby-box">
                  <b>Indian Markets Currently Closed ({marketSession.istTimeLabel})</b>
                  <p>
                    No paper or live trades are opened outside NSE/BSE live hours (Mon–Fri, 09:15–15:30 IST).
                    Models have analyzed historical candles across {readyStrategyCount} of {groupInstruments.equity.length || 5} indices and saved strategies safely.
                    Once the live market opens ({marketSession.nextOpenLabel}), all combinations will be evaluated automatically from your ₹5,00,000 paper balance.
                  </p>
                </div>
              ) : positions.length === 0 ? (
                <div className="empty-positions">Live market is active. Models are scanning saved strategies and live combinations for aligned 1:3+ setups across NIFTY, SENSEX, BANKNIFTY, MIDCPNIFTY &amp; FINNIFTY.</div>
              ) : (
                <div className="position-list">
                  {positions.map((position) => {
                    const pnl = (position.currentPrice - position.entry) * position.quantity;
                    const currR = position.riskPerUnit > 0 ? (position.currentPrice - position.entry) / position.riskPerUnit : 0;
                    return (
                      <div className="position-row option-pos-row" key={position.id}>
                        <div>
                          <b>{position.tradingSymbol}</b>
                          <small className="muted"> {position.mode === "LIVE_UPSTOX" ? `LIVE #${position.brokerOrderId ?? ""}` : "PAPER AUTO"} · {position.quantity} qty</small>
                        </div>
                        <span className={position.mode === "LIVE_UPSTOX" ? "live-algo-pill" : "tag-neutral"}>
                          {position.optionType} · 1:{position.targetR}{position.enhanced ? "+" : ""}
                        </span>
                        <span>Entry ₹{fmtPrice(position.entry)}</span>
                        <span>LTP <b>₹{fmtPrice(position.currentPrice)}</b></span>
                        <span className="negative">SL ₹{fmtPrice(position.activeStop)}</span>
                        <span className="positive">TGT ₹{fmtPrice(position.activeTarget)}</span>
                        <span className={pnl >= 0 ? "positive" : "negative"}>
                          <b>{pnl >= 0 ? "+" : ""}₹{fmtPrice(pnl)}</b> ({currR >= 0 ? "+" : ""}{currR.toFixed(1)}R)
                        </span>
                        <button onClick={() => closePosition(position)}>Close</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
            )}

            {closedTrades.length > 0 && (
              <section className="panel positions-panel">
                <div className="panel-head">
                  <div>
                    <h3>Auto-Closed Option Trades</h3>
                    <span className="panel-subtitle">Completed 1:3 / Enhanced &gt;1:3 / Trailing Stop trades</span>
                  </div>
                  <span className={realizedPnl >= 0 ? "paper-pill" : "blocked-count"}>{realizedPnl >= 0 ? "+" : ""}₹{fmtPrice(realizedPnl)}</span>
                </div>
                <div className="position-list">
                  {closedTrades.map((trade) => (
                    <div className="position-row option-pos-row" key={`${trade.id}-${trade.closedAt}`}>
                      <div>
                        <b>{trade.tradingSymbol}</b>
                        <small className="muted"> {trade.mode === "LIVE_UPSTOX" ? "LIVE UPSTOX" : "PAPER"} · {trade.quantity} qty</small>
                      </div>
                      <span className="tag-neutral">{trade.exitReason}</span>
                      <span>Entry ₹{fmtPrice(trade.entry)}</span>
                      <span>Exit ₹{fmtPrice(trade.exitPrice)}</span>
                      <span className={trade.pnl >= 0 ? "positive" : "negative"}>
                        <b>{trade.pnl >= 0 ? "+" : ""}₹{fmtPrice(trade.pnl)}</b> ({trade.achievedR >= 0 ? "+" : ""}{trade.achievedR}R)
                      </span>
                      <span className="muted">{formatTime(trade.closedAt)} IST</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
        <footer className="footer"><span>ENDLESS LOOP · {currentGroup === "stocks" ? "STOCK OPTIONS" : currentGroup === "commodity" ? "COMMODITY OPTIONS" : "INDEX OPTIONS"}</span><span>{liveUpstoxTrading && status.upstoxConnected ? "Live Upstox Algo Active" : "Auto Paper Options (1:3+)"}</span></footer>
      </main>
      {showChain && activeChainInstrument && <OptionChainModal instrument={activeChainInstrument} price={chainRows.find((row) => Number.isFinite(row.underlyingSpotPrice))?.underlyingSpotPrice ?? (currentGroup === "equity" ? price : null)} rows={chainRows} expiries={chainExpiries} loading={chainLoading} error={chainError} expiry={chainExpiry} onExpiryChange={setChainExpiry} onClose={() => setShowChain(false)} />}
      {showConnect && <ConnectModal status={status} refreshing={refreshingAccount} requestingAccess={requestingUpstoxAccess} oauthConnecting={oauthConnecting} oauthError={oauthError} onRequestAccess={() => void requestUpstoxAccess()} onRefresh={() => void refreshStatus(true, false)} onClose={() => { setOauthError(""); setShowConnect(false); }} onConnect={() => void connectUpstoxOAuth()} />}
      {showProfile && (
        <ProfileModal
          status={status}
          firebaseUser={firebaseAuth?.currentUser ?? null}
          liveUpstoxTrading={liveUpstoxTrading}
          onOpenAdmin={isAdminUser ? () => { setShowProfile(false); choosePage("admin"); } : undefined}
          onOpenUpstox={() => { setShowProfile(false); setShowConnect(true); }}
          onLogout={() => { setShowProfile(false); void logout(); }}
          onClose={() => setShowProfile(false)}
        />
      )}
      {pnlTrendSelection && <PnlTrendModal selection={pnlTrendSelection} indexPositions={positions} indexClosedTrades={closedTrades} marketPositions={paperMarketPositions} marketClosedTrades={closedPaperMarketTrades} quotes={indexQuotes} activeQuote={quote} marketSession={pnlTrendSelection.group === "commodity" ? commodityMarketSession : marketSession} onClose={() => setPnlTrendSelection(null)} />}
      {message && <div className="toast" role="status">{message}</div>}
    </div>
  );
}


type PnlTrendSelection = { group: MarketGroup; instrumentKey: string; symbol: string; name: string };
function PnlTrendModal({ selection, indexPositions, indexClosedTrades, marketPositions, marketClosedTrades, quotes, activeQuote, marketSession, onClose }: {
  selection: PnlTrendSelection;
  indexPositions: AutoOptionPosition[];
  indexClosedTrades: ClosedOptionTrade[];
  marketPositions: PaperMarketPosition[];
  marketClosedTrades: ClosedPaperMarketTrade[];
  quotes: Record<string, Quote>;
  activeQuote: Quote | null;
  marketSession: IndianMarketSession;
  onClose: () => void;
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const normalize = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const isIndex = selection.group === "equity";
  const matches = (trade: { instrumentKey?: string; symbol?: string; name?: string }) => {
    const selected = normalize(selection.symbol);
    const candidates = [trade.symbol, trade.name].filter((value): value is string => Boolean(value)).map(normalize);
    return trade.instrumentKey === selection.instrumentKey || candidates.some((value) => value === selected || value.startsWith(selected) || selected.startsWith(value));
  };
  const openTrades = isIndex ? indexPositions.filter((trade) => trade.underlyingKey === selection.instrumentKey)
    : marketPositions.filter((trade) => trade.group === selection.group && matches(trade));
  const closedTrades = isIndex ? indexClosedTrades.filter((trade) => trade.underlyingKey === selection.instrumentKey || trade.underlyingSymbol === selection.symbol)
    : marketClosedTrades.filter((trade) => trade.group === selection.group && matches(trade));
  const openPnl = openTrades.reduce((sum, trade) => sum + (trade.currentPrice - trade.entry) * trade.quantity * ("side" in trade && trade.side === "SHORT" ? -1 : 1), 0);
  const realized = closedTrades.reduce((sum, trade) => sum + trade.pnl, 0);
  const netPnl = Number((realized + openPnl).toFixed(2));
  const netPct = netPnl / INITIAL_PAPER_BALANCE * 100;
  const idxQuote = activeQuote?.instrumentKey === selection.instrumentKey ? activeQuote : quotes[selection.instrumentKey] ?? null;
  const chronological = [...closedTrades].sort((a, b) => a.closedAt - b.closedAt);
  const firstTime = Math.min(...openTrades.map((trade) => trade.openedAt), ...chronological.map((trade) => trade.openedAt), Date.now() - 1800000);
  const points: { time: number; pnl: number; note: string }[] = [{ time: firstTime - 60000, pnl: 0, note: "Session baseline" }];
  let running = 0;
  for (const trade of chronological) { running = Number((running + trade.pnl).toFixed(2)); points.push({ time: trade.closedAt, pnl: running, note: "Trade closed · " + ("symbol" in trade ? trade.symbol : trade.tradingSymbol) }); }
  points.push({ time: Date.now(), pnl: netPnl, note: openTrades.length ? "Current open-position MTM" : "Current session P&L" });
  const peak = Math.max(0, ...points.map((point) => point.pnl));
  const trough = Math.min(0, ...points.map((point) => point.pnl));
  const winCount = closedTrades.filter((trade) => trade.pnl > 0).length;
  const winRate = closedTrades.length ? Math.round(winCount / closedTrades.length * 100) : null;
  const W = 720, H = 230, left = 72, right = 18, top = 18, bottom = 32;
  const plotW = W - left - right, plotH = H - top - bottom;
  const min = Math.min(0, ...points.map((point) => point.pnl)), max = Math.max(0, ...points.map((point) => point.pnl));
  const pad = Math.max(500, (max - min) * .18);
  const yMin = min === 0 && max === 0 ? -1000 : min - pad, yMax = min === 0 && max === 0 ? 1000 : max + pad;
  const x = (index: number) => left + (points.length <= 1 ? plotW / 2 : index / (points.length - 1) * plotW);
  const y = (value: number) => top + (yMax - value) / Math.max(1, yMax - yMin) * plotH;
  const zeroY = y(0);
  const linePath = points.map((point, index) => (index ? "L" : "M") + x(index).toFixed(1) + "," + y(point.pnl).toFixed(1)).join(" ");
  const areaPath = linePath + " L" + x(points.length - 1).toFixed(1) + "," + zeroY.toFixed(1) + " L" + x(0).toFixed(1) + "," + zeroY.toFixed(1) + " Z";
  const activeIndex = hoverIndex !== null && hoverIndex < points.length ? hoverIndex : points.length - 1;
  const activePoint = points[activeIndex], tone = netPnl > 0 ? "#34d399" : netPnl < 0 ? "#fb7185" : "#38bdf8";
  const tradeLabel = selection.group === "equity" ? "INDEX OPTIONS" : selection.group === "stocks" ? "STOCK OPTIONS" : "COMMODITY OPTIONS";
  return (
    <div className="modal-backdrop pnl-trend-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="modal pnl-trend-modal" role="dialog" aria-modal="true" aria-labelledby="pnl-trend-title">
        <div className="modal-head"><div><h2 id="pnl-trend-title">{selection.symbol} · Profit &amp; Loss Trend</h2><p>{selection.name} · {tradeLabel} · {marketSession.isLive ? "Live market session" : marketSession.statusLabel}{idxQuote ? " · Spot ₹" + fmtPrice(idxQuote.lastPrice) : ""}</p></div><button type="button" className="icon-button" onClick={onClose} aria-label="Close profit and loss trend">×</button></div>
        <div className="pnl-trend-kpis">
          <div><span>Net P&amp;L</span><b className={netPnl > 0 ? "positive" : netPnl < 0 ? "negative" : ""}>{netPnl >= 0 ? "+" : ""}₹{fmtPrice(netPnl)} ({netPct >= 0 ? "+" : ""}{netPct.toFixed(2)}%)</b></div>
          <div><span>Realized</span><b className={realized > 0 ? "positive" : realized < 0 ? "negative" : ""}>{realized >= 0 ? "+" : ""}₹{fmtPrice(realized)}</b></div>
          <div><span>Open MTM</span><b className={openPnl > 0 ? "positive" : openPnl < 0 ? "negative" : ""}>{openPnl >= 0 ? "+" : ""}₹{fmtPrice(openPnl)}</b></div>
          <div><span>Peak / Low</span><b><em className="positive">+₹{fmtPrice(peak)}</em> / <em className={trough < 0 ? "negative" : "muted"}>₹{fmtPrice(trough)}</em></b></div>
          <div><span>Trades</span><b>{closedTrades.length} closed · {openTrades.length} open{winRate !== null ? " (" + winRate + "% win)" : ""}</b></div>
        </div>
        <div className="pnl-trend-chart-wrap">
          <div className="pnl-trend-readout"><span>{formatTime(activePoint.time)} IST</span><span>·</span><strong className={activePoint.pnl > 0 ? "positive" : activePoint.pnl < 0 ? "negative" : ""}>{activePoint.pnl >= 0 ? "+" : ""}₹{fmtPrice(activePoint.pnl)}</strong><span>·</span><small>{activePoint.note}</small></div>
          <svg className="pnl-trend-svg" viewBox={"0 0 " + W + " " + H} role="img" aria-label={selection.symbol + " profit and loss trend"} onMouseLeave={() => setHoverIndex(null)}>
            <defs><linearGradient id="pnlTrendAreaFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={tone} stopOpacity=".28" /><stop offset="100%" stopColor={tone} stopOpacity=".02" /></linearGradient></defs>
            {[yMax, 0, yMin].map((tick, index) => <g key={index}><line x1={left} x2={W - right} y1={y(tick)} y2={y(tick)} stroke={tick === 0 ? "rgba(148,163,184,.42)" : "rgba(148,163,184,.12)"} strokeDasharray={tick === 0 ? "4 4" : undefined} /><text x={left - 8} y={y(tick) + 4} textAnchor="end" className="pnl-axis-text">{tick === 0 ? "₹0" : (tick > 0 ? "+" : "-") + "₹" + Math.round(Math.abs(tick)).toLocaleString("en-IN")}</text></g>)}
            <path d={areaPath} fill="url(#pnlTrendAreaFill)" /><path d={linePath} fill="none" stroke={tone} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            {points.map((point, index) => <g key={point.time + "-" + index}><circle cx={x(index)} cy={y(point.pnl)} r={index === activeIndex ? 4.5 : 2.8} fill={index === activeIndex ? tone : "#0f172a"} stroke={tone} strokeWidth="1.8" /><rect x={Math.max(left, x(index) - Math.max(12, plotW / Math.max(2, points.length) / 2))} y={top} width={Math.max(24, plotW / Math.max(2, points.length))} height={plotH} fill="transparent" style={{ cursor: "crosshair" }} onMouseEnter={() => setHoverIndex(index)} /></g>)}
            <text x={left} y={H - 8} textAnchor="start" className="pnl-axis-text">{formatTime(points[0].time)} IST</text><text x={W - right} y={H - 8} textAnchor="end" className="pnl-axis-text">{formatTime(points[points.length - 1].time)} IST</text>
          </svg>
          {closedTrades.length === 0 && openTrades.length === 0 && <div className="pnl-trend-empty-note">No {selection.symbol} option trades recorded yet. Live P&amp;L points appear as paper positions open or close.</div>}
        </div>
        {(openTrades.length > 0 || closedTrades.length > 0) && <div className="pnl-trend-trades"><div className="account-modal-label">{selection.symbol} TRADE LOG</div><div className="pnl-trend-trade-list">
          {openTrades.map((trade) => <div className="pnl-trend-trade-row" key={"open-" + trade.id}><b>{("symbol" in trade ? trade.symbol : trade.tradingSymbol) + " · " + trade.optionType}</b><span>OPEN</span><span>Entry ₹{fmtPrice(trade.entry)}</span><span>Current ₹{fmtPrice(trade.currentPrice)}</span><strong className={((trade.currentPrice - trade.entry) * trade.quantity) >= 0 ? "positive" : "negative"}>{((trade.currentPrice - trade.entry) * trade.quantity * ("side" in trade && trade.side === "SHORT" ? -1 : 1)) >= 0 ? "+" : ""}₹{fmtPrice((trade.currentPrice - trade.entry) * trade.quantity * ("side" in trade && trade.side === "SHORT" ? -1 : 1))}</strong></div>)}
          {closedTrades.slice().sort((a, b) => b.closedAt - a.closedAt).map((trade) => <div className="pnl-trend-trade-row" key={"closed-" + trade.id}><b>{("symbol" in trade ? trade.symbol : trade.tradingSymbol) + " · " + trade.optionType}</b><span>{trade.exitReason}</span><span>Entry ₹{fmtPrice(trade.entry)}</span><span>Exit ₹{fmtPrice(trade.exitPrice)}</span><strong className={trade.pnl >= 0 ? "positive" : "negative"}>{trade.pnl >= 0 ? "+" : ""}₹{fmtPrice(trade.pnl)}</strong></div>)}
        </div></div>}
        <div className="pnl-trend-footnote">Instrument-level paper and options P&amp;L. This view does not submit orders.</div>
      </section>
    </div>
  );
}

function GatePage({ title, detail }: { title: string; detail: string }) {
  return <div className="auth-page"><section className="auth-card"><div className="brand auth-brand"><div className="brand-mark">C</div><div><strong>Chayas</strong><small>INDIA MARKETS · AI ANALYSIS</small></div></div><h1>{title}</h1><p>{detail}</p></section></div>;
}

function NavButton({ active, icon, label, onClick }: { active: boolean; icon: string; label: string; onClick: () => void }) {
  return <button className={`nav-button ${active ? "active" : ""}`} onClick={onClick}><span>{icon}</span>{label}{active && <i />}</button>;
}

function MiniSparkline({ values }: { values: number[] }) {
  if (values.length < 2) return <svg className="market-sparkline" viewBox="0 0 100 30" aria-hidden="true" />;
  const min = Math.min(...values); const max = Math.max(...values); const range = Math.max(max - min, 1e-6);
  const points = values.map((value, index) => `${(index / (values.length - 1) * 100).toFixed(1)},${(28 - (value - min) / range * 22).toFixed(1)}`).join(" ");
  return <svg className="market-sparkline" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><polyline points={points} fill="none" stroke={values[values.length - 1] >= values[0] ? "#43c69a" : "#e87986"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function InstrumentCard({ item, active, onClick, quote, trail }: { item: Instrument; active: boolean; onClick: () => void; quote: Quote | null; trail: number[] }) {
  const price = quote && Number.isFinite(quote.lastPrice) ? fmtInr(quote.lastPrice) : "—";
  const change = quote?.netChange;
  return <button title={`${item.symbol} · ${item.name}`} className={`instrument-card ${active ? "active" : ""}`} onClick={onClick}>
    <span className="instrument-card-label"><b>{item.symbol || item.name}</b><small>{item.name}</small></span>
    <span className="instrument-card-value"><strong>{price}</strong><small className={change == null ? "muted" : change >= 0 ? "positive" : "negative"}>{change == null ? "—" : `${change >= 0 ? "+" : ""}${fmtPrice(change)}`}</small></span>
  </button>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><span>{label}</span><b>{value}</b></div>;
}

function OptionLegCell({ leg, format }: { leg: OptionLeg | null; format: (value: number | null, compact?: boolean) => string }) {
  if (!leg) return <span>—</span>;
  return <span className="chain-option-value">
    <b>{leg.ltp === null ? "—" : `₹${format(leg.ltp)}`}</b>
    <small>OI {format(leg.oi, true)} · Vol {format(leg.volume, true)} · IV {format(leg.iv)}</small>
    <small>Bid {format(leg.bid)} / Ask {format(leg.ask)}</small>
    <details><summary>Greeks</summary><small>Δ {format(leg.delta)} · Γ {format(leg.gamma)} · Θ {format(leg.theta)} · Vega {format(leg.vega)}</small></details>
  </span>;
}

function AdminPage({
  currentUid,
  firebaseAuth,
  onPendingCountChange,
  onToast,
}: {
  currentUid: string;
  firebaseAuth: Auth | null;
  onPendingCountChange: (count: number) => void;
  onToast: (text: string) => void;
}) {
  const [users, setUsers] = useState<AppUserRecord[]>([]);
  const [filter, setFilter] = useState<"pending" | "approved" | "denied" | "all">("pending");
  const [loading, setLoading] = useState(true);
  const [busyUid, setBusyUid] = useState("");
  const [error, setError] = useState("");
  const [envOverride, setEnvOverride] = useState(false);
  const [currentCode, setCurrentCode] = useState("");
  const [newCode, setNewCode] = useState("");
  const [confirmCode, setConfirmCode] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeError, setCodeError] = useState("");
  const [codeSuccess, setCodeSuccess] = useState("");

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const loaded = await listAppUsersClient();
      setUsers(loaded);
      onPendingCountChange(loaded.filter((item) => item.status === "pending").length);
      setError("");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load registered users.");
    } finally {
      setLoading(false);
    }
  }, [onPendingCountChange]);

  useEffect(() => {
    void loadUsers();
    void api<{ envOverride?: boolean }>("/api/auth/admin/code-status")
      .then((res) => setEnvOverride(res.envOverride === true))
      .catch(() => undefined);
  }, [loadUsers]);

  async function decide(uid: string, nextStatus: "approved" | "denied") {
    setBusyUid(uid);
    setError("");
    try {
      await decideAppUserClient(uid, nextStatus);
      await loadUsers();
      onToast(nextStatus === "approved"
        ? "User approved. They can now sign in with Google."
        : "User access declined.");
    } catch (decisionError) {
      setError(decisionError instanceof Error ? decisionError.message : "Could not update user status.");
    } finally {
      setBusyUid("");
    }
  }

  async function updateStaticAdminCode(event: React.FormEvent) {
    event.preventDefault();
    if (!/^\d{6}$/.test(newCode) || newCode !== confirmCode) {
      setCodeError("Enter the same 6-digit numeric code in both new code fields.");
      return;
    }
    const idToken = firebaseAuth?.currentUser ? await firebaseAuth.currentUser.getIdToken(true) : "";
    if (!idToken) {
      setCodeError("Sign in again to update the Admin code.");
      return;
    }
    setCodeBusy(true);
    setCodeError("");
    setCodeSuccess("");
    try {
      await api("/api/auth/admin/code", {
        method: "POST",
        body: JSON.stringify({
          idToken,
          currentCode: currentCode.trim(),
          newCode: newCode.trim(),
        }),
      });
      setCurrentCode("");
      setNewCode("");
      setConfirmCode("");
      setCodeSuccess("Static 6-digit Admin code updated in Firestore DB (adminConfig/access).");
    } catch (saveError) {
      setCodeError(saveError instanceof Error ? saveError.message : "Could not update the Admin code.");
    } finally {
      setCodeBusy(false);
    }
  }

  const pendingCount = users.filter((item) => item.status === "pending").length;
  const approvedCount = users.filter((item) => item.status === "approved").length;
  const deniedCount = users.filter((item) => item.status === "denied").length;
  const visibleUsers = filter === "all" ? users : users.filter((item) => item.status === filter);

  return (
    <div className="content home-content">
      <div className="page-heading">
        <div>
          <div className="eyebrow">ADMINISTRATION · ACCESS CONTROL</div>
          <h1>Login requests &amp; user approvals</h1>
          <p>Approve registered Google users so they can sign in, or manage the static 6-digit Admin code stored in Firestore.</p>
        </div>
        <div className="heading-actions">
          <button className="secondary-button" onClick={() => void loadUsers()} disabled={loading}>↻ <span>{loading ? "Refreshing…" : "Refresh"}</span></button>
        </div>
      </div>

      <section className="panel admin-panel">
        <div className="panel-head">
          <div>
            <h3>Registered Google users</h3>
            <span className="panel-subtitle">Users cannot sign in with Google until you approve their request here.</span>
          </div>
          <span className={pendingCount ? "admin-alert" : "tag-neutral"}>{pendingCount} PENDING</span>
        </div>

        <div className="admin-filters" role="tablist" aria-label="Filter users by status">
          <button type="button" role="tab" aria-selected={filter === "pending"} className={filter === "pending" ? "active" : ""} onClick={() => setFilter("pending")}>Pending ({pendingCount})</button>
          <button type="button" role="tab" aria-selected={filter === "approved"} className={filter === "approved" ? "active" : ""} onClick={() => setFilter("approved")}>Approved ({approvedCount})</button>
          <button type="button" role="tab" aria-selected={filter === "denied"} className={filter === "denied" ? "active" : ""} onClick={() => setFilter("denied")}>Declined ({deniedCount})</button>
          <button type="button" role="tab" aria-selected={filter === "all"} className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>All ({users.length})</button>
        </div>

        {error && <div className="auth-error" role="alert">{error}</div>}
        {loading ? (
          <div className="empty-positions">Loading access requests from Firestore…</div>
        ) : visibleUsers.length === 0 ? (
          <div className="empty-positions">
            {filter === "pending" ? "No pending Google login requests right now." : "No users in this category."}
          </div>
        ) : (
          <div className="admin-registrations">
            {visibleUsers.map((user) => (
              <div className="admin-registration" key={user.uid}>
                <div>
                  <b>{user.displayName} {user.role === "admin" && <span className="demo-label">ADMIN</span>}</b>
                  <small>{user.email}</small>
                </div>
                <div>
                  <span className={user.status === "approved" ? "paper-pill" : user.status === "pending" ? "admin-alert" : "tag-neutral"}>{user.status.toUpperCase()}</span>
                  <small>{user.createdAtMs ? `${new Date(user.createdAtMs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST` : "—"}</small>
                </div>
                <div className="admin-actions">
                  {user.uid === currentUid ? (
                    <small className="muted">Current Admin</small>
                  ) : (
                    <>
                      {user.status !== "approved" && (
                        <button className="primary-button" type="button" disabled={busyUid === user.uid} onClick={() => void decide(user.uid, "approved")}>
                          {busyUid === user.uid ? "Saving…" : "Approve"}
                        </button>
                      )}
                      {user.status !== "denied" && (
                        <button className="admin-deny" type="button" disabled={busyUid === user.uid} onClick={() => void decide(user.uid, "denied")}>
                          {user.status === "approved" ? "Revoke" : "Deny"}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel security-panel">
        <div className="panel-head">
          <div>
            <h3>Static 6-digit Admin code</h3>
            <span className="panel-subtitle">
              {envOverride
                ? "Currently managed by the ADMIN_ACCESS_CODE environment secret."
                : "Stored hashed in Firestore DB (adminConfig/access) and required on the Register tab for Admin login."}
            </span>
          </div>
          <span className="paper-pill">{envOverride ? "ENV SECRET" : "FIRESTORE DB"}</span>
        </div>
        {!envOverride && (
          <form className="pin-form admin-code-form" onSubmit={(event) => void updateStaticAdminCode(event)}>
            <label>Current 6-digit code
              <input type="password" inputMode="numeric" autoComplete="current-password" value={currentCode} onChange={(event) => setCurrentCode(event.target.value.replace(/\D/g, "").slice(0, 6))} minLength={6} maxLength={6} required />
            </label>
            <label>New 6-digit code
              <input type="password" inputMode="numeric" autoComplete="new-password" value={newCode} onChange={(event) => setNewCode(event.target.value.replace(/\D/g, "").slice(0, 6))} minLength={6} maxLength={6} required />
            </label>
            <label>Confirm new code
              <input type="password" inputMode="numeric" autoComplete="new-password" value={confirmCode} onChange={(event) => setConfirmCode(event.target.value.replace(/\D/g, "").slice(0, 6))} minLength={6} maxLength={6} required />
            </label>
            <button className="secondary-button" type="submit" disabled={codeBusy}>{codeBusy ? "Updating…" : "Update static code"}</button>
          </form>
        )}
        {codeError && <div className="auth-error" role="alert">{codeError}</div>}
        {codeSuccess && <div className="auth-success" role="status">{codeSuccess}</div>}
      </section>
    </div>
  );
}

function HomePage({
  status,
  positions,
  closedTrades,
  closedPaperMarketTrades,
  onReviewTrade,
  paperBalance,
  totalPaperGain,
  marketSession,
  readyStrategyCount,
  instruments,
  quotes,
  pendingRequestCount,
  requestingAccess,
  onRequestAccess,
  onConnect,
  onNavigate,
  onRefreshStatus,
  neuralCoreProps,
}: {
  status: AppStatus;
  neuralCoreProps: NeuralNetworkCoreProps;
  positions: AutoOptionPosition[];
  closedTrades: ClosedOptionTrade[];
  closedPaperMarketTrades: ClosedPaperMarketTrade[];
  onReviewTrade: (source: "index" | "market", id: string, review: "VALIDATED" | "MODEL_MISTAKE") => void;
  paperBalance: number;
  totalPaperGain: number;
  marketSession: IndianMarketSession;
  readyStrategyCount: number;
  instruments: Instrument[];
  quotes: Record<string, Quote>;
  pendingRequestCount: number;
  requestingAccess: boolean;
  onRequestAccess: () => void;
  onConnect: () => void;
  onNavigate: (page: Page) => void;
  onRefreshStatus: () => void;
}) {
  const profile = status.profile;
  const equityFunds = status.funds?.equity;
  const history = [
    ...closedTrades.map((trade) => ({ id: trade.id, source: "index" as const, group: "Index", symbol: trade.tradingSymbol, side: trade.optionType, quantity: trade.quantity, entry: trade.entry, exitPrice: trade.exitPrice, pnl: trade.pnl, reason: trade.exitReason, openedAt: trade.openedAt, closedAt: trade.closedAt, modelContext: trade.modelContext, review: trade.modelReview ?? "UNREVIEWED" })),
    ...closedPaperMarketTrades.map((trade) => ({ id: trade.id, source: "market" as const, group: trade.group === "stocks" ? "Stock Options" : "Commodity Options", symbol: trade.symbol, side: trade.side + " " + trade.optionType, quantity: trade.quantity, entry: trade.entry, exitPrice: trade.exitPrice, pnl: trade.pnl, reason: trade.exitReason, openedAt: trade.openedAt, closedAt: trade.closedAt, modelContext: trade.modelContext, review: trade.modelReview ?? "UNREVIEWED" })),
  ].sort((left, right) => right.closedAt - left.closedAt).slice(0, 200);

  const commodityFunds = status.funds?.commodity;
  const accessReq = status.upstoxAccessRequest;
  const approvalPending = !status.upstoxConnected && accessReq?.status === "pending";
  return <div className="content home-content">
    <div className="page-heading"><div><div className="eyebrow">YOUR TRADING WORKSPACE</div><h1>{profile?.user_name ? `Welcome, ${profile.user_name}` : status.user?.displayName ? `Welcome, ${status.user.displayName}` : "Account overview"}</h1><p>{status.user?.email ?? "Signed in with Google."}{status.user?.role === "admin" ? " · Administrator session" : ""} ₹5,00,000 Paper Options engine &amp; Neural Core ready.</p></div></div>
    {status.user?.role === "admin" && (
      <section className="panel admin-shortcut">
        <div>
          <b>Admin access queue</b>
          <small>{pendingRequestCount > 0 ? `${pendingRequestCount} Google login request${pendingRequestCount === 1 ? "" : "s"} awaiting your approval.` : "No pending Google login requests right now."}</small>
        </div>
        <button className="primary-button" onClick={() => onNavigate("admin")}>Open Admin tab <span>→</span></button>
      </section>
    )}
    <section className="home-cards">
      <div className="panel account-panel"><div className="panel-head"><div><h3>Upstox broker &amp; algo link</h3><span className="panel-subtitle">Connect Upstox to view funds, option chain &amp; enable live algo orders</span></div><span className={status.upstoxConnected ? "paper-pill" : approvalPending ? "admin-alert" : "tag-neutral"}>{status.upstoxConnected ? "CONNECTED" : approvalPending ? "PIN APPROVAL PENDING" : "OPTIONAL"}</span></div>
        {status.upstoxConnected && profile ? <div className="profile-details"><div><span>NAME</span><b>{profile.user_name ?? "—"}</b></div><div><span>USER ID</span><b>{profile.user_id ?? "—"}</b></div><div><span>LOGIN NUMBER</span><b>{status.user?.phoneNumber ?? "—"}</b></div><div><span>EMAIL</span><b>{profile.email ?? "—"}</b></div><div><span>BROKER</span><b>{profile.broker ?? "Upstox"}</b></div><div><span>EXCHANGES</span><b>{profile.exchanges?.join(", ") || "—"}</b></div><div><span>PRODUCTS</span><b>{profile.products?.join(", ") || "—"}</b></div><div><span>PROJECT ID</span><b>{status.projectId ?? "—"}</b></div></div> : <div className="account-info"><div className="broker-logo">U</div><div><b>Broker account not linked (₹5,00,000 Paper Engine active)</b><small>{approvalPending ? "Approval prompt sent to your Upstox mobile app and WhatsApp. Approve it with your Upstox PIN to link your broker profile, funds, and live algo execution." : "Connect Upstox to unlock your personal broker profile, live margins, option chain, and real-account algo execution toggle."}</small></div></div>}
        {status.profileError && <div className="connection-warning">{status.profileError}</div>}
        {!status.upstoxConnected && accessReq?.error && <div className="connection-warning">{accessReq.error}</div>}
        {!status.upstoxConnected && accessReq?.notifierMismatch && <div className="connection-warning">PIN approval webhook mismatch: Upstox My Apps is configured with <b>{accessReq.registeredNotifierUrl}</b>, but this app expects <b>{accessReq.expectedNotifierUrl ?? status.upstoxNotifierUrl}</b>. Update your Notifier URL in Upstox My Apps or use <b>Sign in with Upstox OAuth</b>.</div>}
        <div className="account-actions">
          {!status.upstoxConnected && accessReq?.eligible && <button className="primary-button" onClick={onRequestAccess} disabled={requestingAccess}>{requestingAccess ? "Requesting…" : approvalPending ? "Resend PIN approval request" : "Request Upstox access (PIN)"}</button>}
          <button className="secondary-button" onClick={onConnect}>{status.upstoxConnected ? "Account, funds & algo setup" : "Connect Upstox & algo guide"}</button>
          {approvalPending && <button className="secondary-button" onClick={onRefreshStatus}>Check status</button>}
        </div>
      </div>
      <div className="panel account-panel"><div className="panel-head"><div><h3>{status.funds ? "Upstox funds & paper wallet" : "Paper Trading Wallet (₹5 Lakhs)"}</h3><span className="panel-subtitle">{status.funds ? "Live Upstox margin + ₹5,00,000 automated paper balance" : "Automated 1:3+ options wallet · trades execute only during live NSE/BSE hours"}</span></div><span className="paper-pill">{marketSession.isLive ? "MARKET LIVE" : `${readyStrategyCount}/5 SAVED`}</span></div>
        {status.funds ? <div className="balance-block"><span>EQUITY AVAILABLE MARGIN</span><b>{fmtInr(equityFunds?.available_margin)}</b><div className="profile-details funds-grid"><div><span>PAPER BALANCE</span><b>₹{fmtPrice(paperBalance)}</b></div><div><span>PAPER P&amp;L</span><b className={totalPaperGain >= 0 ? "positive" : "negative"}>{totalPaperGain >= 0 ? "+" : ""}₹{fmtPrice(totalPaperGain)}</b></div><div><span>COMMODITY AVAILABLE</span><b>{fmtInr(commodityFunds?.available_margin)}</b></div><div><span>EQUITY USED</span><b>{fmtInr(equityFunds?.used_margin)}</b></div></div></div> : <div className="balance-block"><span>PAPER TRADING BALANCE</span><b>₹{fmtPrice(paperBalance)}</b><small>Starting capital ₹5,00,000 · Net P&amp;L {totalPaperGain >= 0 ? "+" : ""}₹{fmtPrice(totalPaperGain)} · {marketSession.isLive ? "Live auto-trading active" : marketSession.nextOpenLabel}</small></div>}
        <div className="home-stat-row"><span>Open auto option trades <b>{positions.length}</b></span><span>Saved strategies <b className="positive">{readyStrategyCount} / {instruments.length || 5}</b></span></div>
      </div>
    </section>
    <section className="panel history-panel" aria-label="Historical paper trades">
      <div className="panel-head"><div><h3>Main Historical Trades</h3><span className="panel-subtitle">Index, stock options and commodity options · model evidence and outcome review</span></div><span className="position-count">{history.length} RECORDED</span></div>
      <p className="history-review-note">Review closed trades to flag model mistakes. Saved labels and entry-time model evidence are retained for historical strategy validation; they do not silently retrain the live model.</p>
      {history.length === 0 ? <div className="empty-positions">Closed trades will appear here across all trading tabs. Open paper positions stay separate until stop, target or IST midnight close.</div> : <div className="history-trade-list">
        {history.map((trade) => <article className="history-trade-row" key={trade.source + ":" + trade.id}>
          <div className="history-trade-main"><b>{trade.symbol}</b><span>{trade.group} · {trade.side} · {trade.quantity} qty</span><small>{new Date(trade.closedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST · {trade.reason}</small></div>
          <div className="history-trade-prices"><span>Entry ₹{fmtPrice(trade.entry)}</span><span>Exit ₹{fmtPrice(trade.exitPrice)}</span></div>
          <b className={trade.pnl >= 0 ? "positive" : "negative"}>{trade.pnl >= 0 ? "+" : ""}₹{fmtPrice(trade.pnl)}</b>
          <div className="history-trade-review"><span className={trade.review === "MODEL_MISTAKE" ? "negative" : trade.review === "VALIDATED" ? "positive" : "muted"}>{trade.review === "MODEL_MISTAKE" ? "MODEL MISTAKE" : trade.review === "VALIDATED" ? "VALIDATED" : "UNREVIEWED"}</span><button type="button" className="text-button" onClick={() => onReviewTrade(trade.source, trade.id, "VALIDATED")}>Model correct</button><button type="button" className="text-button" onClick={() => onReviewTrade(trade.source, trade.id, "MODEL_MISTAKE")}>Model mistake</button></div>
          {trade.modelContext && <details className="history-model-evidence"><summary>Entry-time model evidence</summary>{trade.source === "index" ? <p>{trade.modelContext.reason} · {trade.modelContext.agreementLabel} · {trade.modelContext.combinationsMatched}/{trade.modelContext.combinationsEvaluated} combinations · confidence {(trade.modelContext.confidence * 100).toFixed(1)}%</p> : <p>{trade.modelContext.signal} · neural {trade.modelContext.neuralUpProbability === null ? "—" : (trade.modelContext.neuralUpProbability * 100).toFixed(1) + "%"} · logistic {trade.modelContext.logisticUpProbability === null ? "—" : (trade.modelContext.logisticUpProbability * 100).toFixed(1) + "%"} · labels {trade.modelContext.labeledSamples} · OI {trade.modelContext.openInterest ?? "—"} · previous OI {trade.modelContext.previousOpenInterest ?? "—"} · volume {trade.modelContext.volume ?? "—"} · daily trend {trade.modelContext.dailyTrendConfirmed ? "confirmed" : "not confirmed"}</p>}</details>}
        </article>)}
      </div>}
    </section>
    <section className="panel onboarding-panel"><div className="onboarding-icon">ⓘ</div><div><h3>Historical Strategy Preparation &amp; Live-Hours Auto Trading</h3><p>Outside market hours, internal models analyze historical candles across NIFTY, SENSEX, BANKNIFTY, MIDCPNIFTY, and FINNIFTY and safely store multi-combination strategies. Once NSE/BSE markets open (Mon–Fri, 09:15–15:30 IST), models evaluate all live combinations and automatically take 1:3+ index option trades on your ₹5,00,000 paper balance (or real Upstox account when enabled).</p></div></section>
  </div>;
}

function OptionChainModal({
  instrument,
  price,
  rows,
  expiries,
  loading,
  error,
  expiry,
  onExpiryChange,
  onClose,
}: {
  instrument: Instrument;
  price: number | null;
  rows: OptionStrike[];
  expiries: string[];
  loading: boolean;
  error: string;
  expiry: string;
  onExpiryChange: (expiry: string) => void;
  onClose: () => void;
}) {
  const [selectedOption, setSelectedOption] = useState<{ key: string; label: string } | null>(null);
  const [strikeWindow, setStrikeWindow] = useState(21);
  const [chartTimeframe, setChartTimeframe] = useState("5m");
  const [optionCandles, setOptionCandles] = useState<Candle[]>([]);
  const [underlyingCandles, setUnderlyingCandles] = useState<Candle[]>([]);
  const [underlyingHistoryLoading, setUnderlyingHistoryLoading] = useState(false);
  const [optionHistoryLoading, setOptionHistoryLoading] = useState(false);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);
  useEffect(() => {
    const controller = new AbortController();
    setUnderlyingHistoryLoading(true);
    const params = new URLSearchParams({ instrumentKey: instrument.instrumentKey, timeframe: "5m" });
    void api<{ candles: Candle[] }>(`/api/candles?${params}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setUnderlyingCandles(Array.isArray(result.candles) ? result.candles.slice(-80) : []); })
      .catch(() => { if (!controller.signal.aborted) setUnderlyingCandles([]); })
      .finally(() => { if (!controller.signal.aborted) setUnderlyingHistoryLoading(false); });
    return () => controller.abort();
  }, [instrument.instrumentKey]);

  useEffect(() => {
    if (!selectedOption) { setOptionCandles([]); return; }
    const controller = new AbortController();
    setOptionHistoryLoading(true);
    const params = new URLSearchParams({ instrumentKey: selectedOption.key, timeframe: chartTimeframe });
    void api<{ candles: Candle[] }>(`/api/candles?${params}`, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setOptionCandles(Array.isArray(result.candles) ? result.candles.slice(-48) : []);
    }).catch(() => { if (!controller.signal.aborted) setOptionCandles([]); }).finally(() => { if (!controller.signal.aborted) setOptionHistoryLoading(false); });
    return () => controller.abort();
  }, [selectedOption?.key, chartTimeframe]);
  const optionPoints = optionCandles.length < 2 ? "" : (() => { const values = optionCandles.map((item) => item.close); const min = Math.min(...values); const range = Math.max(Math.max(...values) - min, 1e-6); return values.map((value, index) => `${(index / (values.length - 1) * 100).toFixed(1)},${(90 - (value - min) / range * 80).toFixed(1)}`).join(" "); })();
  const sortedRows = [...rows].sort((left, right) => left.strike - right.strike);
  const rankedContracts = useMemo(() => rankAllOptionContracts(rows, underlyingCandles), [rows, underlyingCandles]);
  const nearestIndex = price !== null && sortedRows.length
    ? sortedRows.reduce((nearest, row, index) => Math.abs(row.strike - price) < Math.abs(sortedRows[nearest].strike - price) ? index : nearest, 0)
    : Math.floor(sortedRows.length / 2);
  const halfWindow = Math.floor(strikeWindow / 2);
  const firstVisibleIndex = Math.max(0, Math.min(sortedRows.length - strikeWindow, nearestIndex - halfWindow));
  const visibleRows = sortedRows.slice(firstVisibleIndex, firstVisibleIndex + strikeWindow);
  const value = (number: number | null, compact = false) => number === null ? "—" : compact ? fmtCompact(number) : fmtPrice(number);
  const atTheMoneyStrike = visibleRows.length > 0 && price !== null
    ? visibleRows.reduce((nearest, item) => Math.abs(item.strike - price) < Math.abs(nearest.strike - price) ? item : nearest).strike
    : null;
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal option-modal" role="dialog" aria-modal="true" aria-labelledby="chain-title">
    <div className="modal-head"><div><h2 id="chain-title">{instrument.symbol} option chain</h2><p>CALL and PUT prices, open interest and activity by strike.</p></div><button type="button" className="option-chain-close" onClick={onClose} aria-label="Close option chain"><span aria-hidden="true">×</span></button></div>
    <div className="chain-controls"><label>Expiry<select value={expiry} onChange={(event) => onExpiryChange(event.target.value)}>{expiries.map((date) => <option value={date} key={date}>{date}</option>)}</select></label><span>Spot <b>{price === null ? "—" : `₹${fmtPrice(price)}`}</b></span><label>Strikes<select value={strikeWindow} onChange={(event) => setStrikeWindow(Number(event.target.value))}><option value={11}>11</option><option value={21}>21</option><option value={31}>31</option><option value={41}>41</option></select></label><span>{rows.length} available</span></div>
    {error && <div className="page-error">{error}</div>}
    {selectedOption && <section className="option-history-panel"><div className="option-history-head"><b>{selectedOption.label} · {chartTimeframe} price history</b><div className="option-chart-controls"><label>Graph<select value={chartTimeframe} onChange={(event) => setChartTimeframe(event.target.value)}><option value="5m">5 min</option><option value="15m">15 min</option><option value="1h">1 hour</option><option value="4h">4 hour</option><option value="1D">1 day</option></select></label><span>{optionCandles.length ? `₹${fmtPrice(optionCandles[optionCandles.length - 1].close)}` : optionHistoryLoading ? "Loading…" : "History unavailable"}</span></div></div>{optionHistoryLoading ? <div className="chart-empty">Loading selected option candles…</div> : optionCandles.length < 2 ? <div className="chart-empty">Not enough historical candles are available for this contract yet.</div> : <svg className="option-history-chart" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={`${selectedOption.label} historical option prices`}><polyline points={optionPoints} fill="none" stroke="#8db1ff" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" /></svg>}</section>}

    {!loading && !error && <section className="option-analysis-panel"><div className="option-analysis-head"><div><b>Greeks + Technical Price-Action Ranking</b><small>{rankedContracts.length} eligible CE/PE contracts · all strikes in this expiry · no top-five cap</small></div><span>{underlyingHistoryLoading ? "UNDERLYING HISTORY…" : underlyingCandles.length >= 30 ? "TECHNICALS LIVE" : "GREEKS ONLY"}</span></div>{rankedContracts.length === 0 ? <div className="chart-empty">No contracts have complete provider Greeks and a valid premium yet. The engine does not invent missing Delta, Gamma, Theta, Vega or IV values.</div> : <div className="option-ranking-list">{rankedContracts.map((contract, index) => <article className="option-ranking-row" key={contract.instrumentKey}><div className="option-ranking-rank">#{index + 1}</div><div className="option-ranking-contract"><b>{instrument.symbol} {fmtPrice(contract.strike)} {contract.side}</b><small>{contract.expiry} · ₹{fmtPrice(contract.ltp)} · {contract.direction}</small></div><div className="option-ranking-score"><b>{contract.score.toFixed(1)}</b><small>Score / 100</small></div><div className="option-ranking-greeks"><span>Δ {contract.delta.toFixed(2)}</span><span>Γ {contract.gamma.toFixed(4)}</span><span>Θ {contract.theta.toFixed(2)}</span><span>V {contract.vega.toFixed(2)}</span><span>IV {contract.iv.toFixed(1)}%</span></div><div className="option-ranking-evidence"><b>{contract.technicalAvailable ? `Technical ${contract.technicalScore?.toFixed(0)}/100` : "Technical history unavailable"}</b><small>{contract.reasons.join(" · ")}</small></div><button type="button" className="text-button" onClick={() => setSelectedOption({ key: contract.instrumentKey, label: `${instrument.symbol} ${fmtPrice(contract.strike)} ${contract.side}` })}>View chart</button></article>)}</div>}<p className="option-analysis-note">Ranking is informational, not an order or trade instruction. Technical scoring uses the underlying’s 5-minute EMA trend, RSI, breakout structure and volume expansion; Greeks are provider-supplied by Upstox.</p></section>}
    {loading ? <div className="chart-empty">Loading option-chain data from Upstox…</div> : <>
      <div className="nse-chain-scroll"><table className="nse-chain"><thead><tr><th className="calls-band" colSpan={2}>CALLS</th><th className="strike-band" rowSpan={2}>STRIKE</th><th className="puts-band" colSpan={2}>PUTS</th></tr><tr>{["OI / OI Δ","LTP / VOL"].map((label) => <th key={`c-${label}`}>{label}</th>)}{["OI / OI Δ","LTP / VOL"].map((label) => <th key={`p-${label}`}>{label}</th>)}</tr></thead><tbody>{visibleRows.map((row) => { const legCells = (leg: OptionLeg | null) => <><td className="option-chain-metric"><b>{leg?.oi == null ? "—" : fmtCompact(leg.oi)}</b><small>Δ {leg?.changeInOi == null ? "—" : `${leg.changeInOi > 0 ? "+" : ""}${fmtCompact(leg.changeInOi)}`}</small></td><td className="option-chain-metric ltp-cell"><b>{leg?.ltp == null ? "—" : fmtPrice(leg.ltp)}</b><small>Vol {leg?.volume == null ? "—" : fmtCompact(leg.volume)}</small></td></>; return <tr className={row.strike === atTheMoneyStrike ? "atm" : ""} key={`${row.expiry}-${row.strike}`}>{legCells(row.call)}<th className="strike-cell">{fmtPrice(row.strike)}</th>{legCells(row.put)}</tr>; })}</tbody></table></div>
      <p className="nse-chain-scroll-hint">Two columns per side: OI with its change, and LTP with volume. Swipe sideways to compare CALLS and PUTS; the strike stays fixed.</p>
    </>}
    {!loading && !error && visibleRows.length === 0 && <div className="chart-empty">No option strikes are available for this underlying and expiry.</div>}
    <div className="modal-foot">Market data only. Greeks, bid/ask depth and IV are shown when Upstox provides them; this is not a trade recommendation.</div>
  </section></div>;
}

function ConnectModal({
  status,
  refreshing,
  requestingAccess,
  oauthConnecting,
  oauthError,
  onRequestAccess,
  onRefresh,
  onClose,
  onConnect,
}: {
  status: AppStatus;
  refreshing: boolean;
  requestingAccess: boolean;
  oauthConnecting: boolean;
  oauthError: string;
  onRequestAccess: () => void;
  onRefresh: () => void;
  onClose: () => void;
  onConnect: () => void;
}) {
  const configured = status.upstoxOAuthConfigured !== false;
  const equity = status.funds?.equity;
  const commodity = status.funds?.commodity;
  const accessReq = status.upstoxAccessRequest;
  const approvalPending = !status.upstoxConnected && accessReq?.status === "pending";
  const redirectMismatch = Boolean(
    status.upstoxRedirectUri
    && status.currentOriginCallbackUrl
    && status.upstoxRedirectUri !== status.currentOriginCallbackUrl,
  );
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal connect-modal" role="dialog" aria-modal="true" aria-labelledby="connect-title">
    <div className="modal-head"><div><div className="broker-logo">U</div><h2 id="connect-title">{status.upstoxConnected ? "Upstox account & funds" : approvalPending ? "Approve Upstox access" : "Connect Upstox"}</h2><p>{status.upstoxConnected ? `Connected via Upstox${status.projectId ? ` · Project ${status.projectId}` : ""}` : `Login number: ${status.user?.phoneNumber ?? status.user?.email ?? "Signed-in account"}${status.projectId ? ` · Project ${status.projectId}` : ""}`}</p></div><button className="icon-button" onClick={onClose} aria-label="Close connection dialog">×</button></div>
    {status.upstoxConnected ? <>
      <div className="account-modal-section">
        <div className="account-modal-label">UPSTOX PROFILE</div>
        <div className="profile-details compact-details">
          <div><span>NAME</span><b>{status.profile?.user_name ?? "—"}</b></div>
          <div><span>USER ID</span><b>{status.profile?.user_id ?? "—"}</b></div>
          <div><span>LOGIN NUMBER</span><b>{status.user?.phoneNumber ?? "—"}</b></div>
          <div><span>EMAIL</span><b>{status.profile?.email ?? "—"}</b></div>
          <div><span>BROKER</span><b>{status.profile?.broker ?? "Upstox"}</b></div>
          <div><span>EXCHANGES</span><b>{status.profile?.exchanges?.join(", ") || "—"}</b></div>
          <div><span>PRODUCTS</span><b>{status.profile?.products?.join(", ") || "—"}</b></div>
        </div>
        {status.profileError && <div className="connection-warning">{status.profileError}</div>}
      </div>
      <div className="account-modal-section">
        <div className="account-modal-label">FUNDS &amp; MARGIN</div>
        {status.funds ? <div className="profile-details compact-details">
          <div><span>EQUITY AVAILABLE</span><b>{fmtInr(equity?.available_margin)}</b></div>
          <div><span>EQUITY USED</span><b>{fmtInr(equity?.used_margin)}</b></div>
          <div><span>EQUITY PAY-IN</span><b>{fmtInr(equity?.payin_amount)}</b></div>
          <div><span>EQUITY SPAN / EXPOSURE</span><b>{fmtInr((equity?.span_margin ?? 0) + (equity?.exposure_margin ?? 0))}</b></div>
          <div><span>COMMODITY AVAILABLE</span><b>{fmtInr(commodity?.available_margin)}</b></div>
          <div><span>COMMODITY USED</span><b>{fmtInr(commodity?.used_margin)}</b></div>
        </div> : <div className="connection-warning">{status.fundsError || "Funds & margin data is unavailable from Upstox right now."}</div>}
      </div>
      <div className="modal-actions">
        <button className="secondary-button" onClick={onRefresh} disabled={refreshing}>{refreshing ? "Refreshing…" : "Refresh details"}</button>
        <button className="primary-button" onClick={onClose}>Close</button>
      </div>
    </> : <>
      <div className="connect-steps">
        <div><i>1</i><span><b>Register URLs in Upstox Developer Console (My Apps)</b><small>Copy the Redirect URI (for OAuth sign-in) and Notifier Webhook URL (for PIN approval) below into your Upstox app settings.</small></span></div>
        <div><i>2</i><span><b>Authorize your Upstox account daily</b><small>Click Sign in with Upstox OAuth to open a secure Upstox login popup, or approve via daily PIN once your Notifier URL matches.</small></span></div>
        <div><i>3</i><span><b>Paper by default · live execution gated</b><small>Every new session starts in paper mode. Live entries unlock only after broker and exchange approval, eligible-user checks, and matching registered static-IP routing are configured for this deployment. Each user must then explicitly arm live trading for their own account and current session.</small></span></div>
      </div>
      {approvalPending && !accessReq?.notifierMismatch && <div className="auth-success">Approval prompt sent to your Upstox app and WhatsApp{accessReq?.authorizationExpiry ? ` (valid until ${formatTime(accessReq.authorizationExpiry)} IST)` : ""}. Approve with your Upstox PIN and this window will connect automatically.</div>}
      {accessReq?.notifierMismatch && <div className="connection-warning">Notifier approval does not identify a Chayas user session, so it cannot connect an account. Upstox My Apps has Notifier URL set to <b>{accessReq.registeredNotifierUrl}</b>, while this app receives approvals at <b>{accessReq.expectedNotifierUrl ?? status.upstoxNotifierUrl}</b>. Update the Notifier URL if needed, then use <b>Sign in with Upstox OAuth</b> below to connect this session.</div>}
      {oauthError && <div className="connection-warning">{oauthError}</div>}
      {accessReq?.error && <div className="connection-warning">{accessReq.error}</div>}
      {status.upstoxRedirectUri && <div className="account-modal-section">
        <div className="account-modal-label">UPSTOX REDIRECT URI (REGISTER IN MY APPS)</div>
        <small className="webhook-url">{status.upstoxRedirectUri}</small>
      </div>}
      {status.upstoxPostbackUrl && <div className="account-modal-section">
        <div className="account-modal-label">ORDER POSTBACK WEBHOOK URL (FOR ALGO UPDATES)</div>
        <small className="webhook-url">{status.upstoxPostbackUrl}</small>
      </div>}
      {status.upstoxNotifierUrl && accessReq?.eligible && <div className="account-modal-section">
        <div className="account-modal-label">UPSTOX NOTIFIER WEBHOOK URL (REQUIRED FOR PIN APPROVAL)</div>
        <small className="webhook-url">{status.upstoxNotifierUrl}</small>
      </div>}
      {redirectMismatch && <div className="connection-warning">Your <b>UPSTOX_REDIRECT_URI</b> secret is set to <b>{status.upstoxRedirectUri}</b>, which differs from this host’s callback <b>{status.currentOriginCallbackUrl}</b>. Update it in AI Studio Secrets and your Upstox Developer app for browser OAuth login.</div>}
      {!configured && <div className="connection-warning">Upstox is not configured on the server yet. Add <b>UPSTOX_CLIENT_ID</b> and <b>UPSTOX_CLIENT_SECRET</b> in AI Studio Secrets{status.currentOriginCallbackUrl ? <> and register callback URL <b>{status.currentOriginCallbackUrl}</b> in your Upstox Developer app.</> : "."}</div>}
      <div className="modal-actions">
        {accessReq?.eligible && configured && <button className="secondary-button" onClick={onRequestAccess} disabled={requestingAccess || oauthConnecting}>{requestingAccess ? "Sending request…" : approvalPending ? "Resend PIN approval request" : "Request Upstox access (PIN)"}</button>}
        {approvalPending && <button className="secondary-button" onClick={onRefresh} disabled={refreshing}>{refreshing ? "Checking…" : "Check status"}</button>}
        <button className="primary-button" onClick={onConnect} disabled={!configured || oauthConnecting}>{!configured ? "Server OAuth secrets required" : oauthConnecting ? "Waiting for Upstox sign-in…" : <>Sign in with Upstox OAuth <span>→</span></>}</button>
      </div>
    </>}
  </section></div>;
}

function ProfileModal({
  status,
  firebaseUser,
  liveUpstoxTrading,
  onOpenAdmin,
  onOpenUpstox,
  onLogout,
  onClose,
}: {
  status: AppStatus;
  firebaseUser: { photoURL?: string | null; metadata?: { creationTime?: string; lastSignInTime?: string } } | null;
  liveUpstoxTrading: boolean;
  onOpenAdmin?: () => void;
  onOpenUpstox: () => void;
  onLogout: () => void;
  onClose: () => void;
}) {
  const user = status.user;
  const isAdmin = user?.role === "admin";
  const displayName = user?.displayName || status.profile?.user_name || user?.email?.split("@")[0] || "Signed-in Account";
  const email = user?.email ?? status.profile?.email ?? "—";
  const photoURL = user?.photoURL ?? firebaseUser?.photoURL ?? null;
  const authMethod = user?.authMethod ?? (isAdmin ? "Google + Admin Code" : "Google");
  const signedInMs = user?.signedInAt
    ?? (firebaseUser?.metadata?.lastSignInTime ? Date.parse(firebaseUser.metadata.lastSignInTime) : null);
  const accountCreated = firebaseUser?.metadata?.creationTime
    ? new Date(firebaseUser.metadata.creationTime).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
    : null;
  const formatIstDateTime = (ms: number | null | undefined) => {
    if (!ms || !Number.isFinite(ms)) return "—";
    return new Date(ms).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " IST";
  };

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="modal profile-modal" role="dialog" aria-modal="true" aria-labelledby="profile-modal-title">
        <div className="modal-head">
          <div className="profile-modal-hero">
            <div className="profile-modal-avatar">
              {photoURL ? (
                <img src={photoURL} alt={displayName} referrerPolicy="no-referrer" />
              ) : (
                displayName.slice(0, 1).toUpperCase()
              )}
            </div>
            <div>
              <h2 id="profile-modal-title">{displayName}</h2>
              <p className="profile-modal-sub">
                <span>{email}</span>
                <span aria-hidden="true">·</span>
                <strong className={isAdmin ? "role-admin-text" : "role-user-text"}>
                  {isAdmin ? "Logged in as Admin" : "Logged in as User"}
                </strong>
              </p>
            </div>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close user profile">×</button>
        </div>

        <div className={`profile-role-banner ${isAdmin ? "is-admin" : "is-user"}`}>
          <div>
            <b>{isAdmin ? "Administrator Access (Admin)" : "Standard Member Access (User)"}</b>
            <small>
              {isAdmin
                ? "Full access to user approval management, 6-digit Admin code settings, Upstox PIN approval requests, and Live/Paper algo trading."
                : "Approved member access to Index, Stock Options, Commodity Options, ₹5,00,000 Paper Options engine, and personal Upstox OAuth connection."}
            </small>
          </div>
        </div>

        <div className="account-modal-section">
          <div className="account-modal-label">USER PROFILE &amp; SESSION DETAILS</div>
          <div className="profile-details compact-details">
            <div><span>SIGNED IN AS</span><b className={isAdmin ? "role-admin-text" : "role-user-text"}>{isAdmin ? "Admin (Administrator)" : "User (Approved Member)"}</b></div>
            <div><span>ACCOUNT STATUS</span><b className="positive">{isAdmin ? "Active · Verified Admin" : user?.accountStatus === "approved" ? "Approved · Active" : (user?.accountStatus ?? "Active")}</b></div>
            <div><span>FULL NAME</span><b>{displayName}</b></div>
            <div><span>EMAIL</span><b>{email}{user?.emailVerified ? " ✓" : ""}</b></div>
            <div><span>LOGIN METHOD</span><b>{authMethod}</b></div>
            <div><span>PHONE NUMBER</span><b>{user?.phoneNumber ?? "—"}</b></div>
            <div><span>USER ID (UID)</span><b className="profile-uid-val">{user?.uid ?? "—"}</b></div>
            <div><span>SIGNED IN AT</span><b>{formatIstDateTime(signedInMs)}</b></div>
            <div><span>SESSION EXPIRES</span><b>{formatIstDateTime(user?.expiresAt)}</b></div>
            {accountCreated && <div><span>ACCOUNT CREATED</span><b>{accountCreated}</b></div>}
          </div>
        </div>

        <div className="account-modal-section">
          <div className="account-modal-label">LINKED UPSTOX BROKER PROFILE</div>
          {status.upstoxConnected ? (
            <div className="profile-details compact-details">
              <div><span>BROKER STATUS</span><b className="positive">{liveUpstoxTrading ? "Connected · Live Options ON" : "Connected · Live Ready"}</b></div>
              <div><span>UPSTOX USER ID</span><b>{status.profile?.user_id ?? "—"}</b></div>
              <div><span>UPSTOX NAME</span><b>{status.profile?.user_name ?? "—"}</b></div>
              <div><span>UPSTOX EMAIL</span><b>{status.profile?.email ?? "—"}</b></div>
              <div><span>EQUITY MARGIN</span><b>{fmtInr(status.funds?.equity?.available_margin)}</b></div>
              <div><span>EXCHANGES</span><b>{status.profile?.exchanges?.join(", ") || "—"}</b></div>
            </div>
          ) : (
            <div className="profile-broker-unlinked">
              <span>No Upstox broker account linked yet (running ₹5,00,000 Paper Options engine).</span>
              <button type="button" className="secondary-button" onClick={onOpenUpstox}>Connect Upstox <span>→</span></button>
            </div>
          )}
        </div>

        <div className="modal-actions">
          {onOpenAdmin && <button type="button" className="secondary-button" onClick={onOpenAdmin}>Open Admin Panel</button>}
          {status.upstoxConnected && <button type="button" className="secondary-button" onClick={onOpenUpstox}>Upstox Account</button>}
          <button type="button" className="secondary-button" onClick={onLogout}>Sign out</button>
          <button type="button" className="primary-button" onClick={onClose}>Close</button>
        </div>
      </section>
    </div>
  );
}

export default App;
