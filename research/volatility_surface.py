"""Point-in-time implied-volatility surface and realised-volatility diagnostics."""
from __future__ import annotations

import numpy as np
import pandas as pd


REQUIRED = {"timestamp", "underlying", "expiry", "underlying_close", "option_type",
            "strike", "iv", "delta"}


def build_volatility_surface(snapshots: pd.DataFrame, rv_lookback: int = 20,
                             bars_per_year: int = 252 * 75,
                             atm_moneyness_band: float = 0.02) -> pd.DataFrame:
    """Build expiry-level ATM IV, 25-delta skew and IV-minus-RV from observed snapshots.

    IV and realised volatility are annualised decimals (20% = 0.20). The RV
    estimate uses only returns observed at or before each snapshot timestamp.
    A minimum of rv_lookback + 1 underlying observations is required.
    """
    missing = REQUIRED.difference(snapshots.columns)
    if missing:
        raise ValueError(f"Missing columns: {', '.join(sorted(missing))}")
    if rv_lookback < 2 or bars_per_year < 1 or atm_moneyness_band <= 0:
        raise ValueError("invalid volatility-surface settings")
    frame = snapshots.copy()
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, errors="coerce")
    frame["expiry"] = pd.to_datetime(frame["expiry"], utc=True, errors="coerce")
    for col in ("underlying_close", "strike", "iv", "delta"):
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    frame["option_type"] = frame["option_type"].astype(str).str.upper()
    frame = frame.dropna(subset=list(REQUIRED))
    frame = frame[
        frame["option_type"].isin(["CE", "PE"])
        & (frame["underlying_close"] > 0) & (frame["strike"] > 0)
        & (frame["iv"] > 0) & (frame["iv"] < 5)
        & (frame["timestamp"] < frame["expiry"])
        & frame["delta"].between(-1, 1)
    ].copy()
    if frame.empty:
        raise ValueError("No valid option observations")
    frame["log_moneyness"] = np.log(frame["strike"] / frame["underlying_close"])
    under = (frame[["timestamp", "underlying", "underlying_close"]]
             .drop_duplicates(["underlying", "timestamp"])
             .sort_values(["underlying", "timestamp"]))
    rv_parts = []
    for underlying, group in under.groupby("underlying", sort=False):
        g = group.copy()
        returns = g["underlying_close"].pct_change()
        # At timestamp t, the return ending at t is known; no future rows are used.
        g["rv_annualized"] = returns.rolling(rv_lookback, min_periods=rv_lookback).std() * np.sqrt(bars_per_year)
        rv_parts.append(g[["timestamp", "underlying", "rv_annualized"]])
    rv = pd.concat(rv_parts, ignore_index=True)
    rows = []
    for (underlying, timestamp, expiry), group in frame.groupby(
        ["underlying", "timestamp", "expiry"], sort=True
    ):
        atm = group[group["log_moneyness"].abs() <= atm_moneyness_band]
        if atm.empty:
            atm = group.loc[[group["log_moneyness"].abs().idxmin()]]
        atm_iv = float(atm["iv"].median())
        puts = group[group["option_type"].eq("PE")].copy()
        calls = group[group["option_type"].eq("CE")].copy()
        put25 = None if puts.empty else float(puts.loc[(puts["delta"].abs() - 0.25).abs().idxmin(), "iv"])
        call25 = None if calls.empty else float(calls.loc[(calls["delta"].abs() - 0.25).abs().idxmin(), "iv"])
        rows.append({
            "timestamp": timestamp, "underlying": underlying, "expiry": expiry,
            "dte": (expiry - timestamp).total_seconds() / 86400,
            "atm_iv": atm_iv, "put_25d_iv": put25, "call_25d_iv": call25,
            "put_call_25d_skew": None if put25 is None or call25 is None else put25 - call25,
            "contracts": int(len(group)),
        })
    result = pd.DataFrame(rows).merge(rv, on=["timestamp", "underlying"], how="left")
    result["variance_risk_premium"] = result["atm_iv"] - result["rv_annualized"]
    return result.sort_values(["underlying", "timestamp", "expiry"]).reset_index(drop=True)
