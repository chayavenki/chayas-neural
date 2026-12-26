import unittest

import pandas as pd

from features import FEATURE_COLUMNS, build_features


class FeatureCausalityTests(unittest.TestCase):
    def candles(self):
        rows = []
        for i in range(80):
            close = 100 + i * 0.1 + (i % 4) * 0.03
            rows.append({
                "timestamp": pd.Timestamp("2026-01-01", tz="UTC") + pd.Timedelta(minutes=5 * i),
                "instrument": "TEST",
                "open": close - 0.02,
                "high": close + 0.05,
                "low": close - 0.05,
                "close": close,
                "volume": 1000 + i,
                "oi": 5000 + i * 2,
            })
        return pd.DataFrame(rows)

    def test_future_price_changes_do_not_change_prior_features(self):
        original = self.candles()
        altered = original.copy()
        altered.loc[altered.index >= 60, ["open", "high", "low", "close"]] *= 1.25
        a = build_features(original, horizon=3)
        b = build_features(altered, horizon=3)
        left = a[a["timestamp"] < original.loc[60, "timestamp"]].set_index("timestamp")
        right = b[b["timestamp"] < original.loc[60, "timestamp"]].set_index("timestamp")
        pd.testing.assert_frame_equal(
            left[["return_1", "return_3", "atr_pct_14", "ema_spread", "rsi_14"]],
            right[["return_1", "return_3", "atr_pct_14", "ema_spread", "rsi_14"]],
        )

    def test_forward_label_is_not_used_as_a_feature(self):
        result = build_features(self.candles(), horizon=3)
        self.assertNotIn("label", FEATURE_COLUMNS)
        self.assertNotIn("forward_return", FEATURE_COLUMNS)
        self.assertTrue(result["label"].isin([0.0, 1.0]).all())
        self.assertTrue(result["forward_return"].notna().all())


if __name__ == "__main__":
    unittest.main()
