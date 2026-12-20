import type {
  IndianMarketSession,
  InterModelDecision,
  PreparedIndexStrategy,
} from "../agents/modelOrchestrator";

interface NeuralNetworkCoreProps {
  marketSession: IndianMarketSession;
  strategies: Record<string, PreparedIndexStrategy>;
  decisions: Record<string, InterModelDecision>;
  totalIndexCount: number;
  candlesLoadedCount: number;
  totalLabeledTicks: number;
  openPositionsCount: number;
  paperBalance: number;
  liveUpstoxActive: boolean;
}

const SEGMENTS = 18;

function SegmentedBar({
  label,
  valueLabel,
  sublabel,
  percent,
  tone = "crimson",
}: {
  label: string;
  valueLabel: string;
  sublabel: string;
  percent: number;
  tone?: "crimson" | "cyan" | "emerald" | "amber";
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * SEGMENTS);
  return (
    <div className="nc-meter">
      <div className="nc-meter-head">
        <span className={`nc-meter-label tone-${tone}`}>{label}</span>
        <strong className="nc-meter-val">{valueLabel}</strong>
      </div>
      <div className="nc-segments" aria-hidden="true">
        {Array.from({ length: SEGMENTS }).map((_, idx) => (
          <span
            key={idx}
            className={`nc-seg ${idx < filled ? `filled tone-${tone}` : ""}`}
          />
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
  liveUpstoxActive,
}: NeuralNetworkCoreProps) {
  const strategyList = Object.values(strategies);
  const readyStrategies = strategyList.filter((s) => s.status === "READY");
  const totalCombosTested = readyStrategies.reduce((sum, s) => sum + s.combinationsTested, 0);
  const totalCombosPassed = readyStrategies.reduce((sum, s) => sum + s.passingCombinations, 0);
  const comboPassPct = totalCombosTested > 0 ? Math.round((totalCombosPassed / totalCombosTested) * 100) : 0;

  const indexDenominator = Math.max(1, totalIndexCount);
  const historyCoveragePct = Math.round((candlesLoadedCount / indexDenominator) * 100);
  const strategyReadyPct = Math.round((readyStrategies.length / indexDenominator) * 100);
  const tickMaturityPct = Math.min(100, Math.round((totalLabeledTicks / 150) * 100));

  const activeSignals = Object.values(decisions).filter((d) => d.action !== "HOLD").length;

  const activeStage = marketSession.isLive
    ? openPositionsCount > 0
      ? 5
      : activeSignals > 0
        ? 4
        : 3
    : readyStrategies.length > 0
      ? 2
      : 1;

  const pipelineStages = [
    { step: 1, title: "LOAD HISTORY", detail: `${candlesLoadedCount}/${totalIndexCount || 5} indices` },
    { step: 2, title: "PREPARE STRATEGY", detail: `${readyStrategies.length}/${totalIndexCount || 5} ready` },
    { step: 3, title: "SCAN COMBOS", detail: `${totalCombosPassed}/${totalCombosTested || 120} pass` },
    { step: 4, title: "MODEL CONSENSUS", detail: marketSession.isLive ? `${activeSignals} live aligned` : "Standby until 09:15" },
    { step: 5, title: "AUTO EXECUTE", detail: marketSession.isLive ? `${openPositionsCount} open · 1:3+` : "Locked (Closed)" },
  ];

  const paperLakhs = (paperBalance / 100_000).toFixed(2);

  return (
    <section className="panel neural-core-hud" aria-label="Chayas Neural Network Core">
      <div className="nc-topbar">
        <div className="nc-title-block">
          <div className="nc-kicker">
            <span className="nc-kicker-dot" />
            <span>CHAYAS NEURAL NETWORK · 4→8→1 MLP + LOGISTIC + BUS</span>
          </div>
          <div className="nc-headline-row">
            <h2>QUANTUM CORE</h2>
            <span className="nc-divider-bar" aria-hidden="true" />
            <div className="nc-subhead">
              <b>+ ONE ENDLESS LOOP</b>
              <small>HISTORICAL PREP · COMBO SCANNER · LIVE 1:3+ EXECUTION</small>
            </div>
          </div>
        </div>

        <div className="nc-top-metrics">
          <span className={`nc-status-badge ${marketSession.isLive ? "is-live" : "is-standby"}`}>
            <i />
            {marketSession.isLive ? "MARKET LIVE" : marketSession.phase === "PRE_OPEN" ? "PRE-OPEN" : "MARKET CLOSED"}
          </span>
          <div className="nc-kpi-strip">
            <span>INDICES <b>{totalIndexCount || 5}</b></span>
            <span>READY <b>{readyStrategies.length}/{totalIndexCount || 5}</b></span>
            <span>COMBOS <b>{totalCombosTested}</b></span>
            <span>PAPER <b>₹{paperLakhs}L</b></span>
          </div>
        </div>
      </div>

      {/* Clean 2-Column HUD: Neural & Strategy Health | Holographic Quantum Core */}
      <div className="nc-grid nc-grid-two">
        <div className="nc-col nc-health-col">
          <div className="nc-col-head">
            <span>NEURAL &amp; STRATEGY HEALTH</span>
            <small>{marketSession.istTimeLabel}</small>
          </div>
          <div className="nc-meters-list">
            <SegmentedBar
              label="HISTORICAL COVERAGE"
              valueLabel={`${historyCoveragePct}%`}
              sublabel={`${candlesLoadedCount} of ${totalIndexCount || 5} indices loaded (5m + 1D)`}
              percent={historyCoveragePct}
              tone="crimson"
            />
            <SegmentedBar
              label="STRATEGIES READY"
              valueLabel={`${strategyReadyPct}%`}
              sublabel={readyStrategies.length > 0 ? "Prepared internally for 09:15 IST open" : "Preparing internal index models"}
              percent={strategyReadyPct}
              tone="cyan"
            />
            <SegmentedBar
              label="COMBO PASS RATE"
              valueLabel={`${comboPassPct}%`}
              sublabel={`${totalCombosPassed} / ${totalCombosTested} historical setups passed`}
              percent={comboPassPct}
              tone="emerald"
            />
            <SegmentedBar
              label="NEURAL TICK MATURITY"
              valueLabel={`${totalLabeledTicks} ticks`}
              sublabel="Online 4→8→1 MLP + Logistic weights"
              percent={tickMaturityPct}
              tone="cyan"
            />
          </div>
        </div>

        <div className="nc-col nc-core-col">
          <div className="nc-col-head">
            <span>THE ENDLESS LOOP · QUANTUM CORE</span>
            <small>{liveUpstoxActive ? "LIVE UPSTOX ROUTE" : "₹5.00L PAPER ENGINE"}</small>
          </div>

          <div className="nc-visual-stage">
            <span className="nc-lane-pill lane-top">history/ · {candlesLoadedCount} indices · 5m + 1D</span>
            <span className="nc-lane-pill lane-right">combos/ · {totalCombosPassed} passing</span>
            <span className="nc-lane-pill lane-bottom">execute/ · {marketSession.isLive ? "1:3+ auto live" : "standby · ready"}</span>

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
                {marketSession.isLive ? "LIVE AUTO" : "PREP READY"}
              </text>
            </svg>
          </div>

          <div className="nc-core-diag">
            <div><span>ARCHITECTURE</span><b>4→8→1 MLP + BUS</b></div>
            <div><span>SESSION</span><b className={marketSession.isLive ? "positive" : ""}>{marketSession.phase}</b></div>
            <div><span>NEXT WINDOW</span><b>{marketSession.nextOpenLabel}</b></div>
          </div>
        </div>
      </div>

      <div className="nc-bottom-bar">
        <div className="nc-pipeline" role="list" aria-label="Neural strategy execution pipeline">
          {pipelineStages.map((stage, idx) => {
            const isActive = stage.step === activeStage;
            const isComplete = stage.step < activeStage;
            return (
              <div className="nc-pipe-wrap" key={stage.step} role="listitem">
                <div className={`nc-pipe-node ${isActive ? "active" : isComplete ? "complete" : ""}`}>
                  <span className="nc-pipe-num">0{stage.step}</span>
                  <div>
                    <b>{stage.title}</b>
                    <small>{stage.detail}</small>
                  </div>
                </div>
                {idx < pipelineStages.length - 1 && <span className="nc-pipe-arrow" aria-hidden="true">→</span>}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
