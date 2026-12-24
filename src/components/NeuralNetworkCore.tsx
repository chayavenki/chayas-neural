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
  const loopCards = (["equity", "stocks", "commodity"] as MarketGroup[]).map((group) => {
    const loop = engineLoops[group];
    const inScope = group === "equity" || group === marketGroup;
    const state = !authenticated
      ? "AUTH REQUIRED"
      : !inScope
        ? "ON TAB"
        : loop.phase === "ERROR"
          ? "ERROR"
          : loop.phase === "WAITING"
            ? "WAITING"
            : loop.phase === "SCANNING" || loop.phase === "ANALYZING"
              ? "RUNNING"
              : loop.cycleCount > 0
                ? "ACTIVE"
                : "STARTING";
    const lastRun = loop.lastCycleAt
      ? new Date(loop.lastCycleAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "Not run yet";
    return { group, loop, state, lastRun, inScope };
  });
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
    <section className="neural-system-stack" aria-label="Neural and strategy health and endless loop">
      <section className="panel neural-health-panel" aria-label="Neural and Strategy Health">
        <header className="neural-system-header">
          <div>
            <span className="nc-compact-eyebrow">CHAYAS NEURAL ENGINE</span>
            <h2>NEURAL &amp; STRATEGY HEALTH</h2>
            <p>Live system telemetry · historical validation · model readiness · market-data quality</p>
          </div>
          <div className="neural-system-badges">
            <span className={feedGood ? "health-pill is-good" : "health-pill is-warn"}>{feedLabel}</span>
            <span className="health-pill">{marketState}</span>
          </div>
        </header>

        <div className="neural-health-grid">
          <article className="neural-health-card">
            <span>MARKET DATA</span>
            <b className={feedGood ? "is-good-text" : "is-warn-text"}>{feedLabel}</b>
            <small>{upstoxConnected ? "Upstox broker linked" : "Broker not linked · public market data may still be available"}</small>
          </article>
          <article className="neural-health-card">
            <span>INSTRUMENT UNIVERSE</span>
            <b>{instrumentCount.toLocaleString("en-IN")}</b>
            <small>{groupNames[marketGroup]} instruments loaded for this tab</small>
          </article>
          <article className="neural-health-card">
            <span>{marketGroup === "equity" ? "VALIDATED STRATEGIES" : "OI-RANKED CANDIDATES"}</span>
            <b>{currentStrategyValue}</b>
            <small>{currentStrategyDetail}</small>
          </article>
          <article className="neural-health-card">
            <span>NEURAL MODEL TRAINING</span>
            <b>{modelCount} models · {totalLabeledTicks.toLocaleString("en-IN")} labels</b>
            <small>Live-model confirmation requires at least 100 matured labels; unready models block entries</small>
          </article>
          <article className="neural-health-card">
            <span>HISTORICAL DATA GATE</span>
            <b>{marketGroup === "equity" ? `${candlesLoadedCount}/${totalIndexCount} indices` : "5m + 1D required"}</b>
            <small>{marketGroup === "equity" ? "Requires 60 five-minute and 20 daily candles per index" : "5-minute structure and daily trend must agree; missing history blocks entry"}</small>
          </article>
          <article className="neural-health-card">
            <span>ACTIVE POSITIONS</span>
            <b>{allOpenPositions}</b>
            <small>{openPositionsCount} index · {marketOpenPositionsCount} stock/commodity positions · {liveExecutionActive ? "Live route enabled" : "Paper mode"}</small>
          </article>
        </div>
        <div className="neural-health-foot">
          <div><span>COMBINATION PASS RATE</span><b>{combosTested > 0 ? `${Math.round((combosPassed / combosTested) * 100)}%` : "No validated tests"}</b></div>
          <div><span>MODEL STORAGE</span><b>{modelCount > 0 ? "MODELS LOADED" : "WAITING FOR MODEL DATA"}</b></div>
          <div><span>PAPER BALANCE</span><b>₹{paperLakhs}L</b></div>
          <div><span>LIVE EXECUTION</span><b>{liveExecutionActive ? "ENABLED" : "DISABLED"}</b></div>
        </div>
      </section>

      <section className="panel nc-col nc-core-col" aria-label="Quantum Core and Endless Loop visual">
        <div className="nc-col-head">
          <span>THE ENDLESS LOOP · QUANTUM CORE</span>
          <small>{liveExecutionActive ? "LIVE EXECUTION ROUTE" : "PAPER ENGINE"}</small>
        </div>
          <div className="nc-visual-stage">
            <span className="nc-lane-pill lane-top">history/ · {candlesLoadedCount} indices · 5m + 1D</span>
            <span className="nc-lane-pill lane-right">combos/ · {combosPassed} passing</span>
            <span className="nc-lane-pill lane-bottom">execute/ · {liveExecutionActive ? "live route enabled" : marketSession.isLive ? "paper · live route locked" : "standby · ready"}</span>

            <svg className="nc-quantum-svg" viewBox="0 0 420 290" role="img" aria-label="Quantum Neural Core and Endless Loop diagram">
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
            </svg>
          </div>
          <div className="nc-core-diag">
            <div><span>ARCHITECTURE</span><b>4→8→1 MLP + BUS</b></div>
            <div><span>SESSION</span><b className={marketSession.isLive ? "positive" : ""}>{marketSession.phase}</b></div>
            <div><span>NEXT WINDOW</span><b>{marketSession.nextOpenLabel}</b></div>
          </div>
      </section>


      <section className="panel endless-loop-panel" aria-label="Endless Loop engine status">
        <header className="neural-system-header">
          <div>
            <span className="nc-compact-eyebrow">AUTONOMOUS WORKFLOW</span>
            <h2>ENDLESS LOOP</h2>
            <p>Recurring data → analysis → validation → paper-position monitoring cycles</p>
          </div>
          <div className="loop-master-state">
            <span className={selectedLoop.phase === "ERROR" ? "loop-state-dot is-error" : selectedLoop.cycleCount > 0 ? "loop-state-dot is-active" : "loop-state-dot"} />
            <b>{!authenticated ? "AUTH REQUIRED" : selectedLoop.phase === "ERROR" ? "ATTENTION REQUIRED" : selectedLoop.cycleCount > 0 ? "ENGINE CYCLING" : "INITIALIZING"}</b>
          </div>
        </header>

        <div className="loop-path-grid">
          {loopPath.map((step) => (
            <article className="loop-path-step" key={step.number}>
              <span>{step.number}</span>
              <b>{step.title}</b>
              <small>{step.detail}</small>
            </article>
          ))}
        </div>

        <div className="loop-cycles-grid">
          {loopCards.map(({ group, loop, state, lastRun, inScope }) => (
            <article className={`loop-cycle-card ${group === marketGroup ? "is-selected" : ""}`} key={group}>
              <div className="loop-cycle-head">
                <b>{groupNames[group]} loop</b>
                <span className={state === "ERROR" ? "loop-state-label is-error" : state === "ACTIVE" || state === "RUNNING" ? "loop-state-label is-active" : "loop-state-label"}>{state}</span>
              </div>
              <strong>#{loop.cycleCount.toLocaleString("en-IN")}</strong>
              <small>{intervals[group]} cadence · {loop.universeCount} instruments · {loop.candidateCount} {group === "equity" ? "active signals" : "OI candidates"}</small>
              <small>Last cycle: {lastRun}{!inScope && group !== "equity" ? " · starts on tab" : ""}</small>
              {loop.lastError && <small className="loop-error-text">{loop.lastError}</small>}
            </article>
          ))}
        </div>
        <div className="loop-footer-note">
          <span>Selected scope: <b>{groupNames[marketGroup]}</b></span>
          <span>Next evaluation: <b>{intervals[marketGroup]}</b></span>
          <span>Market closed pauses order entry; analysis and history preparation remain separate from execution.</span>
        </div>
      </section>
    </section>
  );
}
