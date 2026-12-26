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


def load_point_in_time_lot_sizes(chain: pd.DataFrame, contract_master_path: str) -> pd.DataFrame:
    """Attach historically effective lot sizes; never use a future contract-master row.

    Contract master CSV columns: underlying,effective_from,effective_to,lot_size.
    effective_to may be blank and is inclusive. The master must be versioned by date.
    """
    required_chain = {"timestamp", "underlying"}
    if required_chain.difference(chain.columns):
        raise ValueError("chain requires timestamp and underlying")
    master = pd.read_csv(contract_master_path)
    required_master = {"underlying", "effective_from", "effective_to", "lot_size"}
    missing = required_master.difference(master.columns)
    if missing:
        raise ValueError(f"Contract master missing columns: {', '.join(sorted(missing))}")
    source = chain.copy()
    source["timestamp"] = pd.to_datetime(source["timestamp"], utc=True, errors="coerce")
    source["underlying"] = source["underlying"].astype(str).str.strip().str.upper()
    master["underlying"] = master["underlying"].astype(str).str.strip().str.upper()
    master["effective_from"] = pd.to_datetime(master["effective_from"], utc=True, errors="coerce")
    master["effective_to"] = pd.to_datetime(master["effective_to"], utc=True, errors="coerce")
    master["lot_size"] = pd.to_numeric(master["lot_size"], errors="coerce")
    if source["timestamp"].isna().any() or master["effective_from"].isna().any():
        raise ValueError("timestamps in chain/contract master must be valid")
    if master["lot_size"].isna().any() or (master["lot_size"] <= 0).any():
        raise ValueError("lot_size values must be positive")
    if master.duplicated(["underlying", "effective_from"]).any():
        raise ValueError("duplicate contract-master effective dates")
    pieces = []
    for underlying, rows in source.groupby("underlying", sort=False):
        versions = master[master["underlying"].eq(underlying)].sort_values("effective_from")
        if versions.empty:
            raise ValueError(f"No contract-master history for {underlying}")
        left = rows.sort_values("timestamp").copy()
        right = versions[["effective_from", "effective_to", "lot_size"]].sort_values("effective_from")
        merged = pd.merge_asof(left, right, left_on="timestamp", right_on="effective_from",
                               direction="backward", allow_exact_matches=True)
        invalid = merged["effective_from"].isna() | (
            merged["effective_to"].notna() & (merged["timestamp"] > merged["effective_to"])
        )
        if invalid.any():
            raise ValueError(f"Missing point-in-time lot size for {underlying} at one or more timestamps")
        merged = merged.drop(columns=["effective_from", "effective_to"])
        pieces.append(merged)
    return pd.concat(pieces, ignore_index=True).sort_values(
        ["timestamp", "underlying"]
    ).reset_index(drop=True)


def data_quality_report(frame: pd.DataFrame, expected_interval_seconds: int | None = None) -> dict:
    """Summarise coverage and quote quality; does not repair or forward-fill observations."""
    required = {"timestamp", "underlying", "contract_id", "bid", "ask", "volume", "oi"}
    missing = required.difference(frame.columns)
    if missing:
        raise ValueError(f"Data quality report missing columns: {', '.join(sorted(missing))}")
    data = frame.copy()
    data["timestamp"] = pd.to_datetime(data["timestamp"], utc=True, errors="coerce")
    for col in ("bid", "ask", "volume", "oi"):
        data[col] = pd.to_numeric(data[col], errors="coerce")
    valid_quotes = data["bid"].gt(0) & data["ask"].ge(data["bid"])
    mid = (data["bid"] + data["ask"]) / 2
    spread = ((data["ask"] - data["bid"]) / mid).where(valid_quotes)
    gaps = {}
    if expected_interval_seconds is not None:
        if expected_interval_seconds <= 0:
            raise ValueError("expected_interval_seconds must be positive")
        for underlying, group in data.dropna(subset=["timestamp"]).groupby("underlying"):
            times = group["timestamp"].drop_duplicates().sort_values()
            delta = times.diff().dt.total_seconds()
            gaps[str(underlying)] = int((delta > expected_interval_seconds * 1.5).sum())
    return {
        "rows": int(len(data)),
        "underlyings": int(data["underlying"].nunique()),
        "contracts": int(data["contract_id"].nunique()),
        "timestamps": int(data["timestamp"].nunique()),
        "duplicate_contract_timestamps": int(data.duplicated(["timestamp", "contract_id"]).sum()),
        "invalid_quotes": int((~valid_quotes).sum()),
        "zero_volume_rows": int(data["volume"].fillna(0).le(0).sum()),
        "zero_oi_rows": int(data["oi"].fillna(0).le(0).sum()),
        "spread_pct_median": None if spread.notna().sum() == 0 else float(spread.median()),
        "spread_pct_p95": None if spread.notna().sum() == 0 else float(spread.quantile(0.95)),
        "missing_intervals_by_underlying": gaps,
        "no_forward_filling_applied": True,
    }
