# Offline market-model research

This package is deliberately separate from the Node.js/Cloud Run trading runtime. It evaluates candidate models on historical candle data; it does not connect to a broker, place orders, write model artifacts into production, or alter paper/live trading permissions.

## Candidate models

- CatBoost: nonlinear tabular classifier.
- LightGBM: gradient-boosted tree classifier.

The runner uses a causal feature set and expanding walk-forward folds. Each test fold is evaluated only after the training labels have matured: the final `horizon` training rows before a test fold are purged. Features at timestamp *t* use only candle data at or before *t*. The target is the direction of the close-to-close return over the next `horizon` bars.

## Input CSV

One row per completed candle, sorted automatically:

```csv
timestamp,instrument,open,high,low,close,volume,oi
2026-01-01T09:15:00+05:30,NIFTY,26000,26020,25990,26010,12000,0
```

Required columns: `timestamp,instrument,open,high,low,close,volume`. `oi` is optional. Use one consistent candle interval per file and avoid mixing spot, futures, and option contracts. For options research, the rows must be actual option-contract candles with contract identity, expiry, and (ideally) IV/Greeks/spread fields; underlying candles alone do not validate option-premium strategies.

## Run

Install the research-only dependencies from the repository root:

```bash
python -m pip install -r research/requirements.txt
python research/walk_forward.py --csv path/to/completed-candles.csv --horizon 3 --train-size 500 --test-size 100 --cost-bps-per-side 8 --output research/results.json
```

The script reports fold-level and aggregate metrics by instrument and model: accuracy, precision, Brier score, log loss, directional coverage, net points/bps after the configured round-trip cost estimate, and a majority-class baseline. It exits with an error if there are not enough observations to form a valid train/test fold. CatBoost and LightGBM are optional at import time; a missing package is reported as a skipped candidate, not silently replaced by another model.

## Promotion policy

No candidate is automatically promoted. Compare it with the existing Quantum Core baseline on identical timestamps and instruments, then require multiple distinct market periods, adequate trade counts, calibration checks, regime-specific results, and realistic instrument-specific brokerage/taxes/slippage/spread/expiry modelling. A model should influence strategy selection or paper-entry qualification only after it demonstrates repeatable out-of-sample improvement. A directional underlying model is not evidence that buying options is profitable.

All outputs are research diagnostics, not trading advice or a profitability claim.


## Contract-level options strategy research

Use `options_strategies.py` separately from the underlying-price CatBoost/LightGBM runner. It requires synchronized historical option-chain snapshots with one row per contract and timestamp:

```csv
timestamp,underlying,underlying_close,option_type,strike,expiry,bid,ask,volume,oi,iv,delta
2026-01-01T09:15:00+05:30,NIFTY,26010,CE,26000,2026-01-29T15:30:00+05:30,120,122,10000,50000,0.18,0.52
```

Run:

```bash
python research/options_strategies.py --csv path/to/option-chain-snapshots.csv --hold-bars 5 --min-dte 3 --max-dte 30 --iv-discount 0.80 --cost-per-leg 20 --output research/options-results.json
```

Strategies evaluated:
- **IV-discount long straddle:** buy ATM call and put only when implied volatility is sufficiently below trailing realised volatility.
- **Trend option buying:** buy a moderate-delta call/put aligned with the underlying EMA trend.
- **Range defined-risk call/put credit spreads:** paired short call + farther OTM long call; maximum loss is bounded by spread width less entry credit.
- **Expiry-aware trend buying:** uses a stricter minimum days-to-expiry window when configured with `--min-dte 5` or higher.
- **Volatility breakout:** buys trend-aligned premium after a 20-bar breakout with realised-volatility expansion.

Entries use ask for buys and bid for sells; exits use bid for longs and ask to cover shorts. Per-leg round-trip costs are deducted. Missing exit snapshots invalidate a trade. This is a research prototype, not a production strategy selector: validate on multiple walk-forward periods, contract expiry/settlement, lot sizes, Indian brokerage/taxes, realistic slippage, and option-specific liquidity before any paper-trading integration. It does not model full Greeks evolution, exercise/assignment, or terminal payoff. No broker integration or paper/live trading logic is changed.


## Options infrastructure foundations

The additional modules provide reusable offline foundations:

- `options_data.py`: canonical UTC timestamps, stable contract identity, duplicate detection, basic quote/liquidity validation and spread filtering. It validates supplied files; it does not scrape NSE or manufacture history.
- `options_pricing.py`: European Black-Scholes-Merton pricing, delta/gamma/theta/vega/rho and bisection IV. IV is annualised decimal volatility (18% = `0.18`); time is ACT/365. Greeks are model estimates, not exchange-settled values.
- `options_portfolio_risk.py`: signed lot-aware portfolio Greeks and spot/IV shock grid with scenario VaR/CVaR. This is not SPAN margin, calibrated statistical VaR or a liquidity/gap-risk model.
- `options_backtester.py`: event-driven multi-leg ledger. Long entries cross ask and exit bid; short entries cross bid and exit ask. It uses only exact timestamp marks, rejects missing marks rather than forward-filling, applies explicit lot sizes and caller-supplied fees/slippage, and supports intrinsic settlement only when an exact underlying settlement-price snapshot exists at the contract expiry timestamp (it rejects later spot marks to avoid look-ahead).
- `options_strategy_templates.py`: bounded payoff templates for iron condors and call butterflies, plus a calendar-spread leg template. Calendar spread maximum profit is intentionally not asserted because it depends on the path and volatility surface.

Example imports:

```python
from options_data import load_option_chain
from options_backtester import run_backtest
from options_portfolio_risk import portfolio_risk

chain = load_option_chain("historical-chain.csv", max_spread_pct=0.25)
# Build explicit, timestamped trade legs from a research signal file.
report = run_backtest(chain, trades, lot_sizes={"NIFTY": 25},
                      fee_per_lot_per_side=20, slippage_bps=5)
risk = portfolio_risk(open_positions, confidence=0.95)
```

The lot-size mapping must be sourced from a point-in-time contract master for each historical date; the example value is illustrative only. Fee parameters must include broker/exchange/tax treatment appropriate to the period. The current research package intentionally does not download data, infer lot sizes, connect to Upstox, submit orders, or provide broker margin. No result is eligible for Quantum Core or paper strategy selection until independent walk-forward validation on real, point-in-time NSE/MCX contract data demonstrates improvement after full costs.


### Volatility surface and variance-risk-premium research

`volatility_surface.py` derives expiry-level ATM IV, 25-delta put/call skew, term structure, trailing annualised realised volatility and IV-minus-RV. It expects annualised decimal IV and delta in the conventional signed form (put negative, call positive). The annualisation factor must match the source bar interval; the default `252 * 75` is only an illustrative NSE 5-minute-session assumption. Realised volatility uses only returns known at or before each snapshot. Thin or stale chains can still distort the surface, so apply a minimum quote-count/liquidity policy and inspect the output before use.

Run its tests with:

```bash
python -m unittest discover -s research -p "test_*.py" -v
```

No live or paper strategy consumes this surface yet. A production-grade surface needs synchronized, point-in-time option quotes, reliable expiry calendars, forward/dividend assumptions, and robust interpolation/outlier handling.


### Historical contract master and dataset audit

`options_data.py` also exposes `load_point_in_time_lot_sizes(chain, contract_master_path)`. The contract-master CSV must contain `underlying,effective_from,effective_to,lot_size`; effective dates are UTC-normalized, `effective_to` is inclusive, and a future lot-size version is never applied to an earlier observation. Missing historical coverage raises an error rather than guessing the current lot size.

`data_quality_report(frame, expected_interval_seconds=300)` reports duplicate contract/timestamp rows, invalid quotes, zero-volume/open-interest rows, spread percentiles and missing timestamp intervals. It does not repair, interpolate or forward-fill the data. Run these checks before backtesting and retain the report with each research result.
