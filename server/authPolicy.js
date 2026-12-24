import { parsePhoneNumberFromString } from "libphonenumber-js";

export const ADMIN_EMAIL = "venki.chaya@gmail.com";
export const ADMIN_PHONE = "+919966691023";
export const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

export function normalizePhoneNumber(value, defaultCountry = "IN") {
  if (typeof value !== "string") return null;
  const parsed = parsePhoneNumberFromString(value, defaultCountry);
  return parsed?.isValid() ? parsed.number : null;
}

export function isAdminIdentity(identity) {
  const emailMatches = identity?.email_verified === true
    && typeof identity.email === "string"
    && identity.email.toLowerCase() === ADMIN_EMAIL;
  return emailMatches || identity?.phone_number === ADMIN_PHONE;
}

export function isFourDigitLoginCode(value) {
  return typeof value === "string" && /^\d{4}$/.test(value);
}

export function hasConfiguredPin(record) {
  return typeof record?.pinSalt === "string"
    && record.pinSalt.length > 0
    && typeof record.pinHash === "string"
    && record.pinHash.length > 0;
}

export function indiaDateKey(now = Date.now()) {
  const indiaTime = new Date(now + 330 * 60 * 1000);
  const year = indiaTime.getUTCFullYear();
  const month = String(indiaTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(indiaTime.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function nextIndiaMidnight(now = Date.now()) {
  const indiaTime = new Date(now + 330 * 60 * 1000);
  const nextDayUtc = Date.UTC(
    indiaTime.getUTCFullYear(),
    indiaTime.getUTCMonth(),
    indiaTime.getUTCDate() + 1,
  );
  return nextDayUtc - 330 * 60 * 1000;
}

/** Daily app-session reset is aligned with Upstox's published 03:30 IST token expiry. */
export function nextIndiaSessionReset(now = Date.now()) {
  const indiaTime = new Date(now + 330 * 60 * 1000);
  let resetUtc = Date.UTC(
    indiaTime.getUTCFullYear(),
    indiaTime.getUTCMonth(),
    indiaTime.getUTCDate(),
    3,
    30,
  );
  let resetAt = resetUtc - 330 * 60 * 1000;
  if (resetAt <= now) {
    resetUtc = Date.UTC(
      indiaTime.getUTCFullYear(),
      indiaTime.getUTCMonth(),
      indiaTime.getUTCDate() + 1,
      3,
      30,
    );
    resetAt = resetUtc - 330 * 60 * 1000;
  }
  return resetAt;
}

export function sessionExpiry(now, _authTimeSeconds, _tokenExpirySeconds) {
  // The Firebase ID token is verified at sign-in; its one-hour refresh cycle
  // must not force an interactive login. The signed app cookie is independent.
  return Math.min(now + SESSION_LIFETIME_MS, nextIndiaSessionReset(now));
}
