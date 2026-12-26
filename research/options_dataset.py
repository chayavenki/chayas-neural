"""Point-in-time validation and archival manifest for historical option-chain snapshots.

This module is deliberately offline: it does not call a broker or invent missing
quotes/Greeks. Feed it licensed, timestamped snapshots from an approved collector.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import pandas as pd

REQUIRED = {
    "timestamp", "source_timestamp", "source", "exchange", "underlying",
    "contract_id", "expiry", "strike", "option_type", "lot_size",
    "underlying_close", "bid", "ask", "volume", "oi", "iv", "delta",
}
NUMERIC = [
    "strike", "lot_size", "underlying_close", "bid", "ask",
    "volume", "oi", "iv", "delta",
]
OPTIONAL_NUMERIC = ["gamma", "theta", "vega"]


def validate_snapshots(frame: pd.DataFrame, max_source_lag_seconds: int = 60) -> tuple[pd.DataFrame, dict]:
    """Return valid normalized rows and diagnostics; never forward-fill or synthesize."""
    if max_source_lag_seconds < 0:
        raise ValueError("max_source_lag_seconds must be non-negative")
    missing = REQUIRED.difference(frame.columns)
    if missing:
        raise ValueError(f"Missing required columns: {', '.join(sorted(missing))}")

    data = frame.copy()
    input_rows = len(data)
    for column in ("timestamp", "source_timestamp", "expiry"):
        data[column] = pd.to_datetime(data[column], utc=True, errors="coerce")
    for column in NUMERIC + [c for c in OPTIONAL_NUMERIC if c in data.columns]:
        data[column] = pd.to_numeric(data[column], errors="coerce")

    data["option_type"] = data["option_type"].astype(str).str.upper().str.strip()
    for column in ("source", "exchange", "underlying", "contract_id"):
        data[column] = data[column].astype("string").str.strip()

    invalid_time = data[["timestamp", "source_timestamp", "expiry"]].isna().any(axis=1)
    invalid_identity = data[["source", "exchange", "underlying", "contract_id"]].isna().any(axis=1)
    invalid_identity |= data[["source", "exchange", "underlying", "contract_id"]].eq("").any(axis=1)
    invalid_numbers = data[NUMERIC].isna().any(axis=1)
    invalid_contract = (
        ~data["option_type"].isin(["CE", "PE"])
        | (data["strike"] <= 0)
        | (data["lot_size"] <= 0)
        | (data["underlying_close"] <= 0)
        | (data["volume"] < 0)
        | (data["oi"] < 0)
        | (data["iv"] < 0)
        | (data["iv"] > 5)
        | (data["delta"].abs() > 1)
        | (data["expiry"] < data["timestamp"])
    )
    invalid_quote = (data["bid"] < 0) | (data["ask"] < data["bid"]) | ((data["bid"] == 0) & (data["ask"] == 0))
    source_lag = (data["timestamp"] - data["source_timestamp"]).dt.total_seconds()
    stale_source = source_lag.isna() | (source_lag < 0) | (source_lag > max_source_lag_seconds)

    duplicate = data.duplicated(["timestamp", "exchange", "contract_id"], keep="last")
    masks = {
        "invalid_timestamp_or_expiry": invalid_time,
        "invalid_identity": invalid_identity,
        "missing_numeric": invalid_numbers,
        "invalid_contract_fields": invalid_contract,
        "invalid_bid_ask": invalid_quote,
        "stale_or_future_source_timestamp": stale_source,
        "duplicate_snapshot_key": duplicate,
    }
    rejected = pd.Series(False, index=data.index)
    counts = {}
    for name, mask in masks.items():
        counts[name] = int(mask.sum())
        rejected |= mask.fillna(True)

    valid = data.loc[~rejected].copy()
    valid = valid.sort_values(["timestamp", "exchange", "underlying", "expiry", "option_type", "strike"])
    diagnostics = {
        "schema_version": 1,
        "input_rows": int(input_rows),
        "accepted_rows": int(len(valid)),
        "rejected_rows": int(rejected.sum()),
        "rejection_counts_non_exclusive": counts,
        "max_source_lag_seconds": int(max_source_lag_seconds),
        "coverage": {
            "underlyings": sorted(valid["underlying"].dropna().astype(str).unique().tolist()),
            "exchanges": sorted(valid["exchange"].dropna().astype(str).unique().tolist()),
            "sources": sorted(valid["source"].dropna().astype(str).unique().tolist()),
            "first_timestamp": valid["timestamp"].min().isoformat() if not valid.empty else None,
            "last_timestamp": valid["timestamp"].max().isoformat() if not valid.empty else None,
            "contracts": int(valid["contract_id"].nunique()),
        },
        "warnings": [
            "No missing quotes, Greeks, lot sizes, or settlement prices are imputed.",
            "A valid schema does not establish source licensing, exchange correctness, or completeness.",
            "Verify historical contract masters, lot-size effective dates, expiry/settlement rules, and exchange costs independently.",
            "This archive is research-only and is not connected to Quantum Core, paper execution, or broker orders.",
        ],
    }
    return valid.reset_index(drop=True), diagnostics


def archive_csv(input_path: str, output_path: str, max_source_lag_seconds: int = 60) -> dict:
    source = Path(input_path)
    raw = pd.read_csv(source)
    valid, diagnostics = validate_snapshots(raw, max_source_lag_seconds)
    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    valid.to_csv(output, index=False)
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    manifest = {
        **diagnostics,
        "archive_file": output.name,
        "archive_sha256": digest,
        "archive_bytes": output.stat().st_size,
        "input_file": source.name,
    }
    manifest_path = output.with_suffix(output.suffix + ".manifest.json")
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", required=True, help="Raw timestamped option-chain CSV")
    parser.add_argument("--output", required=True, help="Normalized archive CSV path")
    parser.add_argument("--max-source-lag-seconds", type=int, default=60)
    args = parser.parse_args()
    print(json.dumps(archive_csv(args.csv, args.output, args.max_source_lag_seconds), indent=2))


if __name__ == "__main__":
    main()
