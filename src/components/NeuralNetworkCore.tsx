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
  liveExecutionActive: boolean;
}

function Metric({ label, value, detail, percent }: {
  label: string;
  value: string;
  detail: string;
  percent: number;
}) {
  const safePercent = Math.max(0, Math.min(100, percent));
  return (
    <div className="nc-compact-metric">
      <div className="nc-compact-metric-head">
        <span>{label}</span>
        <b>{value}</b>
      </div>
      <div className="nc-compact-track" aria-hidden="true">
        <span style={{ width: `${safePercent}%` }} />
      </div>
      <small>{detail}</small>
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
  liveExecutionActive,
}: NeuralNetworkCoreProps) {
  const strategyList = Object.values(strategies);
  const readyStrategies = strategyList.filter((strategy) => strategy.status === "READY");
  const waitingStrategies = strategyList.filter((strategy) => strategy.status === "WAITING_DATA").length;
  const unqualifiedStrategies = strategyList.filter((strategy) => strategy.status === "NO_QUALIFIED_SETUP").length;
  const combosTested = readyStrategies.reduce((sum, strategy) => sum + strategy.combinationsTested, 0);
  const combosPassed = readyStrategies.reduce((sum, strategy) => sum + strategy.passingCombinations, 0);
  const activeSignals = Object.values(decisions).filter((decision) => decision.action !== "HOLD").length;
  const denominator = Math.max(1, totalIndexCount);
  const historyPct = Math.min(100, Math.round((candlesLoadedCount / denominator) * 100));
  const readyPct = Math.min(100, Math.round((readyStrategies.length / denominator) * 100));
  const comboPct = combosTested > 0 ? Math.round((combosPassed / combosTested) * 100) : 0;
  const tickPct = Math.min(100, Math.round((totalLabeledTicks / 150) * 100));
  const setupDetail = readyStrategies.length > 0
    ? `${readyStrategies.length} validated · ${unqualifiedStrategies} no edge · ${waitingStrategies} waiting`
    : `${waitingStrategies} waiting for 60×5m + 20×1D · ${unqualifiedStrategies} no qualified edge`;
  const paperLakhs = (paperBalance / 100_000).toFixed(2);
  const stages = [
    { title: "History", detail: `${candlesLoadedCount}/${totalIndexCount || 5} indices` },
    { title: "Strategies", detail: `${readyStrategies.length} validated` },
    { title: "Consensus", detail: `${activeSignals} active signals` },
    { title: "Execution", detail: `${openPositionsCount} open positions` },
  ];

  return (
    <section className="panel neural-core-hud nc-compact" aria-label="Quantum Core status">
      <header className="nc-compact-header">
        <div>
          <span className="nc-compact-eyebrow">CHAYAS NEURAL ENGINE</span>
          <h2>QUANTUM CORE</h2>
          <p>Scheduled market analysis · historical validation · signal consensus</p>
        </div>
        <div className="nc-compact-status">
          <span className={marketSession.isLive ? "is-live" : "is-standby"} />
          <b>{marketSession.isLive ? "MARKET LIVE" : marketSession.phase === "PRE_OPEN" ? "PRE-OPEN" : "MARKET CLOSED"}</b>
          <small>{marketSession.istTimeLabel}</small>
        </div>
      </header>

      <div className="nc-compact-grid">
        <Metric label="HISTORICAL COVERAGE" value={`${historyPct}%`} detail={`${candlesLoadedCount} of ${totalIndexCount || 5} indices loaded`} percent={historyPct} />
        <Metric label="VALIDATED STRATEGIES" value={`${readyPct}%`} detail={setupDetail} percent={readyPct} />
        <Metric label="COMBINATION PASS RATE" value={`${comboPct}%`} detail={`${combosPassed} of ${combosTested} tested combinations`} percent={comboPct} />
        <Metric label="MODEL TRAINING" value={String(totalLabeledTicks)} detail="Labeled online ticks" percent={tickPct} />
      </div>

      <div className="nc-compact-footer">
        <div className="nc-compact-pipeline" aria-label="Neural execution pipeline">
          {stages.map((stage, index) => (
            <div className="nc-compact-stage" key={stage.title}>
              <span>{String(index + 1).padStart(2, "0")}</span>
              <div><b>{stage.title}</b><small>{stage.detail}</small></div>
            </div>
          ))}
        </div>
        <div className="nc-compact-account">
          <span>MODE</span><b>{liveExecutionActive ? "LIVE EXECUTION" : "PAPER ENGINE"}</b>
          <span>PAPER BALANCE</span><b>₹{paperLakhs}L</b>
          <span>NEXT SESSION</span><b>{marketSession.nextOpenLabel}</b>
        </div>
      </div>
    </section>
  );
}
