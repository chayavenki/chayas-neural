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

testCase("MCX Natural Gas expiry uses the exchange close, not midnight", () => {
  const beforeWinterClose = Date.parse("2026-12-25T23:50:00+05:30");
  const afterWinterClose = Date.parse("2026-12-25T23:56:00+05:30");
  assert.equal(isPaperContractExpired("2026-12-25", beforeWinterClose, "commodity"), false);
  assert.equal(isPaperContractExpired("2026-12-25", afterWinterClose, "commodity"), true);
});

testCase("equity option expiry closes after the NSE session", () => {
  const beforeClose = Date.parse("2026-12-25T15:25:00+05:30");
  const afterClose = Date.parse("2026-12-25T15:31:00+05:30");
  assert.equal(isPaperContractExpired("2026-12-25", beforeClose, "stocks"), false);
  assert.equal(isPaperContractExpired("2026-12-25", afterClose, "stocks"), true);
});
