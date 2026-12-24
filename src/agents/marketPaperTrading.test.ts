import assert from "node:assert/strict";
import testCase from "node:test";
import { isPaperContractExpired } from "./marketPaperTrading.ts";

testCase("MCX date-only expiry remains valid throughout the expiry day in IST", () => {
  const expiryDayMidday = Date.parse("2026-12-25T12:00:00+05:30");
  const nextDayStart = Date.parse("2026-12-26T00:00:00+05:30");
  assert.equal(isPaperContractExpired("2026-12-25", expiryDayMidday), false);
  assert.equal(isPaperContractExpired("2026-12-25", nextDayStart), true);
});

testCase("paper scanner fails closed for missing or malformed expiry", () => {
  assert.equal(isPaperContractExpired(undefined, Date.now()), true);
  assert.equal(isPaperContractExpired("not-an-expiry", Date.now()), true);
});

testCase("timestamp expiry is compared directly", () => {
  const expiry = Date.parse("2026-12-25T14:00:00+05:30");
  assert.equal(isPaperContractExpired(new Date(expiry).toISOString(), expiry - 1), false);
  assert.equal(isPaperContractExpired(new Date(expiry).toISOString(), expiry + 1), true);
});
