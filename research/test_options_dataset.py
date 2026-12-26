import unittest

import pandas as pd

from options_dataset import validate_snapshots


class OptionDatasetValidationTests(unittest.TestCase):
    def rows(self):
        return pd.DataFrame([{
            "timestamp": "2026-12-01T10:00:00Z",
            "source_timestamp": "2026-12-01T09:59:55Z",
            "source": "licensed-test-feed",
            "exchange": "NSE",
            "underlying": "NIFTY",
            "contract_id": "NIFTY-2026-12-31-25000-CE",
            "expiry": "2026-12-31T00:00:00Z",
            "strike": 25000,
            "option_type": "CE",
            "lot_size": 65,
            "underlying_close": 25010,
            "bid": 100,
            "ask": 101,
            "volume": 1000,
            "oi": 50000,
            "iv": 0.18,
            "delta": 0.52,
            "gamma": 0.001,
            "theta": -2.1,
            "vega": 8.4,
        }])

    def test_valid_snapshot_is_preserved(self):
        valid, report = validate_snapshots(self.rows())
        self.assertEqual(len(valid), 1)
        self.assertEqual(report["accepted_rows"], 1)
        self.assertEqual(valid.iloc[0]["contract_id"], "NIFTY-2026-12-31-25000-CE")

    def test_crossed_market_is_rejected_without_repair(self):
        frame = self.rows()
        frame.loc[0, "ask"] = 99
        valid, report = validate_snapshots(frame)
        self.assertTrue(valid.empty)
        self.assertEqual(report["rejection_counts_non_exclusive"]["invalid_bid_ask"], 1)

    def test_stale_source_timestamp_is_rejected(self):
        frame = self.rows()
        frame.loc[0, "source_timestamp"] = "2026-12-01T09:58:00Z"
        valid, report = validate_snapshots(frame, max_source_lag_seconds=30)
        self.assertTrue(valid.empty)
        self.assertEqual(report["rejection_counts_non_exclusive"]["stale_or_future_source_timestamp"], 1)

    def test_duplicate_contract_timestamp_keeps_last_only(self):
        frame = pd.concat([self.rows(), self.rows()], ignore_index=True)
        valid, report = validate_snapshots(frame)
        self.assertEqual(len(valid), 1)
        self.assertEqual(report["rejection_counts_non_exclusive"]["duplicate_snapshot_key"], 1)

    def test_missing_contract_master_fields_fail_closed(self):
        frame = self.rows().drop(columns=["lot_size"])
        with self.assertRaisesRegex(ValueError, "lot_size"):
            validate_snapshots(frame)


if __name__ == "__main__":
    unittest.main()
