import unittest
import tempfile
from pathlib import Path

import pandas as pd

from options_strategies import backtest_options, load_option_snapshots


class OptionsResearchTests(unittest.TestCase):
    def test_rejects_missing_contract_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing-fields.csv"
            path.write_text("timestamp,underlying\\n2026-01-01T09:15:00Z,TEST\\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                load_option_snapshots(str(path))

    def test_empty_history_returns_research_only_report(self):
        rows = []
        for i in range(25):
            ts = pd.Timestamp("2026-01-01", tz="UTC") + pd.Timedelta(minutes=5*i)
            for typ, strike in [("CE", 100), ("PE", 100), ("CE", 110), ("CE", 120)]:
                rows.append({
                    "timestamp": ts, "underlying": "TEST", "underlying_close": 100+i*0.01,
                    "option_type": typ, "strike": strike,
                    "expiry": pd.Timestamp("2026-02-01", tz="UTC"),
                    "bid": 4.0, "ask": 4.2, "volume": 1000, "oi": 5000,
                    "iv": 0.2, "delta": 0.5 if typ == "CE" else -0.5,
                })
        result = backtest_options(pd.DataFrame(rows), hold_bars=2)
        self.assertTrue(result["research_only"])
        self.assertIn(result["status"], ["EVALUATED", "NO_ELIGIBLE_TRADES"])
        if result["status"] == "EVALUATED":
            self.assertTrue(all(t["net_pnl"] <= t["gross_pnl"] for t in result["trades"]))


if __name__ == "__main__":
    unittest.main()
