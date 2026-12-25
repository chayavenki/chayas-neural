import type {
  IndianMarketSession,
  InterModelDecision,
  PreparedIndexStrategy,
} from "../agents/modelOrchestrator";
import type { EngineLoopTelemetry, MarketGroup } from "../market";
import type { AgentAnalysis } from "../agents/marketAnalysisAgents";
import type { LiveTickModelSnapshot } from "../models/liveTickModels";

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
  selectedCommodity?: {
    label: string;
    expiry: string;
    price: number | null;
    netChange: number | null;
    candlesLoaded: number;
    model: LiveTickModelSnapshot | null;
    analysis: AgentAnalysis | null;
  } | null;
}

const SEGMENTS = 18;
type MeterTone = "crimson" | "cyan" | "emerald" | "amber";

function SegmentedBar({
  label,
  valueLabel,
  sublabel,
  percent,
  tone = "cyan",
}: {
  label: string;
  valueLabel: string;
  sublabel: string;
  percent: number;
  tone?: MeterTone;
}) {
  const filled = Math.round((Math.max(0, Math.min(100, percent)) / 100) * SEGMENTS);
  return (
    <div className="nc-meter">
      <div className="nc-meter-head">
        <span className={`nc-meter-label tone-${tone}`}>{label}</span>
        <strong className="nc-meter-val">{valueLabel}</strong>
      </div>
      <div className="nc-segments" aria-hidden="true">
        {Array.from({ length: SEGMENTS }, (_, index) => (
          <span key={index} className={`nc-seg ${index < filled ? `filled tone-${tone}` : ""}`} />
        ))}
      </div>
      <small className="nc-meter-sub">{sublabel}</small>
    </div>
  );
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
  marketGroup,
  engineLoops,
  feedStatus,
  authenticated,
  upstoxConnected,
  quoteFresh,
  instrumentCount,
  modelCount,
  marketOpenPositionsCount,
  selectedCommodity = null,
}: NeuralNetworkCoreProps) {
  const strategyList = Object.values(strategies);
  const readyStrategies = strategyList.filter((strategy) => strategy.status === "READY");
  const waitingStrategies = strategyList.filter((strategy) => strategy.status === "WAITING_DATA").length;
  const unqualifiedStrategies = strategyList.filter((strategy) => strategy.status === "NO_QUALIFIED_SETUP").length;
  const combosTested = readyStrategies.reduce((sum, strategy) => sum + strategy.combinationsTested, 0);
  const combosPassed = readyStrategies.reduce((sum, strategy) => sum + strategy.passingCombinations, 0);
  const activeSignals = Object.values(decisions).filter((decision) => decision.action !== "HOLD").length;
  const selectedLoop = engineLoops[marketGroup];
  const allOpenPositions = openPositionsCount + marketOpenPositionsCount;
  const paperLakhs = (paperBalance / 100_000).toFixed(2);
  const groupNames: Record<MarketGroup, string> = {
    equity: "INDEX OPTIONS",
    stocks: "STOCK OPTIONS",
    commodity: "COMMODITY OPTIONS",
  };
  const groupLabel = groupNames[marketGroup];
  const interval: Record<MarketGroup, string> = { equity: "6 SEC", stocks: "15 SEC", commodity: "15 SEC" };
  const feedGood = authenticated && (feedStatus === "connected" || quoteFresh);
  const feedLabel = !authenticated
    ? "SIGN IN REQUIRED"
    : feedStatus === "connected"
      ? "WEBSOCKET LIVE"
      : quoteFresh
        ? "REST QUOTE FRESH"
        : feedStatus === "connecting"
          ? "CONNECTING"
          : "WAITING FOR DATA";
  const marketState = marketSession.isLive
    ? "MARKET LIVE"
    : marketSession.phase === "PRE_OPEN"
      ? "PRE-OPEN"
      : "MARKET CLOSED";
  const loopState = !authenticated
    ? "AUTH REQUIRED"
    : selectedLoop.phase === "ERROR"
      ? "ERROR"
      : selectedLoop.phase === "SCANNING" || selectedLoop.phase === "ANALYZING"
        ? "RUNNING"
        : selectedLoop.phase === "WAITING"
          ? "WAITING"
          : selectedLoop.cycleCount > 0
            ? "READY"
            : "STANDBY";
  const lastRun = selectedLoop.lastCycleAt
    ? new Date(selectedLoop.lastCycleAt).toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "NOT RUN YET";
  const historyPct = marketGroup === "equity"
    ? totalIndexCount > 0 ? (candlesLoadedCount / totalIndexCount) * 100 : 0
    : instrumentCount > 0 ? (selectedLoop.universeCount / instrumentCount) * 100 : 0;
  const strategyPct = marketGroup === "equity"
    ? strategyList.length > 0 ? (readyStrategies.length / strategyList.length) * 100 : 0
    : selectedLoop.universeCount > 0 ? (selectedLoop.candidateCount / selectedLoop.universeCount) * 100 : 0;
  const comboPct = combosTested > 0 ? (combosPassed / combosTested) * 100 : 0;
  const modelPct = Math.min(100, (totalLabeledTicks / 150) * 100);
  const healthMeters = marketGroup === "equity"
    ? [
        { label: "HISTORICAL COVERAGE", value: `${Math.round(historyPct)}%`, detail: `${candlesLoadedCount} of ${totalIndexCount} indices loaded · 5m + 1D`, percent: historyPct, tone: "crimson" as const },
        { label: "STRATEGIES READY", value: `${readyStrategies.length}/${strategyList.length}`, detail: `${waitingStrategies} waiting · ${unqualifiedStrategies} without a qualified setup`, percent: strategyPct, tone: "cyan" as const },
        { label: "COMBO PASS RATE", value: combosTested ? `${Math.round(comboPct)}%` : "—", detail: `${combosPassed} of ${combosTested} tested combinations passed`, percent: comboPct, tone: "emerald" as const },
        { label: "NEURAL TICK MATURITY", value: `${totalLabeledTicks} TICKS`, detail: `${modelCount} models · online labels toward 150-tick benchmark`, percent: modelPct, tone: "amber" as const },
      ]
    : [
        { label: "MARKET DATA", value: feedGood ? "FRESH" : "PENDING", detail: feedLabel, percent: feedGood ? 100 : 12, tone: "crimson" as const },
        { label: "UNIVERSE SCAN", value: `${selectedLoop.candidateCount} CANDIDATES`, detail: `${selectedLoop.universeCount} scanned in current market scope`, percent: strategyPct, tone: "cyan" as const },
        { label: "MODEL COVERAGE", value: `${modelCount} MODELS`, detail: `${totalLabeledTicks} labeled ticks available to the model layer`, percent: modelPct, tone: "emerald" as const },
        { label: "INSTRUMENT SCOPE", value: `${instrumentCount} INSTRUMENTS`, detail: `${selectedLoop.universeCount} currently included in this loop`, percent: historyPct, tone: "amber" as const },
      ];
  const pipelineStages = [
    { title: "MARKET DATA", detail: feedGood ? "Quote feed available" : "Awaiting fresh data" },
    { title: "UNIVERSE SCAN", detail: `${selectedLoop.universeCount} instruments scoped` },
    { title: "STRATEGY REVIEW", detail: marketGroup === "equity" ? `${readyStrategies.length} strategies ready` : `${selectedLoop.candidateCount} candidates ranked` },
    { title: "MODEL VALIDATION", detail: `${modelCount} models · ${activeSignals} active signals` },
    { title: "PAPER MONITOR", detail: `${allOpenPositions} positions monitored · no broker orders` },
  ];
  const activeStage = !authenticated ? 1
    : !feedGood ? 1
      : selectedLoop.phase === "SCANNING" ? 2
        : selectedLoop.phase === "ANALYZING" ? 3
          : selectedLoop.cycleCount > 0 ? 5
            : 2;

  return (
    <section className="panel neural-core-hud" aria-label={`Chayas Neural Network Quantum Core · ${groupLabel}`}>
      <header className="nc-topbar">
        <div className="nc-title-block">
          <div className="nc-kicker"><span className="nc-kicker-dot" />CHAYAS NEURAL NETWORK · 4→8→1 MLP + LOGISTIC + BUS</div>
          <div className="nc-headline-row">
            <h2>QUANTUM CORE</h2>
            <span className="nc-divider-bar" aria-hidden="true" />
            <div className="nc-subhead">
              <b>+ ONE ENDLESS LOOP</b>
              <small>MARKET DATA · STRATEGY SCAN · MODEL VALIDATION · PAPER MONITOR</small>
            </div>
          </div>
        </div>
        <div className="nc-top-metrics">
          <span className={`nc-status-badge ${marketSession.isLive ? "is-live" : "is-standby"}`}><i />{marketState}</span>
          <div className="nc-kpi-strip">
            <span>{marketGroup === "equity" ? "INDICES" : "UNIVERSE"} <b>{marketGroup === "equity" ? totalIndexCount : instrumentCount}</b></span>
            <span>READY <b>{marketGroup === "equity" ? readyStrategies.length : selectedLoop.candidateCount}</b></span>
            <span>CYCLES <b>{selectedLoop.cycleCount.toLocaleString("en-IN")}</b></span>
            <span>PAPER <b>₹{paperLakhs}L</b></span>
          </div>
        </div>
      </header>

      <div className="nc-grid nc-grid-two">
        <section className="nc-col nc-health-col" aria-label="Neural and strategy health">
          <div className="nc-col-head"><span>NEURAL &amp; STRATEGY HEALTH</span><small>{marketSession.istTimeLabel}</small></div>
          <div className="nc-meters-list">
            {healthMeters.map((meter) => (
              <SegmentedBar
                key={meter.label}
                label={meter.label}
                valueLabel={meter.value}
                sublabel={meter.detail}
                percent={meter.percent}
                tone={meter.tone}
              />
            ))}
          </div>
          <div className="nc-health-foot">
            <div><span>ACTIVE SCOPE</span><b>{groupLabel}</b></div>
            <div><span>STRATEGY / SIGNALS</span><b>{marketGroup === "equity" ? `${readyStrategies.length} READY` : `${selectedLoop.candidateCount} RANKED`}</b><small>{marketGroup === "equity" ? `${activeSignals} active · ${combosPassed}/${combosTested} combos passed` : "Candidate ranking only; confirmation gates remain required."}</small></div>
            <div><span>UPSTOX CONNECTION</span><b>{upstoxConnected ? "CONNECTED" : "NOT CONNECTED"}</b><small>Read-only market data</small></div>
            <div><span>OPEN PAPER POSITIONS</span><b>{allOpenPositions}</b></div>
          </div>
        </section>

        <section className="nc-col nc-core-col" aria-label="The Endless Loop Quantum Core">
          <div className="nc-col-head"><span>THE ENDLESS LOOP · QUANTUM CORE</span><small>{upstoxConnected ? "UPSTOX DATA · READ ONLY" : "PAPER ENGINE"}</small></div>
          <div className="nc-visual-stage">
            <span className="nc-lane-pill lane-top">market/ · {selectedLoop.universeCount} scoped</span>
            <span className="nc-lane-pill lane-right">signals/ · {selectedLoop.candidateCount} candidates</span>
            <span className="nc-lane-pill lane-bottom">paper/ · monitor only</span>
            <svg className="nc-quantum-svg" viewBox="0 0 420 290" role="img" aria-label="Animated orbital Quantum Core visualization">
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
              <text x="210" y="165" textAnchor="middle" className="nc-svg-state">{loopState === "RUNNING" ? "SCANNING LIVE" : loopState === "ERROR" ? "CHECK REQUIRED" : "PREP READY"}</text>
            </svg>
          </div>
          <div className="nc-core-diag">
            <div><span>LOOP STATUS</span><b className={loopState === "ERROR" ? "nc-state-warn" : loopState === "RUNNING" ? "nc-state-good" : ""}>{loopState}</b></div>
            <div><span>LAST CYCLE</span><b>{lastRun}</b></div>
            <div><span>NEXT SCAN</span><b>{interval[marketGroup]} INTERVAL</b></div>
          </div>
        </section>
      </div>

      {marketGroup === "commodity" && selectedCommodity && (
        <section className="nc-commodity-focus" aria-label={`Selected MCX futures analysis for ${selectedCommodity.label}`}>
          <div className="nc-commodity-focus-head">
            <div>
              <span>SELECTED FUTURES · QUANTUM ANALYSIS</span>
              <b>{selectedCommodity.label}</b>
              <small>MCX FUT · {selectedCommodity.expiry} · {selectedCommodity.candlesLoaded} provider 5m candles</small>
            </div>
            <div className="nc-commodity-focus-price">
              <b>{selectedCommodity.price === null ? "—" : `₹${selectedCommodity.price.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</b>
              <small className={selectedCommodity.netChange === null ? "" : selectedCommodity.netChange >= 0 ? "positive" : "negative"}>
                {selectedCommodity.netChange === null ? "Awaiting quote change" : `${selectedCommodity.netChange >= 0 ? "▲" : "▼"} ₹${Math.abs(selectedCommodity.netChange).toFixed(2)}`}
              </small>
            </div>
          </div>
          <div className="nc-commodity-focus-metrics">
            <div><span>NEURAL MODEL</span><b>{selectedCommodity.model?.neuralUpProbability === null || !selectedCommodity.model ? "WARMING" : `${(selectedCommodity.model.neuralUpProbability * 100).toFixed(1)}% UP`}</b><small>{selectedCommodity.model?.labeledSamples ?? 0}/100 matured labels</small></div>
            <div><span>LOGISTIC MODEL</span><b>{selectedCommodity.model?.logisticUpProbability === null || !selectedCommodity.model ? "WARMING" : `${(selectedCommodity.model.logisticUpProbability * 100).toFixed(1)}% UP`}</b><small>{selectedCommodity.model?.observedTicks ?? 0} live ticks observed</small></div>
            <div><span>AGENT CONSENSUS</span><b>{selectedCommodity.analysis?.consensus.bias.toUpperCase() ?? "PENDING"}</b><small>{selectedCommodity.analysis?.consensus.status ?? "Waiting for live analysis"}</small></div>
          </div>
          <p>{selectedCommodity.analysis?.consensus.detail ?? "Waiting for fresh MCX ticks and provider candles to calculate trend, structure, OI, volume and model consensus."}</p>
          {selectedCommodity.analysis && (
            <div className="nc-commodity-agents">
              {selectedCommodity.analysis.agents.map((agent) => (
                <div key={agent.id}>
                  <span>{agent.name.toUpperCase()}</span>
                  <b className={agent.bias === "bullish" ? "positive" : agent.bias === "bearish" ? "negative" : ""}>{agent.status === "ready" ? agent.bias.toUpperCase() : agent.status.toUpperCase()}</b>
                </div>
              ))}
            </div>
          )}
          <small className="nc-commodity-readonly">Analysis only · Upstox market data is read-only · no futures orders are submitted.</small>
        </section>
      )}

      <footer className="nc-bottom-bar">
        <div className="nc-pipeline-heading"><span>ENDLESS LOOP · {groupLabel}</span><small>READ-ONLY DATA · PAPER POSITION MONITORING</small></div>
        <div className="nc-pipeline" role="list" aria-label="Market analysis and paper monitoring stages">
          {pipelineStages.map((stage, index) => {
            const step = index + 1;
            const active = step === activeStage;
            const complete = step < activeStage;
            return (
              <div className="nc-pipe-wrap" key={stage.title} role="listitem">
                <div className={`nc-pipe-node ${active ? "active" : complete ? "complete" : ""}`}>
                  <span className="nc-pipe-num">0{step}</span>
                  <div><b>{stage.title}</b><small>{stage.detail}</small></div>
                </div>
                {index < pipelineStages.length - 1 && <span className="nc-pipe-arrow" aria-hidden="true">→</span>}
              </div>
            );
          })}
        </div>
      </footer>
    </section>
  );
}
