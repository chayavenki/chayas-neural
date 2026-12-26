"""Event-driven historical option backtester using observed bid/ask snapshots only."""
from __future__ import annotations

import pandas as pd


def _intrinsic(spot: float, strike: float, option_type: str) -> float:
    return max(0.0, spot - strike) if option_type == "CE" else max(0.0, strike - spot)


def run_backtest(snapshots: pd.DataFrame, trades: list[dict], lot_sizes: dict[str, int],
                 fee_per_lot_per_side: float = 0.0, slippage_bps: float = 0.0) -> dict:
    """Each trade has entry_time, exit_time and legs[{contract_id, side, lots}].

    side=+1 buys; side=-1 sells. Entry buys cross ask, exits cross bid; shorts
    enter at bid and exit at ask. Missing marks are rejected, never forward-filled.
    Expired legs settle to intrinsic using the underlying spot at the requested exit
    snapshot. Costs/slippage are charged on both entry and exit notional.
    """
    required = {"timestamp", "contract_id", "underlying", "expiry", "strike", "option_type",
                "bid", "ask", "underlying_close"}
    if required.difference(snapshots.columns):
        raise ValueError(f"Snapshots missing: {', '.join(sorted(required.difference(snapshots.columns)))}")
    if fee_per_lot_per_side < 0 or slippage_bps < 0:
        raise ValueError("costs must be non-negative")
    data = snapshots.copy()
    data["timestamp"] = pd.to_datetime(data["timestamp"], utc=True)
    data["expiry"] = pd.to_datetime(data["expiry"], utc=True)
    data = data.sort_values(["timestamp", "contract_id"])
    if data.duplicated(["timestamp", "contract_id"]).any():
        raise ValueError("duplicate contract snapshots")
    lookup = {(r.timestamp, r.contract_id): r for r in data.itertuples(index=False)}
    underlying_lookup = {}
    for r in data.itertuples(index=False):
        underlying_lookup[(r.timestamp, r.underlying)] = float(r.underlying_close)
    results = []
    rejected = []
    for trade in trades:
        entry_time = pd.Timestamp(trade["entry_time"])
        exit_time = pd.Timestamp(trade["exit_time"])
        if entry_time.tzinfo is None or exit_time.tzinfo is None or exit_time <= entry_time:
            rejected.append({"trade_id": trade.get("trade_id"), "reason": "invalid_time_window"})
            continue
        entry_time, exit_time = entry_time.tz_convert("UTC"), exit_time.tz_convert("UTC")
        pnl = 0.0
        costs = 0.0
        legs_out = []
        failed = None
        for leg in trade["legs"]:
            contract_id, side, lots = leg["contract_id"], int(leg["side"]), int(leg["lots"])
            if side not in (-1, 1) or lots <= 0:
                failed = "invalid_leg"
                break
            entry = lookup.get((entry_time, contract_id))
            if entry is None:
                failed = "missing_entry_snapshot"
                break
            if pd.Timestamp(entry.expiry) <= entry_time:
                failed = "contract_expired_before_entry"
                break
            lot_size = int(lot_sizes.get(entry.underlying, 0))
            if lot_size <= 0:
                failed = "missing_lot_size"
                break
            entry_px = float(entry.ask if side > 0 else entry.bid)
            entry_px *= (1 + slippage_bps / 10000) if side > 0 else (1 - slippage_bps / 10000)
            exit_row = lookup.get((exit_time, contract_id))
            if pd.Timestamp(entry.expiry) <= exit_time:
                expiry_time = pd.Timestamp(entry.expiry)
                spot = underlying_lookup.get((expiry_time, entry.underlying))
                if spot is None:
                    failed = "missing_exact_expiry_settlement_spot"
                    break
                exit_px = _intrinsic(spot, float(entry.strike), entry.option_type)
                exit_method = "expiry_intrinsic_at_expiry"
            elif exit_row is not None:
                exit_px = float(exit_row.bid if side > 0 else exit_row.ask)
                exit_px *= (1 - slippage_bps / 10000) if side > 0 else (1 + slippage_bps / 10000)
                exit_method = "observed_bid_ask"
            else:
                failed = "missing_exit_snapshot"
                break
            units = lots * lot_size
            leg_pnl = side * (exit_px - entry_px) * units
            pnl += leg_pnl
            costs += fee_per_lot_per_side * lots * 2
            legs_out.append({"contract_id": contract_id, "lots": lots, "lot_size": lot_size,
                             "entry_price": entry_px, "exit_price": exit_px,
                             "exit_method": exit_method, "gross_pnl": leg_pnl})
        if failed:
            rejected.append({"trade_id": trade.get("trade_id"), "reason": failed})
            continue
        results.append({"trade_id": trade.get("trade_id"), "gross_pnl": pnl,
                        "costs": costs, "net_pnl": pnl - costs, "legs": legs_out})
    net = [r["net_pnl"] for r in results]
    gross_profit = sum(x for x in net if x > 0)
    gross_loss = abs(sum(x for x in net if x < 0))
    return {"research_only": True, "status": "EVALUATED", "trades": results, "rejected": rejected,
            "summary": {"accepted": len(results), "rejected": len(rejected), "net_pnl": sum(net),
                        "win_rate": sum(x > 0 for x in net) / len(net) if net else 0.0,
                        "profit_factor": gross_profit / gross_loss if gross_loss else None},
            "warnings": ["No synthetic fills or forward-filled prices are used.",
                         "Expiry settlement uses intrinsic value and must be configured to match the contract's actual settlement rules.",
                         "Fees are caller-supplied estimates; taxes, exchange charges, STT, stamp duty and broker-specific rules must be added."]}
