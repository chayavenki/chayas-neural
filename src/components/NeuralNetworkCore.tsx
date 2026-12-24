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

import type {
  EngineLoopTelemetry,
  IndianMarketSession,
  InterModelDecision,
  MarketGroup,
  PreparedIndexStrategy,
} from "../market";
