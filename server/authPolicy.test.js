import test from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_EMAIL,
  ADMIN_PHONE,
  hasConfiguredPin,
  indiaDateKey,
  isAdminIdentity,
  isFourDigitLoginCode,
  nextIndiaMidnight,
  nextIndiaSessionReset,
  normalizePhoneNumber,
  sessionExpiry,
} from "./authPolicy.js";

test("phone normalization detects international regions and defaults national input to India", () => {
  assert.equal(normalizePhoneNumber("99666 91023"), ADMIN_PHONE);
  assert.equal(normalizePhoneNumber("+1 415 555 2671"), "+14155552671");
  assert.equal(normalizePhoneNumber("123"), null);
  assert.equal(normalizePhoneNumber("venki.chaya@gmail.com"), null);
});

test("admin access requires a verified email or the verified Firebase phone claim", () => {
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL, email_verified: true }), true);
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL.toUpperCase(), email_verified: true }), true);
  assert.equal(isAdminIdentity({ email: ADMIN_EMAIL, email_verified: false }), false);
  assert.equal(isAdminIdentity({ phone_number: ADMIN_PHONE }), true);
  assert.equal(isAdminIdentity({ email: "other@example.com", phone_number: "+919966691023" }), true);
});

test("login tokens are exactly four digits and configured PINs persist across days", () => {
  assert.equal(isFourDigitLoginCode("0000"), true);
  assert.equal(isFourDigitLoginCode("1234"), true);
  assert.equal(isFourDigitLoginCode("123"), false);
  assert.equal(isFourDigitLoginCode("12345"), false);
  assert.equal(isFourDigitLoginCode(1234), false);

  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-19", pinSalt: "salt", pinHash: "hash" }), true);
  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-20", pinSalt: "salt", pinHash: "hash" }), true);
  assert.equal(hasConfiguredPin({ pinSetDay: "2026-12-20", pinSalt: "salt" }), false);
});

test("IST date and midnight boundaries are calculated across UTC dates", () => {
  const beforeMidnightIst = Date.UTC(2026, 11, 19, 18, 29, 59);
  assert.equal(indiaDateKey(beforeMidnightIst), "2026-12-19");
  assert.equal(nextIndiaMidnight(beforeMidnightIst), Date.UTC(2026, 11, 19, 18, 30));
  assert.equal(indiaDateKey(Date.UTC(2026, 11, 19, 18, 30)), "2026-12-20");
});

test("app session lasts until the next 03:30 IST daily reset, not the Firebase one-hour token refresh", () => {
  const morningIst = Date.UTC(2026, 11, 19, 4, 0); // 09:30 IST
  const nextReset = Date.UTC(2026, 11, 19, 22, 0); // 03:30 IST next day
  assert.equal(nextIndiaSessionReset(morningIst), nextReset);
  assert.equal(sessionExpiry(morningIst, 0, morningIst / 1000 + 3600), nextReset);

  const afterResetIst = Date.UTC(2026, 11, 19, 23, 0); // 04:30 IST
  assert.equal(
    sessionExpiry(afterResetIst, 0, afterResetIst / 1000 + 3600),
    Date.UTC(2026, 11, 20, 22, 0),
  );
});
