"""Pure payoff/leg templates for common multi-leg option structures."""
from __future__ import annotations


def iron_condor(short_put: float, long_put: float, short_call: float, long_call: float,
                put_credit: float, call_credit: float, lots: int = 1) -> dict:
    if not (long_put < short_put < short_call < long_call):
        raise ValueError("iron condor strikes must be ordered long put < short put < short call < long call")
    if min(put_credit, call_credit) < 0 or lots <= 0:
        raise ValueError("credits must be non-negative and lots positive")
    credit = put_credit + call_credit
    put_width, call_width = short_put - long_put, long_call - short_call
    return {"strategy": "IRON_CONDOR", "lots": lots, "net_credit_per_unit": credit,
            "max_profit_per_unit": credit,
            "max_loss_per_unit": max(0.0, put_width - credit, call_width - credit),
            "legs": [{"option_type": "PE", "strike": long_put, "side": 1},
                     {"option_type": "PE", "strike": short_put, "side": -1},
                     {"option_type": "CE", "strike": short_call, "side": -1},
                     {"option_type": "CE", "strike": long_call, "side": 1}]}


def call_butterfly(lower: float, middle: float, upper: float, debit: float, lots: int = 1) -> dict:
    if not lower < middle < upper or debit < 0 or lots <= 0:
        raise ValueError("ordered strikes, non-negative debit and positive lots required")
    peak_intrinsic = min(middle - lower, upper - middle)
    return {"strategy": "CALL_BUTTERFLY", "lots": lots, "net_debit_per_unit": debit,
            "max_loss_per_unit": debit, "max_profit_per_unit": max(0.0, peak_intrinsic - debit),
            "legs": [{"option_type": "CE", "strike": lower, "side": 1},
                     {"option_type": "CE", "strike": middle, "side": -2},
                     {"option_type": "CE", "strike": upper, "side": 1}]}


def calendar_spread(strike: float, near_expiry: str, far_expiry: str, net_debit: float,
                    lots: int = 1, option_type: str = "CE") -> dict:
    if near_expiry >= far_expiry or strike <= 0 or net_debit < 0 or lots <= 0:
        raise ValueError("calendar requires positive strike/debit/lots and near expiry before far expiry")
    kind = option_type.upper()
    if kind not in {"CE", "PE"}:
        raise ValueError("option_type must be CE or PE")
    return {"strategy": "CALENDAR_SPREAD", "lots": lots, "net_debit_per_unit": net_debit,
            "max_loss_per_unit": net_debit, "max_profit_per_unit": None,
            "legs": [{"option_type": kind, "strike": strike, "expiry": near_expiry, "side": -1},
                     {"option_type": kind, "strike": strike, "expiry": far_expiry, "side": 1}],
            "note": "Calendar maximum profit is path/volatility dependent; no single-expiry payoff bound is asserted."}
