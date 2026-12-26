"""Expanding-window walk-forward evaluation; never imports the production trading app."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss, precision_score

from features import FEATURE_COLUMNS, build_features, load_candles


def candidate_models():
    models = {}
    try:
        from catboost import CatBoostClassifier
        models["catboost"] = lambda: CatBoostClassifier(
            iterations=350, depth=6, learning_rate=0.035, loss_function="Logloss",
            verbose=False, random_seed=42, allow_writing_files=False,
        )
    except ImportError:
        pass
    try:
        from lightgbm import LGBMClassifier
        models["lightgbm"] = lambda: LGBMClassifier(
            n_estimators=350, num_leaves=15, learning_rate=0.025,
            max_depth=-1, subsample=0.85, colsample_bytree=0.85,
            reg_lambda=2.0, verbosity=-1, random_state=42,
        )
    except ImportError:
        pass
    return models


def evaluate_predictions(y_true, probability, forward_return, cost_bps_per_side):
    probability = np.clip(np.asarray(probability, dtype=float), 1e-6, 1 - 1e-6)
    y_true = np.asarray(y_true, dtype=int)
    forward_return = np.asarray(forward_return, dtype=float)
    predicted = (probability >= 0.5).astype(int)
    # Only take directional paper-research signals outside a neutral probability band.
    side = np.where(probability >= 0.55, 1, np.where(probability <= 0.45, -1, 0))
    cost = 2 * cost_bps_per_side / 10_000
    net_returns = side * forward_return - np.where(side != 0, cost, 0)
    active = side != 0
    return {
        "observations": int(len(y_true)),
        "accuracy": float(accuracy_score(y_true, predicted)),
        "precision_up": float(precision_score(y_true, predicted, zero_division=0)),
        "brier_score": float(brier_score_loss(y_true, probability)),
        "log_loss": float(log_loss(y_true, probability, labels=[0, 1])),
        "signal_coverage": float(active.mean()),
        "signals": int(active.sum()),
        "net_return_bps": float(net_returns.sum() * 10_000),
        "average_signal_return_bps": float(net_returns[active].mean() * 10_000) if active.any() else None,
        "positive_net_signal_rate": float((net_returns[active] > 0).mean()) if active.any() else None,
    }


def walk_forward_instrument(frame, model_factory, train_size, test_size, horizon, cost_bps):
    frame = frame.sort_values("timestamp").reset_index(drop=True)
    folds = []
    start = train_size + horizon
    while start < len(frame):
        test_end = min(start + test_size, len(frame))
        train_end = start - horizon  # purge labels that would overlap the test period
        train = frame.iloc[:train_end]
        test = frame.iloc[start:test_end]
        if len(train) < train_size or test.empty or train["label"].nunique() < 2:
            start += test_size
            continue
        model = model_factory()
        model.fit(train[FEATURE_COLUMNS], train["label"].astype(int))
        probability = model.predict_proba(test[FEATURE_COLUMNS])[:, 1]
        y_test = test["label"].astype(int).to_numpy()
        forward = test["forward_return"].to_numpy()
        metrics = evaluate_predictions(y_test, probability, forward, cost_bps)
        baseline_probability = np.full(len(test), float(train["label"].mean()))
        baseline = evaluate_predictions(y_test, baseline_probability, forward, cost_bps)
        folds.append({
            "test_start": test["timestamp"].iloc[0].isoformat(),
            "test_end": test["timestamp"].iloc[-1].isoformat(),
            **metrics,
            "majority_baseline": baseline,
        })
        start += test_size
    return folds


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", required=True, help="Completed OHLCV candle CSV")
    parser.add_argument("--horizon", type=int, default=3, help="Forward label horizon in bars")
    parser.add_argument("--train-size", type=int, default=500, help="Minimum initial training rows per instrument")
    parser.add_argument("--test-size", type=int, default=100, help="Rows per out-of-sample fold")
    parser.add_argument("--cost-bps-per-side", type=float, default=8.0)
    parser.add_argument("--output", default="research/results.json")
    args = parser.parse_args()
    if args.train_size < 100 or args.test_size < 20 or args.horizon < 1:
        parser.error("Use train-size >= 100, test-size >= 20, and horizon >= 1")
    if not math.isfinite(args.cost_bps_per_side) or not 0 <= args.cost_bps_per_side <= 500:
        parser.error("cost-bps-per-side must be between 0 and 500")

    candles = load_candles(args.csv)
    data = build_features(candles, args.horizon)
    models = candidate_models()
    if not models:
        raise SystemExit("Install research/requirements.txt to enable CatBoost and LightGBM.")
    report = {
        "research_only": True,
        "horizon_bars": args.horizon,
        "cost_bps_per_side": args.cost_bps_per_side,
        "feature_columns": FEATURE_COLUMNS,
        "instruments": {},
        "warnings": [
            "Underlying-price direction is not an option-premium return model.",
            "Costs are a user-supplied estimate, not a complete Indian brokerage/tax/slippage simulator.",
            "Do not promote a model without multiple market periods, calibration review, and baseline comparison.",
        ],
    }
    for instrument, group in data.groupby("instrument", sort=True):
        report["instruments"][str(instrument)] = {}
        for name, factory in models.items():
            folds = walk_forward_instrument(
                group, factory, args.train_size, args.test_size, args.horizon, args.cost_bps_per_side
            )
            if not folds:
                report["instruments"][str(instrument)][name] = {"status": "INSUFFICIENT_HISTORY", "folds": []}
                continue
            report["instruments"][str(instrument)][name] = {"status": "RESEARCH_ONLY", "folds": folds}
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"output": str(output), "instruments": len(report["instruments"]), "models": list(models)}, indent=2))


if __name__ == "__main__":
    main()
