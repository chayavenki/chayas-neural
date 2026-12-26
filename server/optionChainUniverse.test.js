import test from "node:test";
import assert from "node:assert/strict";
import { buildAtmOptionChainSubscriptions, MAX_FULL_FEED_KEYS } from "./optionChainUniverse.js";

function option(key, underlying, expiry, strike, type, segment = "NSE_FO") {
  return { instrument_key: key, underlying_key: underlying, segment, expiry, strike_price: strike, instrument_type: type };
}

const master = [
  option("NSE_FO|old-ce", "NSE_EQ|ABC", "2099-01-01", 90, "CE"),
  option("NSE_FO|old-pe", "NSE_EQ|ABC", "2099-01-01", 90, "PE"),
  option("NSE_FO|ce-100", "NSE_EQ|ABC", "2099-02-01", 100, "CE"),
  option("NSE_FO|pe-100", "NSE_EQ|ABC", "2099-02-01", 100, "PE"),
  option("NSE_FO|ce-110", "NSE_EQ|ABC", "2099-02-01", 110, "CE"),
  option("NSE_FO|pe-110", "NSE_EQ|ABC", "2099-02-01", 110, "PE"),
  option("NSE_FO|ce-120", "NSE_EQ|ABC", "2099-02-01", 120, "CE"),
  option("NSE_FO|pe-120", "NSE_EQ|ABC", "2099-02-01", 120, "PE"),
  option("NSE_FO|expired", "NSE_EQ|ABC", "2000-01-01", 100, "CE"),
  option("BSE_FO|bse", "BSE_EQ|XYZ", "2099-02-01", 100, "CE", "BSE_FO"),
  option("NSE_FO|future", "NSE_EQ|ABC", "2099-02-01", 100, "FUT"),
];

test("selects nearest-expiry ATM and adjacent CE/PE strikes across NSE F&O underlyings", () => {
  const result = buildAtmOptionChainSubscriptions(master, new Map([["NSE_EQ|ABC", 111]]), {
    now: Date.parse("2028-01-01T00:00:00Z"),
  });
  assert.equal(result.underlyingCount, 1);
  assert.deepEqual(result.instrumentKeys, [
    "NSE_FO|ce-100", "NSE_FO|pe-100",
    "NSE_FO|ce-110", "NSE_FO|pe-110",
    "NSE_FO|ce-120", "NSE_FO|pe-120",
  ]);
  assert.deepEqual(result.expiries, ["2099-02-01"]);
  assert.equal(result.mode, "full");
});

test("skips underlyings without a server-provided valid spot quote", () => {
  const result = buildAtmOptionChainSubscriptions(master, new Map(), { now: Date.parse("2028-01-01") });
  assert.equal(result.instrumentKeys.length, 0);
  assert.equal(result.skippedUnderlyingCount, 1);
});

test("rejects unsupported strike windows and caps rather than silently truncating", () => {
  assert.throws(() => buildAtmOptionChainSubscriptions(master, new Map([["NSE_EQ|ABC", 111]]), {
    now: Date.parse("2028-01-01"), strikesEachSide: 6,
  }), /strikesEachSide/);
  assert.throws(() => buildAtmOptionChainSubscriptions(master, new Map([["NSE_EQ|ABC", 111]]), {
    now: Date.parse("2028-01-01"), maxKeys: 5,
  }), /requires more than/);
  assert.equal(MAX_FULL_FEED_KEYS, 1500);
});
