"""Offline, contract-level options strategy research. Never connects to a broker."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

REQUIRED = {
    "timestamp", "underlying", "underlying_close", "option_type", "strike", "expiry",
    "bid", "ask", "volume", "oi", "iv", "delta",
}


def load_option_snapshots(path: str) -> pd.DataFrame:
    frame = pd.read_csv(path)
    missing = REQUIRED.difference(frame.columns)
    if missing:
        raise ValueError(f"Missing option snapshot columns: {', '.join(sorted(missing))}")
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, errors="coerce")
    frame["expiry"] = pd.to_datetime(frame["expiry"], utc=True, errors="coerce")
    numeric = ["underlying_close", "strike", "bid", "ask", "volume", "oi", "iv", "delta"]
    for col in numeric:
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    frame["option_type"] = frame["option_type"].astype(str).str.upper()
    frame = frame.dropna(subset=["timestamp", "expiry", "underlying", *numeric])
    frame = frame[
        frame["option_type"].isin(["CE", "PE"])
        & (frame["underlying_close"] > 0) & (frame["strike"] > 0)
        & (frame["bid"] > 0) & (frame["ask"] >= frame["bid"])
        & (frame["volume"] > 0) & (frame["oi"] > 0)
        & (frame["iv"] > 0) & (frame["iv"] < 5)
    ].copy()
    if frame.empty:
        raise ValueError("No valid liquid option snapshots found")
    return frame.sort_values(["underlying", "timestamp", "expiry", "option_type", "strike"]).reset_index(drop=True)


def _features(frame: pd.DataFrame) -> pd.DataFrame:
    under = frame[["timestamp", "underlying", "underlying_close"]].drop_duplicates(
        ["underlying", "timestamp"]
    ).sort_values(["underlying", "timestamp"]).copy()
    pieces = []
    for _, group in under.groupby("underlying", sort=False):
        g = group.copy()
        close = g["underlying_close"]
        g["ema_fast"] = close.ewm(span=8, adjust=False, min_periods=8).mean()
        g["ema_slow"] = close.ewm(span=21, adjust=False, min_periods=21).mean()
        g["rv20"] = close.pct_change().rolling(20, min_periods=20).std() * np.sqrt(252 * 75)
        g["rv5"] = close.pct_change().rolling(5, min_periods=5).std() * np.sqrt(252 * 75)
        g["high20"] = close.shift(1).rolling(20, min_periods=20).max()
        g["low20"] = close.shift(1).rolling(20, min_periods=20).min()
        g["ema_gap"] = (g["ema_fast"] / g["ema_slow"] - 1).abs()
        pieces.append(g)
    return pd.concat(pieces, ignore_index=True)


def _option_at(chain: pd.DataFrame, option_type: str, target: float, min_delta=0.20, max_delta=0.80):
    candidates = chain[chain["option_type"].eq(option_type)].copy()
    candidates = candidates[candidates["delta"].abs().between(min_delta, max_delta)]
    if candidates.empty:
        return None
    return candidates.loc[(candidates["strike"] - target).abs().idxmin()]


def backtest_options(frame: pd.DataFrame, hold_bars: int = 5, min_dte: int = 3,
                     max_dte: int = 30, iv_discount: float = 0.80,
                     cost_per_leg: float = 20.0) -> dict:
    """Evaluate long straddles, trend buys, defined-risk credit spreads and breakouts.

    Entry buys use ask and sells use bid; exits use the opposite side. Cost is charged
    per leg per round trip. Credit spreads are capped at width minus entry credit.
    """
    if hold_bars < 1 or min_dte < 1 or max_dte <= min_dte or cost_per_leg < 0:
        raise ValueError("Invalid holding period, expiry window, or transaction cost")
    frame = frame.copy()
    features = _features(frame)
    frame = frame.merge(features.drop(columns=["underlying_close"]), on=["timestamp", "underlying"], how="left")
    timeline = {u: list(g["timestamp"].drop_duplicates().sort_values()) for u, g in frame.groupby("underlying")}
    rows = []
    for (underlying, timestamp), chain_all in frame.groupby(["underlying", "timestamp"], sort=True):
        times = timeline[underlying]
        pos = times.index(timestamp)
        exit_pos = pos + hold_bars
        if exit_pos >= len(times):
            continue
        exit_time = times[exit_pos]
        chain = chain_all.copy()
        dte = (chain["expiry"] - timestamp).dt.total_seconds() / 86400
        chain = chain[dte.between(min_dte, max_dte)]
        if chain.empty:
            continue
        spot = float(chain["underlying_close"].iloc[0])
        atm_ce = _option_at(chain, "CE", spot)
        atm_pe = _option_at(chain, "PE", spot)
        rv = float(chain["rv20"].iloc[0]) if pd.notna(chain["rv20"].iloc[0]) else np.nan
        rv_fast = float(chain["rv5"].iloc[0]) if pd.notna(chain["rv5"].iloc[0]) else np.nan
        fast = chain["ema_fast"].iloc[0]
        slow = chain["ema_slow"].iloc[0]
        high = chain["high20"].iloc[0]
        low = chain["low20"].iloc[0]
        gap = chain["ema_gap"].iloc[0]
        # A common exit snapshot is required; missing marks invalidate the trade.
        exit_chain = frame[(frame["underlying"] == underlying) & (frame["timestamp"] == exit_time)]
        def mark(contract):
            if contract is None:
                return None
            match = exit_chain[(exit_chain["expiry"] == contract["expiry"])
                               & (exit_chain["option_type"] == contract["option_type"])
                               & (exit_chain["strike"] == contract["strike"])]
            return None if match.empty else match.iloc[0]
        def record(strategy, legs, pnl, max_loss=None):
            costs = cost_per_leg * 2 * len(legs)
            rows.append({"strategy": strategy, "underlying": underlying,
                         "entry_time": timestamp.isoformat(), "exit_time": exit_time.isoformat(),
                         "legs": len(legs), "gross_pnl": float(pnl),
                         "transaction_costs": float(costs), "net_pnl": float(pnl - costs),
                         "defined_max_loss": None if max_loss is None else float(max_loss + costs)})
        # 1) IV-discount long straddle: buy ATM call + put when IV is cheap vs realised vol.
        if atm_ce is not None and atm_pe is not None and np.isfinite(rv):
            avg_iv = (float(atm_ce["iv"]) + float(atm_pe["iv"])) / 2
            if avg_iv < rv * iv_discount:
                xce, xpe = mark(atm_ce), mark(atm_pe)
                if xce is not None and xpe is not None:
                    gross = (float(xce["bid"]) - float(atm_ce["ask"])
                             + float(xpe["bid"]) - float(atm_pe["ask"]))
                    record("IV_DISCOUNT_LONG_STRADDLE", [atm_ce, atm_pe], gross)
        # 2/4) Trend and expiry-aware long premium: direction + moderate delta + DTE filter.
        direction = "CE" if pd.notna(fast) and pd.notna(slow) and fast > slow else (
            "PE" if pd.notna(fast) and pd.notna(slow) and fast < slow else None)
        if direction:
            contract = _option_at(chain, direction, spot, 0.35, 0.65)
            exit_contract = mark(contract)
            if contract is not None and exit_contract is not None:
                name = "EXPIRY_AWARE_TREND_OPTION" if min_dte >= 5 else "TREND_OPTION_BUY"
                gross = float(exit_contract["bid"]) - float(contract["ask"])
                record(name, [contract], gross)
        # 3) Range regime: defined-risk call credit spread, never an uncovered short.
        if pd.notna(gap) and gap < 0.002 and atm_ce is not None:
            short = _option_at(chain, "CE", spot * 1.01, 0.20, 0.55)
            if short is not None:
                width = max(1.0, spot * 0.01)
                long = _option_at(chain, "CE", float(short["strike"]) + width, 0.10, 0.50)
                xs, xl = mark(short), mark(long)
                if long is not None and xs is not None and xl is not None and long["strike"] > short["strike"]:
                    credit = float(short["bid"]) - float(long["ask"])
                    spread_width = float(long["strike"] - short["strike"])
                    if 0 < credit < spread_width:
                        max_loss = spread_width - credit
                        exit_debit = float(xs["ask"]) - float(xl["bid"])
                        gross = max(-max_loss, min(credit - exit_debit, credit))
                        record("RANGE_DEFINED_RISK_CALL_CREDIT_SPREAD", [short, long], gross, max_loss)
            short_put = _option_at(chain, "PE", spot * 0.99, 0.20, 0.55)
            if short_put is not None:
                width = max(1.0, spot * 0.01)
                long_put = _option_at(chain, "PE", float(short_put["strike"]) - width, 0.10, 0.50)
                xshort, xlong = mark(short_put), mark(long_put)
                if long_put is not None and xshort is not None and xlong is not None and long_put["strike"] < short_put["strike"]:
                    credit = float(short_put["bid"]) - float(long_put["ask"])
                    spread_width = float(short_put["strike"] - long_put["strike"])
                    if 0 < credit < spread_width:
                        max_loss = spread_width - credit
                        exit_debit = float(xshort["ask"]) - float(xlong["bid"])
                        gross = max(-max_loss, min(credit - exit_debit, credit))
                        record("RANGE_DEFINED_RISK_PUT_CREDIT_SPREAD", [short_put, long_put], gross, max_loss)
        # 5) Volatility breakout: confirmed close beyond prior 20-bar range + RV expansion.
        breakout = (pd.notna(high) and spot > high) or (pd.notna(low) and spot < low)
        if breakout and np.isfinite(rv) and np.isfinite(rv_fast) and rv_fast > rv * 1.25 and direction:
            contract = _option_at(chain, direction, spot, 0.35, 0.65)
            exit_contract = mark(contract)
            if contract is not None and exit_contract is not None:
                gross = float(exit_contract["bid"]) - float(contract["ask"])
                record("VOLATILITY_BREAKOUT_OPTION_BUY", [contract], gross)
    trades = pd.DataFrame(rows)
    if trades.empty:
        return {"research_only": True, "status": "NO_ELIGIBLE_TRADES", "trades": [], "summary": {}}
    summary = {}
    for strategy, group in trades.groupby("strategy"):
        pnl = group["net_pnl"]
        summary[strategy] = {
            "trades": int(len(group)), "net_pnl": float(pnl.sum()),
            "win_rate": float((pnl > 0).mean()),
            "average_net_pnl": float(pnl.mean()),
            "max_defined_loss": float(group["defined_max_loss"].dropna().max())
                if group["defined_max_loss"].notna().any() else None,
        }
    return {"research_only": True, "status": "EVALUATED", "summary": summary,
            "trades": trades.to_dict(orient="records"),
            "warnings": ["Offline historical simulation only; no broker or order integration.",
                         "Supply synchronized contract-level bid/ask snapshots and realistic per-leg costs.",
                         "Greeks and IV are filters, not a full option-pricing or expiry-payoff model.",
                         "Credit spread P&L is mark-to-market; defined max loss is width less entry credit.",
                         "Do not promote strategies without out-of-sample periods and expiry settlement validation."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", required=True, help="Historical option-chain snapshots")
    parser.add_argument("--hold-bars", type=int, default=5)
    parser.add_argument("--min-dte", type=int, default=3)
    parser.add_argument("--max-dte", type=int, default=30)
    parser.add_argument("--iv-discount", type=float, default=0.80)
    parser.add_argument("--cost-per-leg", type=float, default=20.0)
    parser.add_argument("--output", default="research/options-results.json")
    args = parser.parse_args()
    frame = load_option_snapshots(args.csv)
    report = backtest_options(frame, args.hold_bars, args.min_dte, args.max_dte,
                              args.iv_discount, args.cost_per_leg)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, default=str), encoding="utf-8")
    print(json.dumps({"output": str(output), "status": report["status"],
                      "strategies": list(report.get("summary", {}))}, indent=2))


if __name__ == "__main__":
    main()
