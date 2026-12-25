import test from "node:test";
import assert from "node:assert/strict";
import { selectNearestExpiryIndexOption } from "./liveIndexOptionContracts.js";

const now = Date.parse("2026-12-26T10:00:00+05:30");
const underlyingKey = "NSE_INDEX|Nifty 50";
const row = (instrumentKey, expiry, strike, overrides = {}) => ({
  instrument_key: instrumentKey, underlying_key: underlyingKey,
  instrument_type: "CE", segment: "NSE_FO", exchange: "NSE",
  trading_symbol: instrumentKey, expiry, strike_price: strike, lot_size: 25,
  ...overrides,
});

test("resolver chooses the nearest active expiry before selecting nearest ATM strike", () => {
  const master = [
    row("far-atm", "2027-01-29", 25000),
    row("near-otm", "2027-01-05", 25100),
    row("near-atm", "2027-01-05", 25050),
    row("near-itm", "2027-01-05", 24950),
  ];
  const contract = selectNearestExpiryIndexOption(master, {
    underlyingKey, optionType: "CE", spot: 25040, now,
  });
  assert.equal(contract.instrumentKey, "near-atm");
  assert.equal(contract.expiry, "2027-01-05");
  assert.equal(contract.lotSize, 25);
});

test("resolver rejects wrong underlying, segment, option type, expired and malformed contracts", () => {
  const master = [
    row("wrong-underlying", "2027-01-05", 25000, { underlying_key: "NSE_INDEX|Nifty Bank" }),
    row("wrong-segment", "2027-01-05", 25000, { segment: "MCX_FO" }),
    row("wrong-type", "2027-01-05", 25000, { instrument_type: "PE" }),
    row("expired", "2026-12-25", 25000),
    row("bad-lot", "2027-01-05", 25000, { lot_size: 0 }),
  ];
  assert.equal(selectNearestExpiryIndexOption(master, {
    underlyingKey, optionType: "CE", spot: 25000, now,
  }), null);
});

test("resolver supports BSE SENSEX options and rejects invalid requests", () => {
  const contract = selectNearestExpiryIndexOption([
    row("bse-call", "2027-01-05", 80000, {
      underlying_key: "BSE_INDEX|SENSEX", segment: "BSE_FO", exchange: "BSE", lot_size: 20,
    }),
  ], { underlyingKey: "BSE_INDEX|SENSEX", optionType: "CE", spot: 80020, now });
  assert.equal(contract.segment, "BSE_FO");
  assert.equal(contract.lotSize, 20);
  assert.equal(selectNearestExpiryIndexOption([], {
    underlyingKey, optionType: "FUT", spot: 25000, now,
  }), null);
});
