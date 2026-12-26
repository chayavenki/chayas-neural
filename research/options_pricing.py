"""European option pricing and Greeks for offline research (annualised decimal IV)."""
from __future__ import annotations

import math


def _inputs(spot, strike, years, rate, volatility, dividend_yield):
    values = (spot, strike, years, rate, volatility, dividend_yield)
    if not all(math.isfinite(float(x)) for x in values):
        raise ValueError("Pricing inputs must be finite")
    if spot <= 0 or strike <= 0 or years < 0 or volatility < 0:
        raise ValueError("spot/strike must be positive; time/volatility non-negative")


def _cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def black_scholes(spot: float, strike: float, years: float, rate: float,
                  volatility: float, option_type: str, dividend_yield: float = 0.0) -> dict:
    """Return European BSM price and Greeks; theta is per calendar day, vega per 1.00 IV."""
    _inputs(spot, strike, years, rate, volatility, dividend_yield)
    kind = option_type.upper()
    if kind not in {"CE", "PE", "C", "P", "CALL", "PUT"}:
        raise ValueError("option_type must be CE/PE or CALL/PUT")
    call = kind in {"CE", "C", "CALL"}
    discounted_spot = spot * math.exp(-dividend_yield * years)
    discounted_strike = strike * math.exp(-rate * years)
    if years == 0:
        intrinsic = max(0.0, spot - strike) if call else max(0.0, strike - spot)
        delta = (1.0 if spot > strike else 0.0) if call else (-1.0 if spot < strike else 0.0)
        return {"price": intrinsic, "delta": delta, "gamma": 0.0, "theta_per_day": 0.0,
                "vega": 0.0, "rho": 0.0}
    if volatility == 0:
        intrinsic = max(0.0, discounted_spot - discounted_strike) if call else max(0.0, discounted_strike - discounted_spot)
        delta = (math.exp(-dividend_yield * years) if discounted_spot > discounted_strike else 0.0) if call else (
            -math.exp(-dividend_yield * years) if discounted_spot < discounted_strike else 0.0)
        return {"price": intrinsic, "delta": delta, "gamma": 0.0, "theta_per_day": 0.0,
                "vega": 0.0, "rho": 0.0}
    root_t = math.sqrt(years)
    d1 = (math.log(spot / strike) + (rate - dividend_yield + 0.5 * volatility**2) * years) / (volatility * root_t)
    d2 = d1 - volatility * root_t
    pdf = _pdf(d1)
    if call:
        price = discounted_spot * _cdf(d1) - discounted_strike * _cdf(d2)
        delta = math.exp(-dividend_yield * years) * _cdf(d1)
        theta = (-discounted_spot * pdf * volatility / (2 * root_t)
                 - rate * discounted_strike * _cdf(d2)
                 + dividend_yield * discounted_spot * _cdf(d1)) / 365.0
        rho = strike * years * math.exp(-rate * years) * _cdf(d2) / 100.0
    else:
        price = discounted_strike * _cdf(-d2) - discounted_spot * _cdf(-d1)
        delta = math.exp(-dividend_yield * years) * (_cdf(d1) - 1.0)
        theta = (-discounted_spot * pdf * volatility / (2 * root_t)
                 + rate * discounted_strike * _cdf(-d2)
                 - dividend_yield * discounted_spot * _cdf(-d1)) / 365.0
        rho = -strike * years * math.exp(-rate * years) * _cdf(-d2) / 100.0
    gamma = math.exp(-dividend_yield * years) * pdf / (spot * volatility * root_t)
    vega = discounted_spot * pdf * root_t
    return {"price": max(0.0, price), "delta": delta, "gamma": gamma,
            "theta_per_day": theta, "vega": vega, "rho": rho}


def implied_volatility(market_price: float, spot: float, strike: float, years: float,
                       rate: float, option_type: str, dividend_yield: float = 0.0,
                       lower: float = 1e-4, upper: float = 5.0,
                       tolerance: float = 1e-7, max_iterations: int = 200) -> float:
    """Solve annualised decimal IV by bisection; rejects prices outside European bounds."""
    if market_price < 0 or not math.isfinite(market_price):
        raise ValueError("market_price must be finite and non-negative")
    if lower <= 0 or upper <= lower or tolerance <= 0 or max_iterations < 1:
        raise ValueError("invalid IV solver bounds or convergence settings")
    _inputs(spot, strike, years, rate, lower, dividend_yield)
    kind = option_type.upper()
    if kind not in {"CE", "PE", "C", "P", "CALL", "PUT"}:
        raise ValueError("invalid option_type")
    call = kind in {"CE", "C", "CALL"}
    ds, dk = spot * math.exp(-dividend_yield * years), strike * math.exp(-rate * years)
    intrinsic = max(0.0, ds - dk) if call else max(0.0, dk - ds)
    upper_bound = ds if call else dk
    if market_price < intrinsic - tolerance or market_price > upper_bound + tolerance:
        raise ValueError("market price violates European no-arbitrage bounds")
    if years == 0:
        raise ValueError("IV is undefined at expiry")
    lo, hi = lower, upper
    for _ in range(max_iterations):
        mid = (lo + hi) / 2
        price = black_scholes(spot, strike, years, rate, mid, kind, dividend_yield)["price"]
        if abs(price - market_price) <= tolerance:
            return mid
        if price < market_price:
            lo = mid
        else:
            hi = mid
    if hi - lo > 1e-4:
        raise ValueError("IV solver did not converge within tolerance")
    return (lo + hi) / 2


def year_fraction(timestamp, expiry) -> float:
    """ACT/365 year fraction from timezone-aware timestamps; negative values clamp to zero."""
    import pandas as pd
    start, end = pd.Timestamp(timestamp), pd.Timestamp(expiry)
    if start.tzinfo is None or end.tzinfo is None:
        raise ValueError("timestamps must be timezone-aware")
    return max(0.0, (end - start).total_seconds() / (365.0 * 86400.0))
