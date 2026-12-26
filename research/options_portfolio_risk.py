"""Offline options portfolio Greeks and scenario risk; no broker margin estimates."""
from __future__ import annotations

import math
import numpy as np

from options_pricing import black_scholes


def portfolio_risk(positions: list[dict], spot_shocks=(-0.05, -0.03, -0.01, 0.0, 0.01, 0.03, 0.05),
                   vol_shocks=(-0.10, -0.05, 0.0, 0.05, 0.10), rate: float = 0.06,
                   dividend_yield: float = 0.0, confidence: float = 0.95) -> dict:
    """Positions use signed quantity in lots and explicit lot_size; IV is decimal annualised."""
    if not 0.5 < confidence < 1.0:
        raise ValueError("confidence must be between 0.5 and 1")
    if not positions:
        raise ValueError("at least one position is required")
    total = {k: 0.0 for k in ("market_value", "delta", "gamma", "theta_per_day", "vega", "rho")}
    normalized = []
    for p in positions:
        required = {"underlying", "option_type", "spot", "strike", "expiry_years", "iv", "quantity", "lot_size", "market_price"}
        missing = required.difference(p)
        if missing:
            raise ValueError(f"Position missing fields: {', '.join(sorted(missing))}")
        qty = float(p["quantity"]) * float(p["lot_size"])
        if qty == 0 or p["lot_size"] <= 0 or p["market_price"] < 0:
            raise ValueError("quantity/lot_size/market_price invalid")
        greeks = black_scholes(float(p["spot"]), float(p["strike"]), float(p["expiry_years"]),
                               rate, float(p["iv"]), p["option_type"], dividend_yield)
        total["market_value"] += qty * float(p["market_price"])
        for key in ("delta", "gamma", "theta_per_day", "vega", "rho"):
            total[key] += qty * greeks[key]
        normalized.append((p, qty))
    scenarios = []
    for ds in spot_shocks:
        for dv in vol_shocks:
            pnl = 0.0
            for p, qty in normalized:
                shocked_spot = max(0.01, float(p["spot"]) * (1 + ds))
                shocked_iv = max(0.001, float(p["iv"]) + dv)
                price = black_scholes(shocked_spot, float(p["strike"]), float(p["expiry_years"]),
                                       rate, shocked_iv, p["option_type"], dividend_yield)["price"]
                pnl += qty * (price - float(p["market_price"]))
            scenarios.append({"spot_shock_pct": float(ds), "iv_shock": float(dv), "pnl": float(pnl)})
    losses = np.sort(np.array([-s["pnl"] for s in scenarios], dtype=float))
    var = float(np.quantile(losses, confidence, method="higher"))
    tail = losses[losses >= var]
    cvar = float(tail.mean()) if len(tail) else var
    return {"research_only": True, "greeks": total, "scenario_count": len(scenarios),
            "var": var, "cvar": cvar, "confidence": confidence, "scenarios": scenarios,
            "warnings": ["Scenario grid is a deterministic shock analysis, not calibrated VaR.",
                         "No broker/SPAN margin, liquidity, gap, volatility-surface or correlation model."]}
