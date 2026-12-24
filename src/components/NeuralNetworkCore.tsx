import type {
  IndianMarketSession,
  InterModelDecision,
  PreparedIndexStrategy,
} from "../agents/modelOrchestrator";
import type { EngineLoopTelemetry, MarketGroup } from "../market";

export interface NeuralNetworkCoreProps {
  marketSession: IndianMarketSession;
  strategies: Record<string, PreparedIndexStrategy>;
  decisions: Record<string, InterModelDecision>;
  totalIndexCount: number;
  candlesLoadedCount: number;
  totalLabeledTicks: number;
  openPositionsCount: number;
  paperBalance: number;
  liveExecutionActive: boolean;
  marketGroup: MarketGroup;
  engineLoops: Record<MarketGroup, EngineLoopTelemetry>;
  feedStatus: string;
  authenticated: boolean;
  upstoxConnected: boolean;
  quoteFresh: boolean;
  instrumentCount: number;
  modelCount: number;
  marketOpenPositionsCount: number;
}

export function NeuralNetworkCore({
  marketSession,
  strategies,
  decisions,
  totalIndexCount,
  candlesLoadedCount,
  totalLabeledTicks,
  openPositionsCount,
  paperBalance,
  liveExecutionActive,
  marketGroup,
  engineLoops,
  feedStatus,
  authenticated,
  upstoxConnected,
  quoteFresh,
  instrumentCount,
  modelCount,
  marketOpenPositionsCount,
}: NeuralNetworkCoreProps) {
  const strategyList = Object.values(strategies);
  const readyStrategies = strategyList.filter((strategy) => strategy.status === "READY");
  const waitingStrategies = strategyList.filter((strategy) => strategy.status === "WAITING_DATA").length;
  const unqualifiedStrategies = strategyList.filter((strategy) => strategy.status === "NO_QUALIFIED_SETUP").length;
  const combosTested = readyStrategies.reduce((sum, strategy) => sum + strategy.combinationsTested, 0);
  const combosPassed = readyStrategies.reduce((sum, strategy) => sum + strategy.passingCombinations, 0);
  const activeSignals = Object.values(decisions).filter((decision) => decision.action !== "HOLD").length;
  const paperLakhs = (paperBalance / 100_000).toFixed(2);
  const selectedLoop = engineLoops[marketGroup];
  const groupNames: Record<MarketGroup, string> = {
    equity: "Index",
    stocks: "Stock options",
    commodity: "Commodity options",
  };
  const intervals: Record<MarketGroup, string> = { equity: "6 sec", stocks: "15 sec", commodity: "15 sec" };
  const loopState = !authenticated ? "AUTH REQUIRED"
    : selectedLoop.phase === "ERROR" ? "ERROR"
      : selectedLoop.phase === "WAITING" ? "WAITING"
        : selectedLoop.phase === "SCANNING" || selectedLoop.phase === "ANALYZING" ? "RUNNING"
          : selectedLoop.cycleCount > 0 ? "ACTIVE" : "STARTING";
  const lastRun = selectedLoop.lastCycleAt
    ? new Date(selectedLoop.lastCycleAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "Not run yet";
  const healthBars = [
    { label: "MARKET DATA", value: feedGood ? 100 : quoteFresh ? 72 : 16, detail: feedLabel },
    { label: "STRATEGY", value: marketGroup === "equity" ? (strategyList.length ? readyStrategies.length / strategyList.length * 100 : 0) : selectedLoop.candidateCount > 0 ? 82 : 18, detail: marketGroup === "equity" ? `${readyStrategies.length}/${strategyList.length} ready` : `${selectedLoop.candidateCount} candidates` },
    { label: "NEURAL MODEL", value: Math.min(100, totalLabeledTicks), detail: `${modelCount} models · ${totalLabeledTicks} labels` },
    { label: "HISTORY", value: marketGroup === "equity" ? (totalIndexCount ? candlesLoadedCount / totalIndexCount * 100 : 0) : instrumentCount > 0 ? 65 : 0, detail: marketGroup === "equity" ? `${candlesLoadedCount}/${totalIndexCount} indices` : `${instrumentCount} scoped instruments` },
  ];
  const currentStrategyValue = marketGroup === "equity"
    ? `${readyStrategies.length} / ${strategyList.length}`
    : `${selectedLoop.candidateCount} ranked`;
  const currentStrategyDetail = marketGroup === "equity"
    ? `${activeSignals} active signals · ${waitingStrategies} waiting · ${unqualifiedStrategies} no qualified edge · ${combosPassed}/${combosTested} passing combinations`
    : "OI ranking only; entry also requires fresh quotes, 5m structure, daily trend and neural confirmation";
  const feedLabel = !authenticated
    ? "SIGN IN REQUIRED"
    : feedStatus === "connected"
      ? "WEBSOCKET LIVE"
      : quoteFresh
        ? "REST QUOTE LIVE"
        : feedStatus === "connecting"
          ? "CONNECTING"
          : "WAITING FOR FEED";
  const feedGood = feedStatus === "connected" || quoteFresh;
  const marketState = marketSession.isLive ? "MARKET LIVE" : marketSession.phase === "PRE_OPEN" ? "PRE-OPEN" : "MARKET CLOSED";
  const allOpenPositions = openPositionsCount + marketOpenPositionsCount;
  const loopPath = [
    { number: "01", title: "Market data", detail: quoteFresh || feedStatus === "connected" ? "Fresh quote / socket tick" : "Waiting for fresh market data" },
    { number: "02", title: "Universe scan", detail: `${instrumentCount} instruments in this tab` },
    { number: "03", title: "Strategy gates", detail: marketGroup === "equity" ? "Historical combinations + model consensus" : "OI + 5m breakout + daily trend + live model" },
    { number: "04", title: "Paper lifecycle", detail: `${allOpenPositions} active positions monitored` },
  ];

  return (
    <section className="panel nc-col nc-core-col neural-core-integrated" aria-label="Neural and strategy health with endless loop">
      <header className="neural-system-header nc-integrated-header">
        <div>
          <span className="nc-compact-eyebrow">CHAYAS NEURAL ENGINE · QUANTUM CORE</span>
          <h2>NEURAL &amp; STRATEGY HEALTH</h2>
          <p>Health meters and autonomous cycle telemetry embedded in the Quantum Core visual.</p>
        </div>
        <div className="neural-system-badges">
          <span className={feedGood ? "health-pill is-good" : "health-pill is-warn"}>{feedLabel}</span>
          <span className="health-pill">{marketState}</span>
          <span className={loopState === "ERROR" ? "health-pill is-warn" : "health-pill"}>{loopState}</span>
        </div>
      </header>
      <div className="nc-visual-stage nc-integrated-stage">
        <span className="nc-lane-pill lane-top">history/ · {candlesLoadedCount} indices · 5m + 1D</span>
        <span className="nc-lane-pill lane-right">combos/ · {combosPassed} passing</span>
        <span className="nc-lane-pill lane-bottom">execute/ · {liveExecutionActive ? "live route enabled" : marketSession.isLive ? "paper · live route locked" : "standby · ready"}</span>
            <svg className="nc-quantum-svg" viewBox="0 0 420 430" role="img" aria-label="Quantum Neural Core and Endless Loop diagram">
              <defs>
                <radialGradient id="ncCoreGlow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#38e8ff" stopOpacity="0.95" />
                  <stop offset="35%" stopColor="#0ea5e9" stopOpacity="0.48" />
                  <stop offset="72%" stopColor="#1e3a8a" stopOpacity="0.16" />
                  <stop offset="100%" stopColor="#060c16" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="ncRingGlow" cx="50%" cy="50%" r="50%">
                  <stop offset="70%" stopColor="#22d3ee" stopOpacity="0" />
                  <stop offset="88%" stopColor="#22d3ee" stopOpacity="0.32" />
                  <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
                </radialGradient>
                <linearGradient id="ncOrbitCyan" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#38e8ff" stopOpacity="0.95" />
                  <stop offset="50%" stopColor="#818cf8" stopOpacity="0.55" />
                  <stop offset="100%" stopColor="#f43f5e" stopOpacity="0.85" />
                </linearGradient>
                <linearGradient id="ncOrbitCrimson" x1="100%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="#f43f5e" stopOpacity="0.85" />
                  <stop offset="50%" stopColor="#38bdf8" stopOpacity="0.4" />
                  <stop offset="100%" stopColor="#34d399" stopOpacity="0.85" />
                </linearGradient>
              </defs>

              <circle cx="210" cy="145" r="126" fill="url(#ncCoreGlow)" />
              <circle cx="210" cy="145" r="102" fill="url(#ncRingGlow)" />

              <g className="nc-orbit-group nc-orbit-slow" style={{ transformOrigin: "210px 145px" }}>
                <ellipse cx="210" cy="145" rx="164" ry="72" transform="rotate(-18 210 145)" fill="none" stroke="url(#ncOrbitCyan)" strokeWidth="1.5" strokeOpacity="0.7" />
                <circle cx="366" cy="96" r="3.5" fill="#38e8ff" />
                <circle cx="54" cy="194" r="3" fill="#f43f5e" />
              </g>
              <g className="nc-orbit-group nc-orbit-med" style={{ transformOrigin: "210px 145px" }}>
                <ellipse cx="210" cy="145" rx="142" ry="60" transform="rotate(14 210 145)" fill="none" stroke="url(#ncOrbitCrimson)" strokeWidth="1.25" strokeOpacity="0.65" />
                <circle cx="348" cy="179" r="3" fill="#34d399" />
              </g>
              <g className="nc-orbit-group nc-orbit-fast" style={{ transformOrigin: "210px 145px" }}>
                <ellipse cx="210" cy="145" rx="116" ry="48" transform="rotate(-6 210 145)" fill="none" stroke="#38e8ff" strokeWidth="1" strokeDasharray="6 6" strokeOpacity="0.6" />
                <circle cx="94" cy="157" r="2.8" fill="#7dd3fc" />
              </g>

              <g className="nc-ring-cw" style={{ transformOrigin: "210px 145px" }}>
                <circle cx="210" cy="145" r="88" fill="none" stroke="#0e7490" strokeWidth="1.5" strokeDasharray="18 8 4 8" strokeOpacity="0.85" />
                <circle cx="210" cy="145" r="78" fill="none" stroke="#22d3ee" strokeWidth="2.5" strokeDasharray="34 14 10 18" strokeOpacity="0.78" />
              </g>
              <g className="nc-ring-ccw" style={{ transformOrigin: "210px 145px" }}>
                <circle cx="210" cy="145" r="68" fill="none" stroke="#38bdf8" strokeWidth="1.2" strokeDasharray="4 5" strokeOpacity="0.9" />
                <circle cx="210" cy="145" r="58" fill="none" stroke="#06b6d4" strokeWidth="3" strokeDasharray="24 22" strokeOpacity="0.65" />
              </g>

              <circle cx="210" cy="145" r="46" fill="#06121f" stroke="#22d3ee" strokeWidth="1.8" strokeOpacity="0.9" />
              <circle cx="210" cy="145" r="39" fill="none" stroke="#38e8ff" strokeWidth="0.8" strokeDasharray="3 4" strokeOpacity="0.6" />

              <text x="210" y="137" textAnchor="middle" className="nc-svg-title">CHAYAS</text>
              <text x="210" y="151" textAnchor="middle" className="nc-svg-sub">QUANTUM CORE</text>
              <text x="210" y="165" textAnchor="middle" className="nc-svg-state">
                {liveExecutionActive ? "LIVE AUTO" : marketSession.isLive ? "PAPER ACTIVE" : "PREP READY"}
              </text>

              <g className="nc-health-meter-layer">
                {healthBars.map((bar, index) => {
                  const x = index % 2 === 0 ? 18 : 222;
                  const y = 285 + Math.floor(index / 2) * 43;
                  const width = Math.max(0, Math.min(100, bar.value)) * 1.72;
                  return (
                    <g key={bar.label}>
                      <text x={x} y={y} className="nc-svg-meter-label">{bar.label}</text>
                      <text x={x + 184} y={y} textAnchor="end" className="nc-svg-meter-value">{bar.detail}</text>
                      <rect x={x} y={y + 7} width="172" height="7" rx="3.5" fill="#1e293b" />
                      <rect x={x} y={y + 7} width={width} height="7" rx="3.5" fill={bar.value >= 70 ? "#34d399" : bar.value >= 35 ? "#38bdf8" : "#f59e0b"} />
                    </g>
                  );
                })}
              </g>
              <g className="nc-endless-loop-visual">
                <text x="18" y="383" className="nc-svg-meter-label">ENDLESS LOOP · {groupNames[marketGroup].toUpperCase()}</text>
                <text x="402" y="383" textAnchor="end" className="nc-svg-meter-value">#{selectedLoop.cycleCount.toLocaleString("en-IN")} · {loopState}</text>
                <path d="M54 400 H366" stroke="#155e75" strokeWidth="2" strokeDasharray="4 5" />
                {loopPath.map((step, index) => {
                  const x = 54 + index * 104;
                  return (
                    <g key={step.number}>
                      <circle cx={x} cy="400" r="8" fill="#082f49" stroke="#38bdf8" strokeWidth="1.5" />
                      <text x={x} y="403" textAnchor="middle" className="nc-svg-loop-number">{step.number}</text>
                      <text x={x} y="420" textAnchor="middle" className="nc-svg-loop-title">{step.title}</text>
                    </g>
                  );
                })}
              </g>
            </svg>
      </div>
      <div className="nc-core-diag">
        <div><span>ACTIVE SCOPE</span><b>{groupNames[marketGroup]}</b></div>
        <div><span>LOOP CYCLE</span><b>{selectedLoop.cycleCount.toLocaleString("en-IN")} · {intervals[marketGroup]}</b></div>
        <div><span>LAST CYCLE</span><b>{lastRun}</b></div>
      </div>
    </section>
  );
}
