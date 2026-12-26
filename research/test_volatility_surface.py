import unittest

import pandas as pd

from volatility_surface import build_volatility_surface


class VolatilitySurfaceTests(unittest.TestCase):
    def test_surface_skew_term_structure_and_causal_rv(self):
        rows = []
        times = pd.date_range("2026-01-01T09:15:00Z", periods=25, freq="5min")
        for i, timestamp in enumerate(times):
            spot = 100 + i * 0.2
            for expiry, dte in [("2026-02-01T10:00:00Z", 31), ("2026-03-01T10:00:00Z", 59)]:
                for option_type, strike, iv, delta in [
                    ("PE", spot * 0.95, 0.24, -0.25),
                    ("PE", spot, 0.20, -0.50),
                    ("CE", spot, 0.19, 0.50),
                    ("CE", spot * 1.05, 0.18, 0.25),
                ]:
                    rows.append({
                        "timestamp": timestamp, "underlying": "NIFTY",
                        "expiry": pd.Timestamp(expiry), "underlying_close": spot,
                        "option_type": option_type, "strike": strike,
                        "iv": iv + (0.01 if dte > 40 else 0), "delta": delta,
                    })
        frame = pd.DataFrame(rows)
        result = build_volatility_surface(frame, rv_lookback=20, bars_per_year=252 * 75)
        self.assertEqual(len(result), 10)
        last = result[result["timestamp"].eq(times[-1])].sort_values("dte")
        self.assertAlmostEqual(last.iloc[0]["put_call_25d_skew"], 0.06)
        self.assertGreater(last.iloc[1]["atm_iv"], last.iloc[0]["atm_iv"])
        self.assertTrue(last["rv_annualized"].notna().all())
        self.assertTrue(last["variance_risk_premium"].notna().all())

    def test_rejects_missing_iv_or_delta(self):
        with self.assertRaises(ValueError):
            build_volatility_surface(pd.DataFrame([{"timestamp": "2026-01-01"}]))


if __name__ == "__main__":
    unittest.main()
