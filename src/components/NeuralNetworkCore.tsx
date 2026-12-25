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
  const marketState = marketSession.isLive ? "MARKET LIVE" : marketSession.phase === "PRE_OPEN" ? "PRE-OPEN" : "MARKET CLOSED";
  const allOpenPositions = openPositionsCount + marketOpenPositionsCount;
  const loopPath = [
    { number: "01", title: "Market data", detail: quoteFresh || feedStatus === "connected" ? "Fresh quote / socket tick" : "Waiting for fresh market data" },
    { number: "02", title: "Universe scan", detail: `${instrumentCount} instruments in this tab` },
    { number: "03", title: "Strategy gates", detail: marketGroup === "equity" ? "Historical combinations + model consensus" : "OI + 5m breakout + daily trend + live model" },
    { number: "04", title: "Paper lifecycle", detail: `${allOpenPositions} active positions monitored` },
  ];


  return (
    <section className="neural-core-workspace" aria-label="Neural health and endless loop quantum core">
      <div className="neural-core-halves">
        <section className="panel neural-health-half" aria-label="Neural and strategy health">
          <header className="neural-system-header">
            <div>
              <span className="nc-compact-eyebrow">CHAYAS NEURAL ENGINE · QUANTUM CORE</span>
              <h2>NEURAL &amp; STRATEGY HEALTH</h2>
              <p>System health and strategy telemetry, with all supporting data below the core image.</p>
            </div>
            <div className="neural-system-badges">
              <span className={feedGood ? "health-pill is-good" : "health-pill is-warn"}>{feedLabel}</span>
              <span className="health-pill">{marketState}</span>
            </div>
          </header>
          <div className="health-core-visual" role="img" aria-label="Chayas Quantum Core neural engine">
            <svg className="nc-quantum-svg" viewBox="0 0 420 285" aria-hidden="true">
              <defs>
                <radialGradient id="ncCoreGlow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#38e8ff" stopOpacity="0.95" />
                  <stop offset="35%" stopColor="#0ea5e9" stopOpacity="0.48" />
                  <stop offset="100%" stopColor="#060c16" stopOpacity="0" />
                </radialGradient>
              </defs>
              <circle cx="210" cy="138" r="126" fill="url(#ncCoreGlow)" />
              <g className="nc-orbit-group nc-orbit-slow" style={{ transformOrigin: "210px 138px" }}>
                <ellipse cx="210" cy="138" rx="164" ry="72" transform="rotate(-18 210 138)" fill="none" stroke="#38e8ff" strokeWidth="1.5" strokeOpacity="0.7" />
                <circle cx="366" cy="89" r="3.5" fill="#38e8ff" />
              </g>
              <g className="nc-ring-cw" style={{ transformOrigin: "210px 138px" }}>
                <circle cx="210" cy="138" r="88" fill="none" stroke="#0e7490" strokeWidth="1.5" strokeDasharray="18 8 4 8" />
                <circle cx="210" cy="138" r="78" fill="none" stroke="#22d3ee" strokeWidth="2.5" strokeDasharray="34 14 10 18" />
              </g>
              <g className="nc-ring-ccw" style={{ transformOrigin: "210px 138px" }}>
                <circle cx="210" cy="138" r="68" fill="none" stroke="#38bdf8" strokeWidth="1.2" strokeDasharray="4 5" />
                <circle cx="210" cy="138" r="58" fill="none" stroke="#06b6d4" strokeWidth="3" strokeDasharray="24 22" />
              </g>
              <circle cx="210" cy="138" r="46" fill="#06121f" stroke="#22d3ee" strokeWidth="1.8" />
              <circle cx="210" cy="138" r="39" fill="none" stroke="#38e8ff" strokeDasharray="3 4" />
              <text x="210" y="130" textAnchor="middle" className="nc-svg-title">CHAYAS</text>
              <text x="210" y="144" textAnchor="middle" className="nc-svg-sub">QUANTUM CORE</text>
              <text x="210" y="158" textAnchor="middle" className="nc-svg-state">{liveExecutionActive ? "LIVE ROUTE" : marketSession.isLive ? "PAPER ACTIVE" : "STANDBY READY"}</text>
            </svg>
          </div>
          <div className="neural-health-data">
            {healthBars.map((bar) => (
              <article className="neural-health-data-card" key={bar.label}>
                <div className="neural-health-data-head"><span>{bar.label}</span><b>{bar.detail}</b></div>
                <div className="neural-health-data-track"><i style={{ width: `${Math.max(0, Math.min(100, bar.value))}%` }} /></div>
              </article>
            ))}
            <div className="neural-health-summary">
              <div><span>ACTIVE SCOPE</span><b>{groupNames[marketGroup]}</b></div>
              <div><span>STRATEGY STATUS</span><b>{currentStrategyValue}</b><small>{currentStrategyDetail}</small></div>
              <div><span>MODELS / LABELS</span><b>{modelCount} / {totalLabeledTicks}</b></div>
              <div><span>OPEN POSITIONS</span><b>{allOpenPositions}</b></div>
            </div>
          </div>
        </section>
        <section className="panel endless-loop-half" aria-label="The Endless Loop Quantum Core">
          <header className="neural-system-header">
            <div>
              <span className="nc-compact-eyebrow">CHAYAS NEURAL ENGINE</span>
              <h2>THE ENDLESS LOOP QUANTUM CORE</h2>
              <p>Continuous market scan, strategy gates and position monitoring.</p>
            </div>
            <div className="neural-system-badges">
              <span className={loopState === "ERROR" ? "health-pill is-warn" : "health-pill"}>{loopState}</span>
              <span className="health-pill">#{selectedLoop.cycleCount.toLocaleString("en-IN")} CYCLES</span>
            </div>
          </header>
          <div className="endless-loop-art">
            <div className="endless-loop-status">
              <span className="loop-master-state"><i className={`loop-state-dot ${loopState === "ERROR" ? "is-error" : loopState === "ACTIVE" || loopState === "RUNNING" ? "is-active" : ""}`} />{loopState}</span>
              <b>EXECUTE / STANDBY / READY</b>
            </div>
            <svg className="endless-loop-svg" viewBox="0 0 520 250" role="img" aria-label="Endless loop quantum core cycle">
              <circle cx="260" cy="112" r="94" fill="none" stroke="#0e7490" strokeWidth="1.5" strokeDasharray="8 8" className="endless-loop-orbit" />
              <ellipse cx="260" cy="112" rx="205" ry="72" fill="none" stroke="#38bdf8" strokeWidth="1.5" strokeOpacity=".7" transform="rotate(-16 260 112)" />
              <circle cx="260" cy="112" r="53" fill="#071523" stroke="#22d3ee" strokeWidth="2" />
              <circle cx="260" cy="112" r="43" fill="none" stroke="#38bdf8" strokeDasharray="5 6" />
              <text x="260" y="105" textAnchor="middle" className="nc-svg-title">ENDLESS</text>
              <text x="260" y="121" textAnchor="middle" className="nc-svg-sub">LOOP CORE</text>
              <path d="M65 202 H455" stroke="#155e75" strokeWidth="2" strokeDasharray="5 6" />
              {loopPath.map((step, index) => {
                const x = 65 + index * 130;
                return <g key={step.number}><circle cx={x} cy="202" r="12" fill="#082f49" stroke="#38bdf8" strokeWidth="1.5" /><text x={x} y="206" textAnchor="middle" className="nc-svg-loop-number">{step.number}</text><text x={x} y="231" textAnchor="middle" className="nc-svg-loop-title">{step.title}</text></g>;
              })}
            </svg>
            <div className="endless-loop-steps">
              {loopPath.map((step) => <div key={step.number}><span>{step.number}</span><b>{step.title}</b><small>{step.detail}</small></div>)}
            </div>
            <div className="endless-loop-footer">
              <span>LAST CYCLE <b>{lastRun}</b></span>
              <span>INTERVAL <b>{intervals[marketGroup]}</b></span>
              <span>EXECUTION <b>{liveExecutionActive ? "LIVE ROUTE ENABLED" : "PAPER / STANDBY READY"}</b></span>
            </div>
          </div>
        </section>
      </div>
    </section>
  );
}
