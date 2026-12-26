"""Causal candle features and forward labels for offline model research."""
from __future__ import annotations

import numpy as np
import pandas as pd

REQUIRED = {"timestamp", "instrument", "open", "high", "low", "close", "volume"}


def load_candles(path: str) -> pd.DataFrame:
    frame = pd.read_csv(path)
    missing = REQUIRED.difference(frame.columns)
    if missing:
        raise ValueError(f"Missing required CSV columns: {', '.join(sorted(missing))}")
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, errors="coerce")
    if frame["timestamp"].isna().any():
        raise ValueError("timestamp contains invalid values")
    for column in ("open", "high", "low", "close", "volume"):
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    if "oi" in frame:
        frame["oi"] = pd.to_numeric(frame["oi"], errors="coerce")
    else:
        frame["oi"] = np.nan
    frame = frame.dropna(subset=["instrument", "open", "high", "low", "close", "volume"])
    valid = (
        (frame[["open", "high", "low", "close"]] > 0).all(axis=1)
        & (frame["volume"] >= 0)
        & (frame["high"] >= frame[["open", "close", "low"]].max(axis=1))
        & (frame["low"] <= frame[["open", "close", "high"]].min(axis=1))
    )
    frame = frame.loc[valid].copy()
    frame = frame.sort_values(["instrument", "timestamp"]).drop_duplicates(
        ["instrument", "timestamp"], keep="last"
    )
    if frame.empty:
        raise ValueError("No valid candle rows found")
    return frame.reset_index(drop=True)


def build_features(candles: pd.DataFrame, horizon: int = 3) -> pd.DataFrame:
    """Build features from current/past bars and a future direction label."""
    if horizon < 1:
        raise ValueError("horizon must be >= 1")
    parts = []
    for instrument, raw in candles.groupby("instrument", sort=False):
        g = raw.sort_values("timestamp").copy()
        close, high, low, volume = g["close"], g["high"], g["low"], g["volume"]
        f = pd.DataFrame(index=g.index)
        for period in (1, 3, 5, 10, 20):
            f[f"return_{period}"] = close.pct_change(period)
        f["range_pct"] = (high - low) / close
        f["body_pct"] = (close - g["open"]) / g["open"]
        previous_close = close.shift(1)
        true_range = pd.concat(
            [(high - low), (high - previous_close).abs(), (low - previous_close).abs()],
            axis=1,
        ).max(axis=1)
        f["atr_pct_14"] = true_range.rolling(14, min_periods=14).mean() / close
        f["realized_vol_10"] = close.pct_change().rolling(10, min_periods=10).std()
        f["realized_vol_20"] = close.pct_change().rolling(20, min_periods=20).std()
        ema_fast = close.ewm(span=5, adjust=False, min_periods=5).mean()
        ema_slow = close.ewm(span=20, adjust=False, min_periods=20).mean()
        f["ema_spread"] = ema_fast / ema_slow - 1
        delta = close.diff()
        gain = delta.clip(lower=0).rolling(14, min_periods=14).mean()
        loss = (-delta.clip(upper=0)).rolling(14, min_periods=14).mean()
        rs = gain / loss.replace(0, np.nan)
        f["rsi_14"] = 100 - 100 / (1 + rs)
        vol_mean = volume.rolling(20, min_periods=20).mean()
        vol_std = volume.rolling(20, min_periods=20).std()
        f["volume_z20"] = (volume - vol_mean) / vol_std.replace(0, np.nan)
        f["oi_change_5"] = g["oi"].pct_change(5).replace([np.inf, -np.inf], np.nan).fillna(0.0)
        future_return = close.shift(-horizon) / close - 1
        f["forward_return"] = future_return
        f["label"] = np.where(future_return.notna(), (future_return > 0).astype(float), np.nan)
        f["timestamp"] = g["timestamp"]
        f["instrument"] = instrument
        parts.append(f.reset_index(drop=True))
    result = pd.concat(parts, ignore_index=True)
    feature_columns = [c for c in result.columns if c not in {"timestamp", "instrument", "forward_return", "label"}]
    result[feature_columns] = result[feature_columns].replace([np.inf, -np.inf], np.nan)
    return result.dropna(subset=feature_columns + ["forward_return", "label"]).reset_index(drop=True)


FEATURE_COLUMNS = [
    "return_1", "return_3", "return_5", "return_10", "return_20",
    "range_pct", "body_pct", "atr_pct_14", "realized_vol_10",
    "realized_vol_20", "ema_spread", "rsi_14", "volume_z20", "oi_change_5",
]
