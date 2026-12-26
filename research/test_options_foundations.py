import tempfile
import unittest
from pathlib import Path

import pandas as pd

from options_backtester import run_backtest
from options_data import data_quality_report, load_option_chain, load_point_in_time_lot_sizes
from options_portfolio_risk import portfolio_risk
from options_pricing import black_scholes, implied_volatility
from options_strategy_templates import call_butterfly, calendar_spread, iron_condor


class PricingTests(unittest.TestCase):
    def test_black_scholes_reference_and_iv_round_trip(self):
        result = black_scholes(100, 100, 1, 0.05, 0.2, "CE")
        self.assertAlmostEqual(result["price"], 10.4506, places=3)
        iv = implied_volatility(result["price"], 100, 100, 1, 0.05, "CE")
        self.assertAlmostEqual(iv, 0.2, places=4)
        self.assertGreater(result["gamma"], 0)
        self.assertGreater(result["vega"], 0)

    def test_rejects_arbitrage_violating_option_price(self):
        with self.assertRaises(ValueError):
            implied_volatility(150, 100, 100, 1, 0.05, "CE")

    def test_zero_volatility_uses_discounted_forward_intrinsic(self):
        result = black_scholes(100, 100, 1, 0.10, 0.0, "CE")
        self.assertAlmostEqual(result["price"], 100 - 100 * 2.718281828459045 ** -0.10, places=5)

    def test_iv_solver_rejects_invalid_bounds(self):
        with self.assertRaises(ValueError):
            implied_volatility(10, 100, 100, 1, 0.05, "CE", lower=0.0)


class DataTests(unittest.TestCase):
    def test_point_in_time_lot_sizes_do_not_use_future_master_rows(self):
        chain = pd.DataFrame([
            {"timestamp": "2026-01-10T09:15:00Z", "underlying": "NIFTY"},
            {"timestamp": "2026-02-10T09:15:00Z", "underlying": "NIFTY"},
        ])
        master = pd.DataFrame([
            {"underlying": "NIFTY", "effective_from": "2026-01-01T00:00:00Z",
             "effective_to": "2026-01-31T23:59:59Z", "lot_size": 50},
            {"underlying": "NIFTY", "effective_from": "2026-02-01T00:00:00Z",
             "effective_to": "", "lot_size": 25},
        ])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "master.csv"
            master.to_csv(path, index=False)
            result = load_point_in_time_lot_sizes(chain, str(path))
        self.assertEqual(result["lot_size"].tolist(), [50, 25])

    def test_data_quality_report_flags_duplicates_and_bad_quotes(self):
        frame = pd.DataFrame([
            {"timestamp": "2026-01-01T09:15:00Z", "underlying": "NIFTY",
             "contract_id": "C1", "bid": 10, "ask": 11, "volume": 100, "oi": 1000},
            {"timestamp": "2026-01-01T09:15:00Z", "underlying": "NIFTY",
             "contract_id": "C1", "bid": 12, "ask": 11, "volume": 0, "oi": 0},
        ])
        report = data_quality_report(frame, expected_interval_seconds=300)
        self.assertEqual(report["duplicate_contract_timestamps"], 1)
        self.assertEqual(report["invalid_quotes"], 1)
        self.assertTrue(report["no_forward_filling_applied"])

    def test_canonical_contract_id_and_validation(self):
        row = {
            "timestamp": "2026-01-01T09:15:00+05:30", "underlying": " nifty ",
            "expiry": "2026-01-29T15:30:00+05:30", "strike": 26000, "option_type": "CALL",
            "bid": 100, "ask": 102, "volume": 100, "oi": 1000, "underlying_close": 26010,
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "chain.csv"
            pd.DataFrame([row]).to_csv(path, index=False)
            frame = load_option_chain(str(path))
        self.assertEqual(frame.iloc[0]["contract_id"], "NIFTY|2026-01-29T10:00:00Z|26000|CE")
        self.assertAlmostEqual(frame.iloc[0]["spread_pct"], 2 / 101)


class PortfolioRiskTests(unittest.TestCase):
    def test_returns_greeks_and_spot_vol_scenarios(self):
        position = {
            "underlying": "NIFTY", "option_type": "CE", "spot": 100,
            "strike": 100, "expiry_years": 0.25, "iv": 0.2,
            "quantity": 1, "lot_size": 50, "market_price": 5,
        }
        report = portfolio_risk([position])
        self.assertTrue(report["research_only"])
        self.assertGreater(report["greeks"]["delta"], 0)
        self.assertEqual(report["scenario_count"], 35)
        self.assertIn("cvar", report)


class BacktesterTests(unittest.TestCase):
    def test_bid_ask_lot_size_and_fees(self):
        t0 = pd.Timestamp("2026-01-01T09:15:00Z")
        t1 = pd.Timestamp("2026-01-01T09:20:00Z")
        rows = []
        for ts, bid, ask in [(t0, 9, 10), (t1, 12, 13)]:
            rows.append({
                "timestamp": ts, "contract_id": "NIFTY|2026-01-29|26000|CE",
                "underlying": "NIFTY", "expiry": pd.Timestamp("2026-01-29T10:00:00Z"),
                "strike": 26000, "option_type": "CE", "bid": bid, "ask": ask,
                "underlying_close": 26000,
            })
        result = run_backtest(pd.DataFrame(rows), [{
            "trade_id": "T1", "entry_time": t0, "exit_time": t1,
            "legs": [{"contract_id": "NIFTY|2026-01-29|26000|CE", "side": 1, "lots": 1}],
        }], {"NIFTY": 50}, fee_per_lot_per_side=5)
        trade = result["trades"][0]
        self.assertEqual(trade["gross_pnl"], 100)
        self.assertEqual(trade["costs"], 10)
        self.assertEqual(trade["net_pnl"], 90)

    def test_expired_contract_settles_to_intrinsic(self):
        t0 = pd.Timestamp("2026-01-01T09:15:00Z")
        t1 = pd.Timestamp("2026-01-02T09:15:00Z")
        rows = [{
            "timestamp": t0, "contract_id": "NIFTY|2026-01-02|100|CE",
            "underlying": "NIFTY", "expiry": t1, "strike": 100, "option_type": "CE",
            "bid": 2, "ask": 3, "underlying_close": 100,
        }, {
            "timestamp": t1, "contract_id": "NIFTY|OTHER|100|PE",
            "underlying": "NIFTY", "expiry": pd.Timestamp("2026-02-01T09:15:00Z"),
            "strike": 100, "option_type": "PE", "bid": 1, "ask": 2,
            "underlying_close": 105,
        }]
        result = run_backtest(pd.DataFrame(rows), [{
            "entry_time": t0, "exit_time": t1,
            "legs": [{"contract_id": "NIFTY|2026-01-02|100|CE", "side": 1, "lots": 1}],
        }], {"NIFTY": 50})
        self.assertEqual(result["trades"][0]["legs"][0]["exit_method"], "expiry_intrinsic_at_expiry")
        self.assertEqual(result["trades"][0]["net_pnl"], 100)

    def test_expiry_settlement_rejects_later_spot_as_lookahead(self):
        t0 = pd.Timestamp("2026-01-01T09:15:00Z")
        expiry = pd.Timestamp("2026-01-02T09:15:00Z")
        later = pd.Timestamp("2026-01-02T09:20:00Z")
        rows = [{
            "timestamp": t0, "contract_id": "C1", "underlying": "NIFTY",
            "expiry": expiry, "strike": 100, "option_type": "CE",
            "bid": 2, "ask": 3, "underlying_close": 100,
        }, {
            "timestamp": later, "contract_id": "OTHER", "underlying": "NIFTY",
            "expiry": pd.Timestamp("2026-02-01T09:15:00Z"), "strike": 100,
            "option_type": "CE", "bid": 4, "ask": 5, "underlying_close": 120,
        }]
        result = run_backtest(pd.DataFrame(rows), [{
            "entry_time": t0, "exit_time": later,
            "legs": [{"contract_id": "C1", "side": 1, "lots": 1}],
        }], {"NIFTY": 50})
        self.assertEqual(result["summary"]["rejected"], 1)
        self.assertEqual(result["rejected"][0]["reason"], "missing_exact_expiry_settlement_spot")

    def test_missing_exit_is_rejected_not_forward_filled(self):
        t0 = pd.Timestamp("2026-01-01T09:15:00Z")
        t1 = pd.Timestamp("2026-01-01T09:20:00Z")
        row = {
            "timestamp": t0, "contract_id": "C1", "underlying": "NIFTY",
            "expiry": pd.Timestamp("2026-02-01T09:15:00Z"), "strike": 100,
            "option_type": "CE", "bid": 2, "ask": 3, "underlying_close": 100,
        }
        result = run_backtest(pd.DataFrame([row]), [{
            "entry_time": t0, "exit_time": t1,
            "legs": [{"contract_id": "C1", "side": 1, "lots": 1}],
        }], {"NIFTY": 50})
        self.assertEqual(result["summary"]["rejected"], 1)
        self.assertEqual(result["rejected"][0]["reason"], "missing_exit_snapshot")


class StrategyTemplateTests(unittest.TestCase):
    def test_iron_condor_risk_bounds(self):
        condor = iron_condor(95, 90, 105, 110, 1, 2)
        self.assertEqual(condor["max_profit_per_unit"], 3)
        self.assertEqual(condor["max_loss_per_unit"], 2)

    def test_butterfly_and_calendar_templates(self):
        butterfly = call_butterfly(90, 100, 115, 4)
        self.assertEqual(butterfly["max_loss_per_unit"], 4)
        self.assertEqual(butterfly["max_profit_per_unit"], 6)
        calendar = calendar_spread(100, "2026-01-15", "2026-02-15", 5)
        self.assertIsNone(calendar["max_profit_per_unit"])


if __name__ == "__main__":
    unittest.main()
