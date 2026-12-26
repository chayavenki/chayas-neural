import test from "node:test";
import assert from "node:assert/strict";
import { buildNseOptionUniverse, validateOptionChainSubscription, MAX_OPTION_CHAIN_STREAM_KEYS } from "./optionChainUniverse.js";

const master = [
  { segment: "NSE_FO", instrument_type: "CE", instrument_key: "NSE_FO|1", underlying_key: "NSE_INDEX|Nifty 50", expiry: "2099-01-01", strike_price: 22000, lot_size: 25 },
  { segment: "NSE_FO", instrument_type: "PE", instrument_key: "NSE_FO|2", underlying_key: "NSE_INDEX|Nifty 50", expiry: "2099-01-01", strike_price: 22000, lot_size: 25 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|3", underlying_key: "NSE_INDEX|Nifty 50", expiry: "2099-01-01", strike_price: 22000 },
  { segment: "BSE_FO", instrument_type: "CE", instrument_key: "BSE_FO|4", underlying_key: "BSE_INDEX|SENSEX", expiry: "2099-01-01", strike_price: 80000 },
  { segment: "NSE_FO", instrument_type: "CE", instrument_key: "NSE_FO|5", underlying_key: "NSE_INDEX|Nifty 50", expiry: "2000-01-01", strike_price: 22000 },
];

test("builds active NSE call and put universe, excluding futures, BSE and expired contracts", () => {
  const rows = buildNseOptionUniverse(master, { now: Date.parse("2026-01-01T00:00:00Z") });
  assert.deepEqual(rows.map((row) => row.instrumentKey), ["NSE_FO|1", "NSE_FO|2"]);
  assert.equal(rows[0].optionType, "CE");
  assert.equal(rows[0].underlyingKey, "NSE_INDEX|Nifty 50");
});

test("validates unique NSE option subscriptions and enforces provider cap", () => {
  assert.deepEqual(validateOptionChainSubscription(["NSE_FO|1"]), ["NSE_FO|1"]);
  assert.throws(() => validateOptionChainSubscription(["NSE_FO|1", "NSE_FO|1"]), /Duplicate/);
  assert.throws(() => validateOptionChainSubscription(["BSE_FO|1"]), /Only NSE/);
  assert.throws(() => validateOptionChainSubscription(Array.from({ length: MAX_OPTION_CHAIN_STREAM_KEYS + 1 }, (_, i) => `NSE_FO|${i}`)), /combined limit/);
});
