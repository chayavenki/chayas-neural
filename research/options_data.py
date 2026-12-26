"""Canonical, point-in-time-safe loader for historical option-chain snapshots."""
from __future__ import annotations

import pandas as pd

REQUIRED = {"timestamp", "underlying", "expiry", "strike", "option_type", "bid", "ask",
            "volume", "oi", "underlying_close"}


def load_option_chain(path: str, max_spread_pct: float = 0.50) -> pd.DataFrame:
    frame = pd.read_csv(path)
    missing = REQUIRED.difference(frame.columns)
    if missing:
        raise ValueError(f"Missing option-chain columns: {', '.join(sorted(missing))}")
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, errors="coerce")
    frame["expiry"] = pd.to_datetime(frame["expiry"], utc=True, errors="coerce")
    numeric = ["strike", "bid", "ask", "volume", "oi", "underlying_close"]
    for col in numeric:
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    frame["underlying"] = frame["underlying"].astype(str).str.strip().str.upper()
    frame["option_type"] = frame["option_type"].astype(str).str.upper().replace({"CALL": "CE", "PUT": "PE"})
    frame = frame.dropna(subset=["timestamp", "expiry", *numeric])
    valid = (
        frame["underlying"].ne("") & frame["option_type"].isin(["CE", "PE"])
        & (frame["strike"] > 0) & (frame["underlying_close"] > 0)
        & (frame["bid"] > 0) & (frame["ask"] >= frame["bid"])
        & (frame["volume"] >= 0) & (frame["oi"] >= 0)
        & (frame["timestamp"] < frame["expiry"])
    )
    frame = frame.loc[valid].copy()
    mid = (frame["bid"] + frame["ask"]) / 2
    frame["spread_pct"] = (frame["ask"] - frame["bid"]) / mid
    frame = frame[frame["spread_pct"] <= max_spread_pct].copy()
    frame["contract_id"] = (
        frame["underlying"] + "|" + frame["expiry"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        + "|" + frame["strike"].map(lambda x: f"{x:g}") + "|" + frame["option_type"]
    )
    keys = ["timestamp", "contract_id"]
    if frame.duplicated(keys).any():
        raise ValueError("Duplicate contract snapshots at the same timestamp")
    if frame.empty:
        raise ValueError("No valid option-chain snapshots after validation")
    return frame.sort_values(["timestamp", "underlying", "expiry", "strike", "option_type"]).reset_index(drop=True)
