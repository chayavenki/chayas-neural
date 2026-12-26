import "dotenv/config";
import { createServer } from "node:http";
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { createReadStream, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import protobuf from "protobufjs";
import WebSocket, { WebSocketServer } from "ws";
import { createMarketStreamManager } from "./marketStreams.js";
import { buildAtmOptionChainSubscriptions, MAX_FULL_FEED_KEYS } from "./optionChainUniverse.js";
import { createPortfolioStreamManager } from "./portfolioStreams.js";
import { runUpstoxCandleRequest } from "./upstoxCandleQueue.js";
import { buildHybridBaselineForecast } from "./hybridMlEngine.js";
import { evaluateLiveOrder, liveTradingReadiness } from "./liveTradingPolicy.js";
import { createUpstoxLiveBroker } from "./upstoxLiveBroker.js";
import { buildBrokerSessionPnlLedger, calculateVerifiedSessionPnl, createLiveTradingWorker, formatUpstoxSessionDate, indiaFinancialYearKey } from "./liveTradingWorker.js";
import { createAuthorizedSessionReconciliationProcessor } from "./liveSessionReconciliationWorker.js";
import { createLiveIndexStrategyRuntime } from "./liveIndexStrategyRuntime.js";
import { createLiveIndexExitRuntime } from "./liveIndexExitRuntime.js";
import { buildUpstoxV3MarketOrder, classifyUpstoxSubmission, liveOrderFingerprint, liveOrderIntentId, normalizeLiveOrderRequestId } from "./liveOrderExecution.js";
import { evaluateStrategyGates, rankOptionCandidates } from "./strategyGateEngine.js";
import { fsCommitWrite, fsGetDoc, fsListCollection } from "./firestoreRest.js";
import {
  fetchPublicQuotesForInstruments,
  fetchUpstoxCandlesRaw,
  fetchUpstoxIntradayCandlesRaw,
  getDefaultStockSymbols,
  normalizeUpstoxCandles,
  quoteToFeedPayload,
} from "./publicMarketData.js";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { loadEncryptedUpstoxToken, saveEncryptedUpstoxToken, deleteEncryptedUpstoxToken } from "./upstoxAutoTokenStore.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import {
  ADMIN_EMAIL,
  ADMIN_PHONE,
  hasConfiguredPin,
  indiaDateKey,
  isAdminIdentity,
  isFourDigitLoginCode,
  nextIndiaMidnight,
  normalizePhoneNumber,
  sessionExpiry,
} from "./authPolicy.js";

const port = Number(process.env.PORT ?? 3000);
const production = process.env.NODE_ENV === "production";
const distRoot = resolve(process.cwd(), "dist");
const masterUrl = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";
const tokenCookie = "pulseoptimus_upstox";
const appCookie = "pulseoptimus_app";
const tokenLifetimeSeconds = 12 * 60 * 60;
const scryptAsync = promisify(scrypt);
const masterCacheMs = 24 * 60 * 60 * 1000;
const candleCache = new Map();
const candleInflight = new Map();
const candleRateLimitCooldown = new Map();
const candleCacheTtlMs = { "5m": 60_000, "15m": 60_000, "30m": 120_000, "1h": 5 * 60_000, "4h": 15 * 60_000, "1D": 15 * 60_000, "1M": 60 * 60_000 };
const oauthStateCookie = "pulseoptimus_oauth_state";
let instrumentsCache = null;
let instrumentsCacheTime = 0;
const profileCache = new Map();
const marketClients = new Set();
const loginAttempts = new Map();
const orderUpdates = [];
const maxOrderUpdates = 200;
const upstoxLiveBroker = createUpstoxLiveBroker();
const upstoxAutoTokens = globalThis.__chayasUpstoxAutoTokens ?? (globalThis.__chayasUpstoxAutoTokens = new Map());
const pendingUpstoxRequests = globalThis.__chayasPendingUpstoxRequests ?? (globalThis.__chayasPendingUpstoxRequests = new Map());
let lastUpstoxNotifierMeta = globalThis.__chayasLastUpstoxNotifierMeta ?? null;
const upstoxAutoRequestCooldownMs = 15 * 60 * 1000;
const upstoxManualRequestCooldownMs = 5 * 1000;
const oauthStateTtlMs = 10 * 60 * 1000;

function loadAppletFirebaseConfig() {
  try {
    const raw = readFileSync(resolve(process.cwd(), "firebase-applet-config.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const appletFirebaseConfig = loadAppletFirebaseConfig();

function getEffectiveFirebaseConfig() {
  return {
    apiKey: process.env.FIREBASE_API_KEY || appletFirebaseConfig?.apiKey || "",
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || appletFirebaseConfig?.authDomain || "",
    projectId: process.env.FIREBASE_PROJECT_ID || appletFirebaseConfig?.projectId || "",
    appId: process.env.FIREBASE_APP_ID || appletFirebaseConfig?.appId || "",
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || appletFirebaseConfig?.messagingSenderId || "",
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || appletFirebaseConfig?.firestoreDatabaseId || "",
  };
}

function sanitizeShortString(value, maxLength = 120) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function isLocalhostHost(host) {
  const clean = String(host ?? "").trim().toLowerCase().split(":")[0];
  return !clean || clean === "localhost" || clean === "127.0.0.1" || clean === "0.0.0.0" || clean === "[::1]";
}

function getRequestOrigin(request) {
  const forwardedHost = String(request?.headers?.["x-forwarded-host"] ?? "").split(",")[0].trim();
  const host = forwardedHost || String(request?.headers?.host ?? "").trim();
  const forwardedProto = String(request?.headers?.["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  const scheme = forwardedProto
    || (production || (!isLocalhostHost(host) && (host.endsWith(".run.app") || host.endsWith(".ai.studio"))) ? "https" : "http");
  return host ? `${scheme}://${host}` : `http://localhost:${port}`;
}

function getEffectiveAppBaseUrl(request) {
  const requestOrigin = getRequestOrigin(request);
  try {
    const parsed = new URL(requestOrigin);
    if (!isLocalhostHost(parsed.hostname)) return parsed.origin;
  } catch {
    // Fall through to APP_URL / APP_BASE_URL
  }
  if (process.env.APP_URL) return process.env.APP_URL.trim().replace(/\/+$/, "");
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.trim().replace(/\/+$/, "");
  return requestOrigin;
}

function normalizeUrlForCompare(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

function getPostbackUrl(request, redirectUri) {
  try {
    return `${new URL(redirectUri).origin}/api/webhooks/upstox/postback`;
  } catch {
    return `${getEffectiveAppBaseUrl(request)}/api/webhooks/upstox/postback`;
  }
}

function getNotifierUrl(request) {
  const expected = `${getEffectiveAppBaseUrl(request)}/api/webhooks/upstox/notifier`;
  const configured = typeof process.env.UPSTOX_NOTIFIER_URL === "string"
    ? process.env.UPSTOX_NOTIFIER_URL.trim()
    : "";
  if (configured) {
    try {
      const origin = new URL(expected).origin;
      if (new URL(configured).origin === origin) return configured;
    } catch {
      // Ignore malformed UPSTOX_NOTIFIER_URL and use current app origin.
    }
  }
  return expected;
}

function getUpstoxRedirectUri(request) {
  const origin = getEffectiveAppBaseUrl(request);
  const originCallback = `${origin}/api/auth/callback`;
  const configured = typeof process.env.UPSTOX_REDIRECT_URI === "string"
    ? process.env.UPSTOX_REDIRECT_URI.trim()
    : "";
  if (configured) {
    try {
      if (new URL(configured).origin === origin) return configured;
    } catch {
      // Ignore malformed UPSTOX_REDIRECT_URI and fall back to this host's callback.
    }
  }
  return originCallback;
}

function nextUpstoxExpiryMs(now = Date.now()) {
  const indiaTime = new Date(now + 330 * 60 * 1000);
  const year = indiaTime.getUTCFullYear();
  const month = indiaTime.getUTCMonth();
  const day = indiaTime.getUTCDate();
  let expiryUtc = Date.UTC(year, month, day, 3, 30, 0) - 330 * 60 * 1000;
  if (expiryUtc <= now + 60_000) {
    expiryUtc = Date.UTC(year, month, day + 1, 3, 30, 0) - 330 * 60 * 1000;
  }
  return expiryUtc;
}

function parseUpstoxExpiryMs(rawExpiry, now = Date.now()) {
  const fallback = nextUpstoxExpiryMs(now);
  if (rawExpiry === undefined || rawExpiry === null || rawExpiry === "") return fallback;
  const numeric = Number(rawExpiry);
  const parsed = Number.isFinite(numeric)
    ? (numeric > 1e12 ? numeric : numeric * 1000)
    : Date.parse(String(rawExpiry));
  if (!Number.isFinite(parsed) || parsed <= now + 60_000) return fallback;
  return Math.min(parsed, now + 24 * 60 * 60 * 1000);
}

function canUseUpstoxAccessRequest(session) {
  if (!session) return false;
  if (session.role === "admin") return true;
  const normalizedPhone = normalizePhoneNumber(session.phoneNumber);
  if (normalizedPhone && normalizedPhone === ADMIN_PHONE) return true;
  if (typeof session.email === "string" && session.email.toLowerCase() === ADMIN_EMAIL) return true;
  return false;
}

function canAutoBindUpstoxToken(session) {
  const ownerUid = process.env.UPSTOX_OWNER_UID?.trim();
  const expectedUserId = process.env.UPSTOX_USER_ID?.trim();
  return Boolean(session?.uid && ownerUid && expectedUserId && session.uid === ownerUid && canUseUpstoxAccessRequest(session));
}

function identityTokenKeys(identity) {
  // Broker credentials are strictly scoped to the authenticated Chayas UID.
  // Email/phone aliases can collide across app accounts and must never share tokens.
  return typeof identity?.uid === "string" && identity.uid ? [`uid:${identity.uid}`] : [];
}

function storeUpstoxAutoToken(identity, token, expiresAt, profile = null) {
  if (typeof token !== "string" || token.length < 20 || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
  const entry = {
    token,
    expiresAt,
    profile,
    issuedAt: Date.now(),
    ownerUid: identity?.uid ?? null,
    phoneNumber: normalizePhoneNumber(identity?.phoneNumber) ?? null,
    email: typeof identity?.email === "string" && identity.email.trim() ? identity.email.trim().toLowerCase() : null,
  };
  for (const key of identityTokenKeys(identity)) {
    upstoxAutoTokens.set(key, entry);
  }
}

function findUpstoxAutoToken(identity) {
  const now = Date.now();
  for (const key of identityTokenKeys(identity)) {
    const entry = upstoxAutoTokens.get(key);
    if (!entry) continue;
    if (entry.expiresAt <= now) {
      upstoxAutoTokens.delete(key);
      continue;
    }
    return entry;
  }
  return null;
}

function purgeUpstoxAutoToken(identity, matchingToken = null) {
  for (const key of identityTokenKeys(identity)) {
    const entry = upstoxAutoTokens.get(key);
    if (entry && (!matchingToken || entry.token === matchingToken)) {
      upstoxAutoTokens.delete(key);
    }
  }
}

function resolveSessionUpstoxToken(request, response = null, sessionOverride = null) {
  const session = sessionOverride ?? getAppSession(request);
  if (!session) return null;
  const cookieToken = decryptToken(request);
  if (cookieToken) return cookieToken;
  const autoEntry = findUpstoxAutoToken(session);
  if (!autoEntry) return null;
  const remainingSeconds = Math.floor((autoEntry.expiresAt - Date.now()) / 1000);
  if (remainingSeconds <= 30) {
    purgeUpstoxAutoToken(session, autoEntry.token);
    return null;
  }
  if (response) {
    const cookieMaxAge = Math.min(remainingSeconds, tokenLifetimeSeconds);
    setCookie(response, tokenCookie, encryptToken(autoEntry.token, autoEntry.expiresAt, session.uid), cookieMaxAge, request);
  }
  return autoEntry.token;
}

async function resolveSessionUpstoxTokenAsync(request, response = null, sessionOverride = null) {
  const session = sessionOverride ?? getAppSession(request);
  const current = resolveSessionUpstoxToken(request, response, session);
  if (current || !canAutoBindUpstoxToken(session)) return current;
  const stored = await loadEncryptedUpstoxToken(firestore(), session.uid, signingSecret());
  if (!stored || stored.expiresAt <= Date.now() || stored.userId !== process.env.UPSTOX_USER_ID?.trim()) return null;
  storeUpstoxAutoToken(session, stored.token, stored.expiresAt);
  const remainingSeconds = Math.floor((stored.expiresAt - Date.now()) / 1000);
  if (response && remainingSeconds > 30) {
    setCookie(response, tokenCookie, encryptToken(stored.token, stored.expiresAt, session.uid), Math.min(remainingSeconds, tokenLifetimeSeconds), request);
  }
  return stored.token;
}

function serializeAccessRequestState(session, request) {
  const eligible = canAutoBindUpstoxToken(session)
    && Boolean(process.env.UPSTOX_CLIENT_ID && process.env.UPSTOX_CLIENT_SECRET);
  const expectedNotifierUrl = getNotifierUrl(request);
  const current = session ? pendingUpstoxRequests.get(session.uid) : null;
  if (!current) {
    return {
      eligible,
      status: "idle",
      notifierUrl: expectedNotifierUrl,
      expectedNotifierUrl,
      registeredNotifierUrl: null,
      notifierMismatch: false,
      lastNotifierReceivedAt: lastUpstoxNotifierMeta?.receivedAt ?? null,
    };
  }
  if (current.status === "pending" && current.authorizationExpiry && current.authorizationExpiry <= Date.now()) {
    current.status = "expired";
    current.error = "Upstox approval request expired. Request access again.";
  }
  const registeredNotifierUrl = current.registeredNotifierUrl ?? null;
  const notifierMismatch = Boolean(
    registeredNotifierUrl
    && normalizeUrlForCompare(registeredNotifierUrl) !== normalizeUrlForCompare(expectedNotifierUrl),
  );
  return {
    eligible,
    status: current.status,
    requestedAt: current.requestedAt,
    authorizationExpiry: current.authorizationExpiry ?? null,
    notifierUrl: expectedNotifierUrl,
    expectedNotifierUrl,
    registeredNotifierUrl,
    notifierMismatch,
    lastNotifierReceivedAt: lastUpstoxNotifierMeta?.receivedAt ?? null,
    phoneNumber: current.phoneNumber ?? session?.phoneNumber ?? null,
    error: current.error ?? null,
  };
}

async function initiateUpstoxAccessRequest(session, request, { force = false } = {}) {
  const clientId = process.env.UPSTOX_CLIENT_ID?.trim();
  const clientSecret = process.env.UPSTOX_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw authFailure(503, "Set UPSTOX_CLIENT_ID and UPSTOX_CLIENT_SECRET in AI Studio Secrets first.");
  }
  if (!canAutoBindUpstoxToken(session)) {
    throw authFailure(403, "Automatic Upstox access is not configured for this account. Use Sign in with Upstox OAuth to connect.");
  }
  const existing = pendingUpstoxRequests.get(session.uid);
  const now = Date.now();
  const cooldown = force ? upstoxManualRequestCooldownMs : upstoxAutoRequestCooldownMs;
  if (existing && existing.status === "pending"
    && (!existing.authorizationExpiry || existing.authorizationExpiry > now)
    && now - existing.requestedAt < cooldown) {
    return serializeAccessRequestState(session, request);
  }
  const expectedNotifierUrl = getNotifierUrl(request);
  try {
    const result = await upstoxJson(`/v3/login/auth/token/request/${encodeURIComponent(clientId)}`, "", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_secret: clientSecret }),
    });
    const authorizationExpiry = Number(result?.data?.authorization_expiry);
    const registeredNotifierUrl = sanitizeShortString(result?.data?.notifier_url, 300) || null;
    const state = {
      uid: session.uid,
      phoneNumber: normalizePhoneNumber(session.phoneNumber) ?? ADMIN_PHONE,
      email: typeof session.email === "string" ? session.email.toLowerCase() : null,
      requestedAt: now,
      authorizationExpiry: Number.isFinite(authorizationExpiry) && authorizationExpiry > now
        ? authorizationExpiry
        : nextUpstoxExpiryMs(now),
      notifierUrl: expectedNotifierUrl,
      registeredNotifierUrl,
      status: "pending",
      error: null,
    };
    pendingUpstoxRequests.set(session.uid, state);
    return serializeAccessRequestState(session, request);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not request Upstox access.";
    pendingUpstoxRequests.set(session.uid, {
      uid: session.uid,
      phoneNumber: normalizePhoneNumber(session.phoneNumber) ?? ADMIN_PHONE,
      email: typeof session.email === "string" ? session.email.toLowerCase() : null,
      requestedAt: now,
      authorizationExpiry: null,
      notifierUrl: expectedNotifierUrl,
      registeredNotifierUrl: null,
      status: "error",
      error: message,
    });
    if (force) throw error;
    return serializeAccessRequestState(session, request);
  }
}

const normalizeIndexAlias = (value) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const indexAliases = [
  { symbol: "NIFTY", symbols: ["NIFTY"], names: ["NIFTY 50"], instrumentKey: "NSE_INDEX|Nifty 50", name: "Nifty 50", exchange: "NSE" },
  { symbol: "SENSEX", symbols: ["SENSEX"], names: ["BSE SENSEX", "S&P BSE SENSEX"], instrumentKey: "BSE_INDEX|SENSEX", name: "SENSEX", exchange: "BSE" },
  { symbol: "BANKNIFTY", symbols: ["BANKNIFTY", "NIFTY BANK", "BANK NIFTY"], names: ["NIFTY BANK", "NIFTY BANK INDEX"], instrumentKey: "NSE_INDEX|Nifty Bank", name: "Nifty Bank", exchange: "NSE" },
  { symbol: "MIDCPNIFTY", symbols: ["MIDCPNIFTY", "NIFTY MID SELECT", "NIFTY MIDCAP SELECT"], names: ["NIFTY MID SELECT", "NIFTY MIDCAP SELECT"], instrumentKey: "NSE_INDEX|NIFTY MID SELECT", name: "Nifty Midcap Select", exchange: "NSE" },
  { symbol: "FINNIFTY", symbols: ["FINNIFTY", "NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES"], names: ["NIFTY FIN SERVICE", "NIFTY FINANCIAL SERVICES"], instrumentKey: "NSE_INDEX|Nifty Fin Service", name: "Nifty Fin Service", exchange: "NSE" },
];

function fallbackIndexInstrument(alias) {
  return {
    segment: alias.exchange === "BSE" ? "BSE_INDEX" : "NSE_INDEX",
    name: alias.name,
    exchange: alias.exchange,
    instrument_type: "INDEX",
    instrument_key: alias.instrumentKey,
    trading_symbol: alias.symbol,
    short_name: alias.symbol,
    lot_size: 1,
  };
}

const fallbackIndexByKey = new Map(indexAliases.map((alias) => [
  alias.instrumentKey,
  fallbackIndexInstrument(alias),
]));

const feedSchema = `
syntax = "proto3";
package com.upstox.marketdatafeederv3udapi.rpc.proto;
message LTPC { double ltp = 1; int64 ltt = 2; int64 ltq = 3; double cp = 4; }
message OHLC { string interval = 1; double open = 2; double high = 3; double low = 4; double close = 5; int64 vol = 6; int64 ts = 7; }
message MarketOHLC { repeated OHLC ohlc = 1; }
message OptionGreeks { double delta = 1; double theta = 2; double gamma = 3; double vega = 4; double rho = 5; }
message MarketFullFeed { LTPC ltpc = 1; OptionGreeks optionGreeks = 3; MarketOHLC marketOHLC = 4; int64 vtt = 5; double oi = 6; double iv = 7; }
message IndexFullFeed { LTPC ltpc = 1; MarketOHLC marketOHLC = 2; }
message FullFeed { oneof fullFeedUnion { MarketFullFeed marketFF = 1; IndexFullFeed indexFF = 2; } }
message Feed { oneof feedUnion { LTPC ltpc = 1; FullFeed fullFeed = 2; } }
enum Type { initial_feed = 0; live_feed = 1; market_info = 2; }
message FeedResponse { Type type = 1; map<string, Feed> feeds = 2; int64 currentTs = 3; }
`;
const feedResponseType = protobuf.parse(feedSchema).root.lookupType(
  "com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse",
);

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function signingSecret() {
  const value = typeof process.env.APP_SESSION_SECRET === "string"
    ? process.env.APP_SESSION_SECRET.trim()
    : "";
  if (value.length < 32) return null;
  return createHash("sha256").update(value).digest();
}

function isSecureRequest(request) {
  const forwarded = String(request?.headers?.["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  const host = String(request?.headers?.["x-forwarded-host"] ?? request?.headers?.host ?? "").split(",")[0].trim().toLowerCase();
  if (host && (host.endsWith(".run.app") || host.endsWith(".ai.studio"))) return true;
  if (process.env.APP_URL?.startsWith("https://") && !isLocalhostHost(host)) return true;
  return production || Boolean(request?.socket?.encrypted);
}

function cookieOptions(maxAge, secure = production, path = "/") {
  // Never set Partitioned (CHIPS) on auth/OAuth cookies: top-level OAuth popups
  // and the cross-origin AI Studio iframe must share the same cookie jar.
  return `Path=${path}; HttpOnly; SameSite=${secure ? "None; Secure" : "Lax"}; Max-Age=${maxAge}`;
}

function parseCookies(request) {
  const result = {};
  for (const chunk of (request.headers.cookie ?? "").split(";")) {
    const separator = chunk.indexOf("=");
    if (separator <= 0) continue;
    result[chunk.slice(0, separator).trim()] = decodeURIComponent(chunk.slice(separator + 1).trim());
  }
  return result;
}

function appSessionValue(uid, expiresAt, identity = {}) {
  const secret = signingSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({
    version: 3,
    uid,
    email: identity.email,
    displayName: identity.displayName,
    role: identity.role,
    phoneNumber: identity.phoneNumber,
    photoURL: identity.photoURL ?? null,
    emailVerified: identity.emailVerified === true,
    authMethod: identity.authMethod ?? (identity.role === "admin" ? "Google + Admin Code" : "Google"),
    signedInAt: Number.isFinite(identity.signedInAt) ? identity.signedInAt : Date.now(),
    accountStatus: identity.accountStatus ?? (identity.role === "admin" ? "active" : "approved"),
    pinConfigured: identity.pinConfigured === true,
    expiresAt,
    nonce: randomBytes(24).toString("base64url"),
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`app:${payload}`).digest("base64url");
  return `${payload}.${signature}`;
}

function getAppSession(request) {
  const secret = signingSecret();
  const value = parseCookies(request)[appCookie];
  if (!secret || !value) return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) return null;
  const expected = createHmac("sha256", secret).update(`app:${payload}`).digest("base64url");
  if (!safeEqual(signature, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (session.version !== 3
      || typeof session.uid !== "string" || !session.uid
      || !["admin", "user"].includes(session.role)
      || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

function hasAppSession(request) {
  return getAppSession(request) !== null;
}

function encryptToken(token, expiresAt, uid) {
  const secret = signingSecret();
  if (!secret) throw new Error("APP_SESSION_SECRET is not configured.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ token, expiresAt, uid }), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function decryptToken(request) {
  const secret = signingSecret();
  const value = parseCookies(request)[tokenCookie];
  if (!secret || !value) return null;
  try {
    const data = Buffer.from(value, "base64url");
    if (data.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8"));
    const session = getAppSession(request);
    if (!session || payload.uid !== session.uid || typeof payload.token !== "string" || payload.expiresAt <= Date.now()) return null;
    return payload.token;
  } catch {
    return null;
  }
}

function appNotReadyReason() {
  const cfg = getEffectiveFirebaseConfig();
  const required = ["projectId", "apiKey", "authDomain", "appId"];
  const missing = required.filter((key) => !cfg[key]);
  if (missing.length > 0) return `Missing Firebase configuration: ${missing.join(", ")}.`;
  if (!signingSecret()) return "APP_SESSION_SECRET must be configured with at least 32 characters.";
  return null;
}

function firebaseAdminApp() {
  const cfg = getEffectiveFirebaseConfig();
  if (!cfg.projectId) throw new Error("FIREBASE_PROJECT_ID is not configured.");
  return getApps().find((app) => app.name === "chayas")
    ?? initializeApp({
      projectId: cfg.projectId,
      ...(process.env.FIREBASE_SERVICE_ACCOUNT_ID
        ? { serviceAccountId: process.env.FIREBASE_SERVICE_ACCOUNT_ID }
        : {}),
    }, "chayas");
}

function firebaseAuth() {
  return getAuth(firebaseAdminApp());
}

function firestore() {
  const cfg = getEffectiveFirebaseConfig();
  return cfg.firestoreDatabaseId
    ? getFirestore(firebaseAdminApp(), cfg.firestoreDatabaseId)
    : getFirestore(firebaseAdminApp());
}

function authFailure(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function adminCodeFromEnv() {
  const raw = typeof process.env.ADMIN_ACCESS_CODE === "string"
    ? process.env.ADMIN_ACCESS_CODE.trim()
    : "";
  return /^\d{6}$/.test(raw) ? raw : "";
}

function extractBearerToken(request) {
  const header = request.headers.authorization;
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

async function isAuthorizedAdmin(cfg, idToken, decoded) {
  if (isAdminIdentity(decoded)) return true;
  if (decoded?.email_verified !== true || typeof decoded?.uid !== "string" || !decoded.uid) {
    return false;
  }
  try {
    const adminDoc = await fsGetDoc(cfg, idToken, `admins/${decoded.uid}`);
    return Boolean(adminDoc && adminDoc.uid === decoded.uid);
  } catch {
    return false;
  }
}

async function ensureAdminDocumentsRest(cfg, idToken, decoded) {
  const email = typeof decoded.email === "string" ? decoded.email.toLowerCase() : "";
  const displayName = sanitizeShortString(decoded.name || email.split("@")[0] || "Administrator", 120) || "Administrator";
  if (isAdminIdentity(decoded)) {
    const existingAdmin = await fsGetDoc(cfg, idToken, `admins/${decoded.uid}`).catch(() => null);
    if (!existingAdmin) {
      await fsCommitWrite(
        cfg,
        idToken,
        `admins/${decoded.uid}`,
        { uid: decoded.uid, email },
        { serverTimestampFields: ["createdAt", "updatedAt"], preconditionExists: false },
      ).catch(() => undefined);
    }
  }
  const existingUser = await fsGetDoc(cfg, idToken, `appUsers/${decoded.uid}`).catch(() => null);
  if (!existingUser) {
    await fsCommitWrite(
      cfg,
      idToken,
      `appUsers/${decoded.uid}`,
      {
        uid: decoded.uid,
        displayName,
        email,
        role: "admin",
        status: "approved",
      },
      { serverTimestampFields: ["createdAt", "updatedAt"], preconditionExists: false },
    ).catch(() => undefined);
  } else if (existingUser.role !== "admin" || existingUser.status !== "approved") {
    await fsCommitWrite(
      cfg,
      idToken,
      `appUsers/${decoded.uid}`,
      {
        displayName,
        role: "admin",
        status: "approved",
      },
      {
        updateMaskFields: ["displayName", "role", "status"],
        serverTimestampFields: ["updatedAt"],
        preconditionExists: true,
      },
    ).catch(() => undefined);
  }
}

function parseFirestoreTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

async function verifyFirebaseIdToken(idToken) {
  if (typeof idToken !== "string" || idToken.length > 12_000) {
    throw authFailure(400, "A valid Firebase sign-in token is required.");
  }
  try {
    return await firebaseAuth().verifyIdToken(idToken);
  } catch (error) {
    const invalidTokenCodes = new Set([
      "auth/argument-error",
      "auth/invalid-id-token",
      "auth/id-token-expired",
      "auth/id-token-revoked",
      "auth/invalid-user-token",
    ]);
    if (invalidTokenCodes.has(error.code)) {
      throw authFailure(401, "The sign-in token was rejected. Sign in again.");
    }
    throw error;
  }
}

function clientIdentity(decoded, access) {
  const rawPhoto = typeof decoded.picture === "string"
    ? decoded.picture.trim().slice(0, 512)
    : (typeof access.record?.photoURL === "string" ? access.record.photoURL.trim().slice(0, 512) : null);
  const safePhoto = rawPhoto && /^https?:\/\//i.test(rawPhoto) ? rawPhoto : null;
  return {
    email: typeof decoded.email === "string" ? decoded.email.slice(0, 256) : access.record.email ?? null,
    displayName: typeof decoded.name === "string"
      ? decoded.name.slice(0, 256)
      : access.record.name ?? null,
    role: access.role,
    phoneNumber: typeof decoded.phone_number === "string"
      ? decoded.phone_number
      : access.record.phoneNumber ?? null,
    photoURL: safePhoto,
    emailVerified: decoded.email_verified === true,
    authMethod: access.role === "admin" ? "Google + Admin Code" : "Google",
    signedInAt: Number.isFinite(decoded.auth_time) ? decoded.auth_time * 1000 : Date.now(),
    accountStatus: access.role === "admin" ? "active" : (access.record?.status ?? "approved"),
    pinConfigured: access.pinConfigured,
  };
}

async function requireAdmin(request, response) {
  const session = getAppSession(request);
  if (!session) {
    sendJson(response, 401, { error: "Sign in to this private workspace first." });
    return null;
  }
  if (session.role !== "admin") {
    sendJson(response, 403, { error: "Administrator access is required." });
    return null;
  }
  return session;
}

function codeDigest(kind, uid, code, dayKey = "") {
  const secret = signingSecret();
  if (!secret) throw new Error("APP_SESSION_SECRET is not configured.");
  return createHmac("sha256", secret)
    .update(`${kind}:${uid}:${dayKey}:${code}`)
    .digest("hex");
}

function generateLoginCode() {
  return String(randomInt(0, 10_000)).padStart(4, "0");
}

function twilioConfigured() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID
    && process.env.TWILIO_AUTH_TOKEN
    && process.env.TWILIO_FROM_NUMBER);
}

async function sendSms(phoneNumber, body) {
  if (!twilioConfigured()) {
    throw authFailure(503, "SMS delivery is not configured. Add the Twilio credentials to the server environment.");
  }
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const form = new URLSearchParams({
    To: phoneNumber,
    From: process.env.TWILIO_FROM_NUMBER,
    Body: body,
  });
  const authorization = Buffer.from(`${accountSid}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${authorization}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error("SMS provider rejected a delivery request:", response.status);
    throw authFailure(502, "The SMS provider could not deliver the code. Try again later.");
  }
}

async function sendEmailCode(email, name, code) {
  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
    throw authFailure(503, "Email verification is not configured. Add the Resend API key and verified sender to the server environment.");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM_EMAIL,
      to: [email],
      subject: "Chayas email verification",
      text: `Hello ${name}, your verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error("Email provider rejected a verification message:", response.status);
    throw authFailure(502, "The email provider could not deliver the verification code. Try again later.");
  }
}

async function findApprovedPhoneAccount(phoneNumber) {
  let firebaseUser;
  try {
    firebaseUser = await firebaseAuth().getUserByPhoneNumber(phoneNumber);
  } catch (error) {
    if (error.code === "auth/user-not-found") return null;
    throw error;
  }
  const snapshot = await accessRef(firebaseUser.uid).get();
  if ((!snapshot.exists || snapshot.get("status") !== "approved") && phoneNumber !== ADMIN_PHONE) return null;
  if (!snapshot.exists && phoneNumber === ADMIN_PHONE) {
    return { firebaseUser, record: { status: "approved", role: "admin", phoneNumber } };
  }
  return { firebaseUser, record: snapshot.data() };
}

function clientIp(request) {
  return request.headers["x-forwarded-for"]?.split(",")[0]?.trim()
    ?? request.socket.remoteAddress
    ?? "unknown";
}

function checkLoginThrottle(request, response) {
  const ip = clientIp(request);
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.blockedUntil > Date.now()) {
    sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
    return false;
  }
  return true;
}

function recordLoginFailure(request) {
  const ip = clientIp(request);
  const previous = loginAttempts.get(ip);
  const current = previous && Date.now() - previous.windowStarted < 15 * 60 * 1000
    ? previous
    : { windowStarted: Date.now(), failures: 0, blockedUntil: 0 };
  current.failures += 1;
  if (current.failures >= 5) current.blockedUntil = Date.now() + 15 * 60 * 1000;
  loginAttempts.set(ip, current);
}

async function verifyLoginCode(ref, uid, code, kind, dayKey = "") {
  const now = Date.now();
  return firestore().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const challenge = snapshot.data();
    if (challenge.expiresAtMs <= now || challenge.attempts >= 5 || challenge.usedAtMs) return false;
    const valid = safeEqual(challenge.codeHash, codeDigest(kind, uid, code, dayKey));
    if (valid) {
      transaction.update(ref, { usedAtMs: now });
      return true;
    }
    transaction.update(ref, { attempts: FieldValue.increment(1) });
    return false;
  });
}

function pinDigest(pin, salt) {
  return scryptAsync(pin, salt, 64).then((value) => Buffer.from(value).toString("hex"));
}

function getOAuthError(request) {
  if (!process.env.UPSTOX_CLIENT_ID) return "Set UPSTOX_CLIENT_ID in the server environment.";
  if (!process.env.UPSTOX_CLIENT_SECRET) return "Set UPSTOX_CLIENT_SECRET in the server environment.";
  if (!process.env.UPSTOX_REDIRECT_URI && !getEffectiveAppBaseUrl(request)) {
    return "Set UPSTOX_REDIRECT_URI to the exact callback registered in Upstox.";
  }
  return null;
}

async function readJsonBody(request, maximumBytes = 16_384) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximumBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function fetchInstrumentMaster() {
  if (instrumentsCache && Date.now() - instrumentsCacheTime < masterCacheMs) return instrumentsCache;
  const response = await fetch(masterUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Upstox instrument master request failed (${response.status}).`);
  const compressed = Buffer.from(await response.arrayBuffer());
  if (compressed.byteLength > 50_000_000) throw new Error("Upstox instrument master exceeded the 50 MB limit.");
  const rows = JSON.parse(gunzipSync(compressed).toString("utf8"));
  if (!Array.isArray(rows)) throw new Error("Upstox instrument master had an unexpected format.");
  instrumentsCache = rows;
  instrumentsCacheTime = Date.now();
  return rows;
}

function instrumentExpiryMs(rawExpiry, marketGroup = "equity") {
  if (typeof rawExpiry === "number" && Number.isFinite(rawExpiry)) return rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000;
  const numeric = Number(rawExpiry);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  const raw = String(rawExpiry ?? "").trim();
  // Date-only instrument-master expiries must expire after the relevant
  // exchange session, not at JavaScript's implicit midnight/UTC boundary.
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(raw);
  if (!dateOnly) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  const month = Number(dateOnly[1].slice(5, 7));
  const closeTime = marketGroup === "commodity"
    ? (month >= 11 || month <= 3 ? "23:55:59" : "23:30:59")
    : "15:30:59";
  const parsed = Date.parse(`${dateOnly[1]}T${closeTime}+05:30`);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function isSupportedCommodityProduct(value) {
  const product = String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return ["CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM", "COPPER"].includes(product);
}

function normalizeInstrument(item, group) {
  const symbol = typeof item.trading_symbol === "string" ? item.trading_symbol : (item.name || item.instrument_key || "");
  return {
    instrumentKey: item.instrument_key,
    symbol,
    name: item.name || item.short_name || symbol,
    group,
    exchange: typeof item.exchange === "string" ? item.exchange : "",
    segment: typeof item.segment === "string" ? item.segment : "",
    underlyingSymbol: typeof item.underlying_symbol === "string" ? item.underlying_symbol : undefined,
    underlyingKey: typeof item.underlying_key === "string" ? item.underlying_key : undefined,
    lotSize: Number(item.lot_size) || 1,
    expiry: Number.isFinite(instrumentExpiryMs(item.expiry, group)) ? new Date(instrumentExpiryMs(item.expiry, group)).toISOString().slice(0, 10) : undefined,
    optionType: ["CE", "PE"].includes(String(item.instrument_type).toUpperCase()) ? String(item.instrument_type).toUpperCase() : undefined,
    strikePrice: Number.isFinite(Number(item.strike_price)) ? Number(item.strike_price) : undefined,
  };
}

async function getInstrumentCatalog(group, query = "") {
  const rows = await fetchInstrumentMaster();
  const normalizedQuery = query.trim().toLowerCase();
  const now = Date.now();
  if (group === "equity") {
    return indexAliases.map((alias) => {
      const candidates = new Set([...alias.symbols, ...alias.names, alias.symbol].map(normalizeIndexAlias));
      const item = rows.find((row) => {
        const instrumentType = String(row.instrument_type ?? "").toUpperCase();
        const segment = String(row.segment ?? "").toUpperCase();
        const key = normalizeIndexAlias(row.instrument_key);
        const isIndex = instrumentType === "INDEX" || segment.includes("INDEX") || key.includes("INDEX");
        if (!isIndex) return false;
        if (row.instrument_key === alias.instrumentKey) return true;
        const identifiers = [row.trading_symbol, row.name, row.short_name, row.instrument_key]
          .map(normalizeIndexAlias)
          .filter(Boolean);
        return identifiers.some((value) => candidates.has(value)
          || [...candidates].some((candidate) => candidate.length >= 6 && value.endsWith(candidate)));
      }) ?? fallbackIndexByKey.get(alias.instrumentKey);
      return item ? normalizeInstrument(item, "equity") : null;
    }).filter(Boolean);
  }
  if (group === "commodity-futures") {
    // Discover every MCX futures underlying in the current instrument master.
    // For each product, expose only its nearest contract that has not expired.
    const nextByProduct = new Map();
    for (const row of rows) {
      if (row.segment !== "MCX_FO" || String(row.instrument_type).toUpperCase() !== "FUT") continue;
      const product = String(row.underlying_symbol ?? "")
        .toUpperCase().replace(/[^A-Z0-9]/g, "");
      const expiry = instrumentExpiryMs(row.expiry, group === "commodity-futures" ? "commodity" : group);
      if (!isSupportedCommodityProduct(product) || !Number.isFinite(expiry) || expiry <= now) continue;
      const current = nextByProduct.get(product);
      if (!current || expiry < instrumentExpiryMs(current.expiry, "commodity")) nextByProduct.set(product, row);
    }
    return [...nextByProduct.values()]
      .sort((left, right) => String(left.underlying_symbol ?? left.trading_symbol ?? "")
        .localeCompare(String(right.underlying_symbol ?? right.trading_symbol ?? "")))
      .map((row) => normalizeInstrument(row, "commodity"));
  }
  if (group === "commodity") {
    // Keep a balanced option universe across all five supported MCX products.
    // A global expiry-first cap can otherwise let one busy product crowd out
    // every other commodity and leave its instrument-summary unavailable.
    const byProduct = new Map();
    for (const row of rows) {
      if (row.segment !== "MCX_FO"
        || !["CE", "PE"].includes(String(row.instrument_type).toUpperCase())
        || !isSupportedCommodityProduct(row.underlying_symbol)
        || instrumentExpiryMs(row.expiry, group) <= now) continue;
      const product = String(row.underlying_symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const bucket = byProduct.get(product) ?? [];
      bucket.push(row);
      byProduct.set(product, bucket);
    }
    const balanced = [...byProduct.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([, productRows]) => productRows
        .sort((left, right) => instrumentExpiryMs(left.expiry, group) - instrumentExpiryMs(right.expiry, group))
        .slice(0, 60));
    return balanced.map((row) => normalizeInstrument(row, "commodity"));
  }
  if (group === "stocks") {
    // Only NSE/BSE stock-option contracts are allowed. Resolve each contract's
    // underlying and require a cash-equity instrument, excluding all indices.
    const equityByKey = new Map(rows
      .filter((row) => ["NSE_EQ", "BSE_EQ"].includes(row.segment) && row.instrument_type === "EQ")
      .map((row) => [row.instrument_key, row]));
    return rows
      .filter((row) => ["NSE_FO", "BSE_FO"].includes(row.segment)
        && ["CE", "PE"].includes(String(row.instrument_type).toUpperCase())
        && instrumentExpiryMs(row.expiry, group) > now)
      .filter((row) => {
        const underlying = equityByKey.get(row.underlying_key);
        if (!underlying) return false;
        const underlyingSymbol = String(underlying.trading_symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const underlyingName = String(underlying.name ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const isIndexUnderlying = indexAliases.some((alias) => {
          const aliasSymbol = alias.symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
          const aliasName = alias.name.toUpperCase().replace(/[^A-Z0-9]/g, "");
          return underlyingSymbol === aliasSymbol || underlyingName === aliasName;
        });
        if (isIndexUnderlying) return false;
        if (!normalizedQuery) return true;
        return `${underlying.trading_symbol} ${underlying.name} ${row.trading_symbol} ${row.name}`
          .toLowerCase().includes(normalizedQuery);
      })
      .sort((left, right) => instrumentExpiryMs(left.expiry, group) - instrumentExpiryMs(right.expiry, group))
      .slice(0, 300)
      .map((row) => ({ ...normalizeInstrument(row, "stocks"), underlyingSymbol: equityByKey.get(row.underlying_key)?.trading_symbol ?? "" }));
  }
  if (group === "all") {
    return [
      ...await getInstrumentCatalog("equity"),
      ...await getInstrumentCatalog("commodity"),
    ];
  }
  throw new Error("Unsupported instrument group.");
}

function hasAppAccess(request, response) {
  if (!hasAppSession(request)) {
    sendJson(response, 401, { error: "Sign in to this private workspace first." });
    return false;
  }
  return true;
}

function getLiveTradingReadinessDiagnostics(upstoxConnected = false) {
  const registeredIp = process.env.UPSTOX_REGISTERED_STATIC_IP?.trim() ?? "";
  const runtimeEgressIp = process.env.UPSTOX_EGRESS_STATIC_IP?.trim() ?? "";
  const reasons = [...liveTradingReadiness(process.env, upstoxConnected).reasons];
  if (process.env.UPSTOX_LIVE_TRADING_ENABLED !== "true") {
    reasons.push("UPSTOX_LIVE_TRADING_ENABLED must be true after broker and exchange approval.");
  }
  if (process.env.UPSTOX_ALGO_COMPLIANCE_APPROVED !== "true") {
    reasons.push("UPSTOX_ALGO_COMPLIANCE_APPROVED must be confirmed by the deployment owner.");
  }
  if (!registeredIp || !runtimeEgressIp || registeredIp !== runtimeEgressIp) {
    reasons.push("Registered Upstox IP and runtime egress IP must be present and identical.");
  }
  const requiredWorkerFlags = [
    ["LIVE_TRADING_RECONCILIATION_WORKER_ENABLED", "The live reconciliation worker must be enabled."],
    ["LIVE_TRADING_STRATEGY_CYCLE_ENABLED", "The live strategy cycle must be enabled for autonomous entries."],
    ["LIVE_TRADING_EXIT_CYCLE_ENABLED", "The protective exit cycle must be enabled."],
    ["LIVE_TRADING_ORDER_EXECUTION_ENABLED", "The server-side live order execution flag must be enabled."],
  ];
  for (const [flag, reason] of requiredWorkerFlags) {
    if (process.env[flag] !== "true") reasons.push(reason);
  }
  return {
    ready: reasons.length === 0,
    reasons,
    checks: {
      upstoxConnected,
      liveTradingEnabled: process.env.LIVE_TRADING_ENABLED === "true",
      serverWorkerValidated: process.env.LIVE_TRADING_SERVER_WORKER_READY === "true",
      automationEnabled: process.env.LIVE_TRADING_AUTOMATION_ENABLED === "true",
      upstoxLiveTradingEnabled: process.env.UPSTOX_LIVE_TRADING_ENABLED === "true",
      algoComplianceApproved: process.env.UPSTOX_ALGO_COMPLIANCE_APPROVED === "true",
      staticIpVerified: process.env.UPSTOX_STATIC_IP_VERIFIED === "true",
      staticIpMatches: Boolean(registeredIp && runtimeEgressIp && registeredIp === runtimeEgressIp),
      reconciliationWorkerEnabled: process.env.LIVE_TRADING_RECONCILIATION_WORKER_ENABLED === "true",
      strategyCycleEnabled: process.env.LIVE_TRADING_STRATEGY_CYCLE_ENABLED === "true",
      exitCycleEnabled: process.env.LIVE_TRADING_EXIT_CYCLE_ENABLED === "true",
      orderExecutionEnabled: process.env.LIVE_TRADING_ORDER_EXECUTION_ENABLED === "true",
    },
  };
}

function upstoxLiveTradingIsApproved(upstoxConnected = false) {
  return getLiveTradingReadinessDiagnostics(upstoxConnected).ready;
}

function sessionBrokerSettingsId(session) {
  const sessionKey = `${session.uid}:${session.signedInAt ?? 0}:${session.expiresAt ?? 0}`;
  return createHash("sha256").update(sessionKey).digest("hex");
}

async function upstoxJson(path, token, options = {}) {
  const response = await fetch(`https://api.upstox.com${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const providerDetail = sanitizeShortString(
      result?.errors?.[0]?.message ?? result?.message ?? "",
      200,
    );
    const message = response.status === 401
      ? "Upstox session expired. Connect Upstox again."
      : providerDetail || `Upstox API request failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return result;
}

function createPendingOAuthAttempt(session, redirectUri) {
  const secret = signingSecret();
  if (!secret) throw new Error("Application session signing is not configured.");
  const now = Date.now();
  const nonce = randomBytes(32).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    session: {
      uid: session.uid,
      email: session.email ?? null,
      displayName: session.displayName ?? null,
      role: session.role,
      phoneNumber: session.phoneNumber ?? null,
    },
    nonceHash: createHash("sha256").update(nonce).digest("hex"),
    redirectUri,
    createdAt: now,
    expiresAt: now + oauthStateTtlMs,
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`upstox-oauth:${payload}`).digest("base64url");
  return { state: `${payload}.${signature}`, nonce };
}

function consumePendingOAuthAttempt(state, nonceCookieValue) {
  const secret = signingSecret();
  if (!secret || typeof state !== "string" || !state || typeof nonceCookieValue !== "string" || !nonceCookieValue) return null;
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra) return null;
  const expected = createHmac("sha256", secret).update(`upstox-oauth:${payload}`).digest("base64url");
  if (!safeEqual(signature, expected)) return null;
  try {
    const entry = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!entry || !entry.session || typeof entry.session.uid !== "string" || !entry.session.uid
      || !["admin", "user"].includes(entry.session.role)
      || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= Date.now()
      || typeof entry.nonceHash !== "string" || !entry.nonceHash) return null;
    const providedHash = createHash("sha256").update(nonceCookieValue).digest("hex");
    if (!safeEqual(providedHash, entry.nonceHash)) return null;
    return entry;
  } catch {
    return null;
  }
}

function escapeHtmlText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendOAuthCallbackHtml(response, status, { ok, error = "", fallbackUrl = "/" }) {
  const payload = JSON.stringify(
    ok
      ? { type: "UPSTOX_OAUTH_SUCCESS" }
      : { type: "UPSTOX_OAUTH_ERROR", error: sanitizeShortString(error, 260) || "Upstox authorization failed." },
  ).replace(/</g, "\\u003c");
  const safeFallback = JSON.stringify(fallbackUrl).replace(/</g, "\\u003c");
  const heading = ok ? "Upstox connected" : "Upstox sign-in did not complete";
  const detail = ok
    ? "You can close this window and return to Chayas."
    : escapeHtmlText(sanitizeShortString(error, 260) || "Authorization failed. Close this window and try again.");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtmlText(heading)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b101b; color: #e8eefc; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #131b2c; border: 1px solid #263350; border-radius: 14px; padding: 24px; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; color: #9db0d1; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtmlText(heading)}</h1>
    <p>${detail}</p>
  </div>
  <script>
    (function () {
      var payload = ${payload};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, window.location.origin);
          window.close();
          return;
        }
      } catch (e) {}
      if (${ok ? "true" : "false"}) {
        window.location.replace(${safeFallback});
      }
    })();
  </script>
</body>
</html>`;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(html);
}

function setCookie(response, name, value, maxAge, request = null, path = "/") {
  const existing = response.getHeader("Set-Cookie");
  const cookies = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  const secure = request ? isSecureRequest(request) : production;
  response.setHeader("Set-Cookie", [...cookies, `${name}=${encodeURIComponent(value)}; ${cookieOptions(maxAge, secure, path)}`]);
}

function clearCookie(response, name, request = null, path = "/") {
  setCookie(response, name, "", 0, request, path);
}

function sendToClient(client, value) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value));
}

function subscribeRequest(keys, method = "sub") {
  return Buffer.from(JSON.stringify({
    guid: randomUUID(),
    method,
    data: { mode: "full", instrumentKeys: keys },
  }));
}

const marketStreamManager = createMarketStreamManager({
  WebSocket,
  subscribeRequest,
  decodeMessage(data) {
    const decoded = feedResponseType.decode(data);
    return feedResponseType.toObject(decoded, { longs: String, enums: String });
  },
});

const portfolioStreamManager = createPortfolioStreamManager({
  WebSocket,
  onUpdate(uid, update) {
    const record = {
      ...update,
      userUid: uid,
      receivedAt: Date.now(),
    };
    orderUpdates.unshift(record);
    if (orderUpdates.length > maxOrderUpdates) orderUpdates.length = maxOrderUpdates;
  },
});

async function getAuthorizedKeys(keys) {
  const rows = await fetchInstrumentMaster();
  const validKeys = new Set(rows.map((item) => item.instrument_key));
  for (const key of fallbackIndexByKey.keys()) validKeys.add(key);
  return keys.filter((key) => typeof key === "string" && validKeys.has(key));
}

async function getAuthorizedInstruments(keys) {
  const rows = await fetchInstrumentMaster();
  const byKey = new Map();
  for (const row of rows) {
    if (row.instrument_key && !byKey.has(row.instrument_key)) {
      byKey.set(row.instrument_key, row);
    }
  }
  for (const [key, item] of fallbackIndexByKey) {
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return keys
    .filter((key) => typeof key === "string" && byKey.has(key))
    .map((key) => byKey.get(key));
}

function normalizeUpstoxInstrumentKey(value) {
  return typeof value === "string" ? value.trim().replace(/:/g, "|") : "";
}

function matchRequestedInstrumentKey(requestedByKey, responseKey, quote) {
  for (const candidate of [quote?.instrument_key, quote?.instrument_token, responseKey]) {
    const normalized = normalizeUpstoxInstrumentKey(candidate);
    if (normalized && requestedByKey.has(normalized)) return requestedByKey.get(normalized);
  }
  return null;
}

function parseQuote(instrumentKey, data) {
  const lastPrice = Number(data.last_price);
  if (!Number.isFinite(lastPrice)) return null;
  const rawTradeTime = data.last_trade_time ?? data.last_trade_time_ms;
  const numericTradeTime = Number(rawTradeTime);
  const parsedTradeTime = Number.isFinite(numericTradeTime) && numericTradeTime > 0
    ? (numericTradeTime < 1e12 ? numericTradeTime * 1000 : numericTradeTime)
    : Date.parse(String(rawTradeTime ?? ""));
  return {
    instrumentKey,
    lastPrice,
    previousClose: Number.isFinite(Number(data.prev_close_price)) ? Number(data.prev_close_price) : null,
    netChange: Number.isFinite(Number(data.net_change)) ? Number(data.net_change) : null,
    volume: Number.isFinite(Number(data.volume)) ? Number(data.volume) : null,
    openInterest: Number.isFinite(Number(data.oi)) ? Number(data.oi) : null,
    previousOpenInterest: Number.isFinite(Number(data.previous_oi ?? data.prev_oi)) ? Number(data.previous_oi ?? data.prev_oi) : null,
    high: Number.isFinite(Number(data.ohlc?.high)) ? Number(data.ohlc.high) : null,
    low: Number.isFinite(Number(data.ohlc?.low)) ? Number(data.ohlc.low) : null,
    lastTradeTime: Number.isFinite(parsedTradeTime) ? parsedTradeTime : null,
    receivedAt: Date.now(),
  };
}

function restorePersistedModelState(state) {
  if (state && Array.isArray(state.firstLayer) && state.firstLayer.length === 32
    && state.firstLayer.every((value) => Number.isFinite(value))) {
    return {
      ...state,
      firstLayer: Array.from({ length: 8 }, (_, index) => state.firstLayer.slice(index * 4, index * 4 + 4)),
    };
  }
  return state;
}

function predictPersistedModelSnapshot(state, instrumentKey, now = Date.now()) {
  const restored = restorePersistedModelState(state);
  if (!isSavedModelState(restored, instrumentKey) || restored.labeledSamples < 100) return null;
  const sample = restored.sampleHistory.at(-1);
  if (!sample || sample.time > now || now - sample.time > 60_000) return null;
  const sigmoid = (value) => 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, value))));
  const hidden = restored.firstLayer.map((weights, index) =>
    Math.tanh(weights.reduce((sum, weight, featureIndex) =>
      sum + weight * sample.features[featureIndex], restored.firstBias[index])));
  const neuralUpProbability = sigmoid(hidden.reduce((sum, value, index) =>
    sum + value * restored.outputLayer[index], restored.outputBias));
  const logisticUpProbability = sigmoid(sample.features.reduce((sum, value, index) =>
    sum + value * restored.logisticWeights[index], restored.logisticBias));
  if (!Number.isFinite(neuralUpProbability) || !Number.isFinite(logisticUpProbability)) return null;
  return {
    labeledSamples: restored.labeledSamples,
    neuralUpProbability,
    logisticUpProbability,
    sampleAt: sample.time,
  };
}

async function serveApi(request, response, url) {
  if (url.pathname === "/api/strategy/rank" && request.method === "POST") {
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in before ranking option candidates." });
    const body = await readJsonBody(request, 32 * 1024);
    const group = body?.group;
    const keys = Array.isArray(body?.instrumentKeys)
      ? [...new Set(body.instrumentKeys.filter((key) => typeof key === "string").map((key) => key.trim()).filter(Boolean))]
      : [];
    if (!["stocks", "commodity"].includes(group) || keys.length === 0 || keys.length > 400) {
      return sendJson(response, 400, { error: "Provide a stock or commodity group and between 1 and 400 instrument keys." });
    }
    const rows = await getAuthorizedInstruments(keys);
    if (rows.length !== keys.length) {
      return sendJson(response, 400, { error: "One or more candidate instruments are not in the current Upstox instrument master." });
    }
    const token = resolveSessionUpstoxToken(request, response, session);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox to rank options using provider OI and volume." });
    const allowedRows = rows.filter((row) => {
      const segment = String(row.segment ?? "").toUpperCase();
      const type = String(row.instrument_type ?? "").toUpperCase();
      return ["CE", "PE"].includes(type)
        && (group === "commodity" ? segment === "MCX_FO" : ["NSE_FO", "BSE_FO"].includes(segment));
    });
    const instruments = allowedRows.map((row) => normalizeInstrument(row, group));
    const quotes = {};
    try {
      for (let offset = 0; offset < allowedRows.length; offset += 100) {
        const batch = allowedRows.slice(offset, offset + 100).map((row) => row.instrument_key);
        if (!batch.length) continue;
        const query = new URLSearchParams({ instrument_key: batch.join(",") });
        const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
        const requestedByKey = new Map(batch.map((key) => [key.replace(/:/g, "|"), key]));
        for (const [responseKey, value] of Object.entries(result?.data ?? {})) {
          const matched = matchRequestedInstrumentKey(requestedByKey, responseKey, value);
          if (!matched) continue;
          const parsed = parseQuote(matched, value);
          if (parsed) quotes[matched] = parsed;
        }
      }
    } catch (error) {
      return sendJson(response, 502, { error: error.message || "Could not retrieve provider option quotes for ranking." });
    }
    const ranked = rankOptionCandidates(instruments, quotes, group, 10);
    return sendJson(response, 200, {
      quotes,
      candidateKeys: ranked.map((item) => item.instrumentKey),
      rankings: ranked,
      source: "Upstox provider OI and volume · backend ranked",
      evaluatedAt: Date.now(),
    });
  }

  if (url.pathname === "/api/strategy/evaluate" && request.method === "POST") {
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in before evaluating a strategy." });
    const body = await readJsonBody(request, 48 * 1024);
    const group = body?.group;
    const side = body?.side;
    const instrumentKey = typeof body?.instrumentKey === "string" ? body.instrumentKey.trim() : "";
    const candleKey = typeof body?.candleKey === "string" ? body.candleKey.trim() : "";
    if (!["equity", "stocks", "commodity"].includes(group) || !["LONG", "SHORT"].includes(side)
      || !instrumentKey || !candleKey) {
      return sendJson(response, 400, { error: "A valid market group, direction, option instrument and candle instrument are required." });
    }
    const requiredKeys = [...new Set([instrumentKey, candleKey])];
    const authorizedRows = await getAuthorizedInstruments(requiredKeys);
    if (authorizedRows.length !== requiredKeys.length) {
      return sendJson(response, 400, { error: "The strategy instruments are not present in the current Upstox instrument master." });
    }
    const optionRow = authorizedRows.find((row) => row.instrument_key === instrumentKey);
    const segment = String(optionRow?.segment ?? "").toUpperCase();
    const optionType = String(optionRow?.instrument_type ?? "").toUpperCase();
    const validOptionSegment = group === "commodity"
      ? segment === "MCX_FO"
      : ["NSE_FO", "BSE_FO"].includes(segment);
    if (!validOptionSegment || !["CE", "PE"].includes(optionType)) {
      return sendJson(response, 400, { error: "The selected contract is not an eligible option for this market group." });
    }
    const token = resolveSessionUpstoxToken(request, response, session);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox to verify live option quote data." });
    const verifiedQuotes = {};
    try {
      const query = new URLSearchParams({ instrument_key: requiredKeys.join(",") });
      const upstream = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
      const requestedByKey = new Map(requiredKeys.map((key) => [key.replace(/:/g, "|"), key]));
      for (const [responseKey, value] of Object.entries(upstream?.data ?? {})) {
        const matched = matchRequestedInstrumentKey(requestedByKey, responseKey, value);
        if (!matched) continue;
        const parsed = parseQuote(matched, value);
        if (parsed) verifiedQuotes[matched] = parsed;
      }
    } catch (error) {
      return sendJson(response, 502, { error: error.message || "Could not verify live option/underlying quotes with Upstox." });
    }
    const quote = verifiedQuotes[instrumentKey] ?? null;
    const underlyingQuote = verifiedQuotes[candleKey] ?? null;
    const underlyingPrice = candleKey === instrumentKey ? quote?.lastPrice : underlyingQuote?.lastPrice;
    const toDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
    const intradayCache = candleCache.get(`${candleKey}:5m:${toDate}`);
    const dailyCache = candleCache.get(`${candleKey}:1D:${toDate}`);
    const intradayFresh = Boolean(intradayCache?.expiresAt > Date.now() && Array.isArray(intradayCache.payload?.candles));
    const dailyFresh = Boolean(dailyCache?.expiresAt > Date.now() && Array.isArray(dailyCache.payload?.candles));
    const paperDoc = await firestore().collection("paperTrading").doc(session.uid).get().catch(() => null);
    const paperStateAvailable = paperDoc !== null;
    const saved = paperDoc?.exists ? paperDoc.data() ?? {} : {};
    const indexPositions = Array.isArray(saved.positions) ? saved.positions.filter((p) => p?.mode === "PAPER") : [];
    const marketPositions = Array.isArray(saved.marketPositions) ? saved.marketPositions : [];
    const deployedIndex = indexPositions.reduce((sum, p) => sum + (Number(p.entry) || 0) * (Number(p.quantity) || 0), 0);
    const deployedMarket = marketPositions.reduce((sum, p) => sum + (Number(p.entry) || 0) * (Number(p.quantity) || 0) * (p.group === "commodity" ? 0.2 : 1), 0);
    const realizedPnl = (Number(saved.realizedPnl) || 0) + (Number(saved.marketRealizedPnl) || 0);
    const availableCapital = paperStateAvailable
      ? Math.max(0, 500_000 + realizedPnl - deployedIndex - deployedMarket)
      : 0;
    const openRisk = [...indexPositions, ...marketPositions].reduce((sum, p) => sum + Math.max(0, Number(p.risk) || 0), 0);
    const realizedLoss = Math.max(0, Number(saved.realizedLoss) || 0, -(Number(saved.marketRealizedPnl) || 0));
    const dailyLossUsed = paperStateAvailable ? realizedLoss + openRisk : 15_000;
    const quantity = body.quantity;
    const entryPrice = body.entryPrice;
    const lotSize = Math.max(1, Math.floor(Number(optionRow.lot_size) || 1));
    const entryMatchesQuote = Number.isFinite(entryPrice) && entryPrice > 0 && Number.isFinite(quote?.lastPrice) && quote.lastPrice > 0
      && Math.abs(entryPrice - quote.lastPrice) / quote.lastPrice <= 0.01;
    let proposedRisk = Number.NaN;
    let quantityWithinLimits = false;
    if (entryMatchesQuote && Number.isSafeInteger(quantity) && quantity >= lotSize && quantity % lotSize === 0) {
      if (group === "equity") {
        const stretch = Number.isFinite(body.stretchPotential) ? Math.max(0, Math.min(1, body.stretchPotential)) : 0;
        const roundTick = (value) => Math.max(0.05, Math.round(value * 20) / 20);
        let riskPerUnit = roundTick(Math.max(2, entryPrice * (stretch >= 0.65 ? 0.12 : 0.10)));
        const minRiskPerUnit = roundTick(Math.max(1.5, entryPrice * 0.08));
        const allowedRisk = Math.min(5_000, Math.max(0, 15_000 - dailyLossUsed));
        if (riskPerUnit * lotSize > allowedRisk) riskPerUnit = Math.max(minRiskPerUnit, roundTick(allowedRisk / lotSize));
        const maxLotsByRisk = Math.floor(allowedRisk / (riskPerUnit * lotSize));
        const maxLotsByCapital = Math.floor(availableCapital / (entryPrice * lotSize));
        const maxQuantity = Math.min(maxLotsByRisk, maxLotsByCapital) * lotSize;
        const stop = roundTick(Math.max(0.5, entryPrice - riskPerUnit));
        const actualRiskPerUnit = roundTick(entryPrice - stop);
        proposedRisk = actualRiskPerUnit * quantity;
        quantityWithinLimits = quantity <= maxQuantity && actualRiskPerUnit > 0;
      } else {
        const candles = intradayFresh ? intradayCache.payload.candles : [];
        const recent = Array.isArray(candles) ? candles.slice(-15) : [];
        const ranges = recent.map((item) => Number(item.high) - Number(item.low)).filter((value) => Number.isFinite(value) && value > 0);
        const atr = ranges.length ? ranges.reduce((sum, value) => sum + value, 0) / ranges.length : quote.lastPrice * 0.004;
        const stopDistance = Math.max(atr * 1.5, quote.lastPrice * 0.002);
        const riskBudget = Math.min(5_000, availableCapital * 0.01, Math.max(0, 15_000 - dailyLossUsed));
        const capitalBudget = Math.min(availableCapital * 0.2, 50_000);
        const riskQuantity = Math.floor(riskBudget / stopDistance / lotSize) * lotSize;
        const capitalPerUnit = quote.lastPrice * (group === "commodity" ? 0.2 : 1);
        const capitalQuantity = Math.floor(capitalBudget / capitalPerUnit / lotSize) * lotSize;
        const maxQuantity = Math.min(riskQuantity, capitalQuantity);
        proposedRisk = stopDistance * quantity;
        quantityWithinLimits = quantity <= maxQuantity;
      }
    }
    const modelInstrumentId = createHash("sha256").update(candleKey).digest("hex");
    const modelDocument = await firestore().collection("users").doc(session.uid)
      .collection("models").doc(modelInstrumentId).get().catch(() => null);
    const savedModelState = modelDocument?.exists ? modelDocument.get("state") : null;
    const model = predictPersistedModelSnapshot(savedModelState, candleKey);
    const result = evaluateStrategyGates({
      group,
      side,
      quote,
      underlyingQuote: candleKey === instrumentKey ? quote : underlyingQuote,
      underlyingPrice,
      candles: intradayFresh ? intradayCache.payload.candles : [],
      dailyCandles: dailyFresh ? dailyCache.payload.candles : [],
      model,
      risk: {
        availableCapital,
        proposedRisk,
        dailyLossUsed,
      },
    });
    const riskGate = result.gates.find((item) => item.name === "PAPER_RISK");
    if (riskGate && !quantityWithinLimits) {
      riskGate.pass = false;
      riskGate.reason = "Requested paper quantity exceeds the server-calculated capital or per-trade risk limit.";
      if (!result.reasons.includes(riskGate.reason)) result.reasons.push(riskGate.reason);
      result.qualified = false;
    }
    return sendJson(response, 200, {
      ...result,
      dataAvailability: {
        optionQuote: Boolean(quote),
        underlyingQuote: candleKey === instrumentKey || Boolean(underlyingQuote),
        intradayCandles: intradayFresh,
        persistedModel: Boolean(model),
        dailyCandles: dailyFresh,
      },
    });
  }

  if (url.pathname === "/api/ml/predict" && request.method === "POST") {
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to access experimental model forecasts." });
    const body = await readJsonBody(request, 250_000);
    if (!body || typeof body !== "object") return sendJson(response, 400, { error: "A forecast request body is required." });
    const result = buildHybridBaselineForecast(body);
    return sendJson(response, result.status === "unavailable" ? 422 : 200, result);
  }

  if (url.pathname === "/api/health" && request.method === "GET") {
    return sendJson(response, 200, { ok: true, service: "chayas" });
  }

  if (url.pathname === "/api/paper-trading/state" && (request.method === "GET" || request.method === "PUT")) {
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to access your paper-trading history." });
    const ref = firestore().collection("paperTrading").doc(session.uid);
    const currentDay = indiaDateKey();
    if (request.method === "GET") {
      const snapshot = await ref.get();
      if (!snapshot.exists) {
        return sendJson(response, 200, {
          state: null,
          sessionDate: currentDay,
        });
      }
      const saved = snapshot.data() ?? {};
      let state = {
        positions: Array.isArray(saved.positions) ? saved.positions : [],
        closedTrades: Array.isArray(saved.closedTrades) ? saved.closedTrades : [],
        marketPositions: Array.isArray(saved.marketPositions) ? saved.marketPositions : [],
        marketClosedTrades: Array.isArray(saved.marketClosedTrades) ? saved.marketClosedTrades : [],
        marketRealizedPnl: Number.isFinite(saved.marketRealizedPnl) ? saved.marketRealizedPnl : (Array.isArray(saved.marketClosedTrades) ? saved.marketClosedTrades.reduce((sum, trade) => sum + (Number(trade.pnl) || 0), 0) : 0),
        realizedPnl: Number.isFinite(saved.realizedPnl) ? saved.realizedPnl : 0,
        realizedLoss: Number.isFinite(saved.realizedLoss) ? saved.realizedLoss : 0,
        clientSavedAt: Number.isFinite(saved.clientSavedAt) ? saved.clientSavedAt : 0,
      };
      const isNewTradingDay = typeof saved.sessionDate === "string" && saved.sessionDate !== currentDay;
      const expiredMarketCloses = state.marketPositions
        .filter((position) => !position?.expiry || !Number.isFinite(instrumentExpiryMs(position.expiry, position.group)) || instrumentExpiryMs(position.expiry, position.group) <= Date.now())
        .map((position) => {
          // Use the last recorded mark; do not invent an exchange settlement price.
          const exitPrice = Number.isFinite(position.currentPrice) && position.currentPrice > 0 ? position.currentPrice : position.entry;
          const direction = position.side === "SHORT" ? -1 : 1;
          const pnl = Number(((exitPrice - position.entry) * position.quantity * direction).toFixed(2));
          return { ...position, currentPrice: exitPrice, exitPrice, pnl, exitReason: "EXPIRED_CONTRACT", closedAt: Date.now() };
        });
      if (isNewTradingDay || expiredMarketCloses.length > 0) {
        const closedAt = Date.now();
        const dailyIndexCloses = isNewTradingDay ? state.positions.filter((position) => position?.mode === "PAPER").map((position) => {
          const exitPrice = Number.isFinite(position.currentPrice) ? position.currentPrice : position.entry;
          const pnl = Number(((exitPrice - position.entry) * position.quantity).toFixed(2));
          const riskPerUnit = Number(position.riskPerUnit) || 0;
          return {
            id: position.id,
            underlyingKey: position.underlyingKey,
            underlyingSymbol: position.underlyingSymbol,
            tradingSymbol: position.tradingSymbol,
            optionType: position.optionType,
            quantity: position.quantity,
            entry: position.entry,
            exitPrice,
            pnl,
            achievedR: riskPerUnit > 0 ? Number((pnl / (riskPerUnit * position.quantity)).toFixed(2)) : 0,
            targetR: position.targetR,
            enhanced: position.enhanced,
            mode: "PAPER",
            exitReason: "DAILY_SESSION_CLOSE",
            openedAt: position.openedAt,
            closedAt,
            modelContext: position.modelContext,
            modelReview: position.modelReview ?? "UNREVIEWED",
          };
        }) : [];
        const expiredIds = new Set(expiredMarketCloses.map((trade) => trade.id));
        const dailyMarketCloses = isNewTradingDay ? state.marketPositions
          .filter((position) => position?.mode !== "LIVE_UPSTOX" && !expiredIds.has(position.id))
          .map((position) => {
            const exitPrice = Number.isFinite(position.currentPrice) ? position.currentPrice : position.entry;
            const direction = position.side === "SHORT" ? -1 : 1;
            const pnl = Number(((exitPrice - position.entry) * position.quantity * direction).toFixed(2));
            return { ...position, currentPrice: exitPrice, exitPrice, pnl, exitReason: "DAILY_SESSION_CLOSE", closedAt };
          }) : [];
        state = {
          positions: isNewTradingDay ? state.positions.filter((position) => position?.mode !== "PAPER") : state.positions,
          closedTrades: [...dailyIndexCloses, ...state.closedTrades].slice(0, 500),
          marketPositions: state.marketPositions.filter((position) =>
            position?.mode === "LIVE_UPSTOX"
            || (!expiredIds.has(position.id) && !isNewTradingDay)),
          marketClosedTrades: [...expiredMarketCloses, ...dailyMarketCloses, ...state.marketClosedTrades].slice(0, 500),
          marketRealizedPnl: Number((state.marketRealizedPnl + [...expiredMarketCloses, ...dailyMarketCloses].reduce((sum, trade) => sum + trade.pnl, 0)).toFixed(2)),
          realizedPnl: Number((state.realizedPnl + dailyIndexCloses.reduce((sum, trade) => sum + trade.pnl, 0)).toFixed(2)),
          realizedLoss: isNewTradingDay ? 0 : state.realizedLoss,
          clientSavedAt: Date.now(),
        };
        await ref.set({ ...state, sessionDate: currentDay, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      return sendJson(response, 200, { state, sessionDate: currentDay });
    }
    const body = await readJsonBody(request, 900_000);
    if (!body || body.sessionDate !== currentDay) {
      return sendJson(response, 409, { error: "Paper-trading state belongs to a different IST trading day. Refresh and retry." });
    }
    const existingSnapshot = await ref.get();
    const existingState = existingSnapshot.exists ? existingSnapshot.data() : null;
    if (existingState?.sessionDate && existingState.sessionDate !== currentDay) {
      return sendJson(response, 409, { error: "The previous IST paper session needs its midnight close before this wallet can be saved. Reload the wallet to apply rollover." });
    }
    const boundedArray = (value, limit) => Array.isArray(value) ? value.slice(0, limit) : [];
    const positions = boundedArray(body.positions, 200).filter((position) => position && position.mode === "PAPER");
    const closedTrades = boundedArray(body.closedTrades, 500);
    const marketPositions = boundedArray(body.marketPositions, 200).filter((position) => position && position.mode !== "LIVE_UPSTOX");
    const marketClosedTrades = boundedArray(body.marketClosedTrades, 500);
    const state = {
      positions,
      closedTrades,
      marketPositions,
      marketClosedTrades,
      marketRealizedPnl: Number.isFinite(body.marketRealizedPnl) ? body.marketRealizedPnl : (Number(existingState?.marketRealizedPnl) || 0),
      realizedPnl: Number.isFinite(body.realizedPnl) ? body.realizedPnl : 0,
      realizedLoss: Number.isFinite(body.realizedLoss) ? body.realizedLoss : 0,
      clientSavedAt: Number.isFinite(body.clientSavedAt) ? body.clientSavedAt : Date.now(),
      sessionDate: currentDay,
      updatedAt: FieldValue.serverTimestamp(),
    };
    await ref.set(state, { merge: true });
    return sendJson(response, 200, { saved: true, sessionDate: currentDay });
  }
  if (url.pathname === "/api/config" && request.method === "GET") {
    const cfg = getEffectiveFirebaseConfig();
    const firebaseConfig = {
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      appId: cfg.appId,
      messagingSenderId: cfg.messagingSenderId,
      firestoreDatabaseId: cfg.firestoreDatabaseId,
    };
    const ready = ["apiKey", "authDomain", "projectId", "appId"]
      .every((key) => typeof firebaseConfig[key] === "string" && firebaseConfig[key].length > 0);
    return sendJson(response, 200, { firebaseConfig: ready ? firebaseConfig : null });
  }
  if (url.pathname === "/api/auth/register" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === "string" ? body.idToken.trim() : "";
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch (error) {
      if (error.status === 401 || error.status === 400) {
        recordLoginFailure(request);
        return sendJson(response, error.status, { error: error.message });
      }
      throw error;
    }
    if (decoded.email_verified !== true || typeof decoded.email !== "string" || !decoded.email.trim()) {
      return sendJson(response, 403, { error: "Sign in with a verified Google account to request access." });
    }
    const email = decoded.email.trim().toLowerCase();
    const displayName = sanitizeShortString(
      typeof body.name === "string" && body.name.trim() ? body.name : decoded.name || email.split("@")[0] || "User",
      120,
    ) || "User";
    const cfg = getEffectiveFirebaseConfig();
    const existing = await fsGetDoc(cfg, idToken, `appUsers/${decoded.uid}`);
    if (existing) {
      if (existing.status === "approved") {
        return sendJson(response, 200, {
          registered: true,
          status: "approved",
          message: "Your Google account is already approved. Switch to Sign in and continue with Google.",
        });
      }
      if (existing.status === "denied") {
        return sendJson(response, 403, {
          status: "denied",
          error: "Your access request was declined by the Admin. Contact the administrator for assistance.",
        });
      }
      return sendJson(response, 200, {
        registered: true,
        status: "pending",
        message: "Login request sent to Admin. You will be able to login using Google once the Admin approves your request.",
      });
    }
    await fsCommitWrite(
      cfg,
      idToken,
      `appUsers/${decoded.uid}`,
      {
        uid: decoded.uid,
        displayName,
        email,
        role: "user",
        status: "pending",
      },
      {
        serverTimestampFields: ["createdAt", "updatedAt"],
        preconditionExists: false,
      },
    );
    loginAttempts.delete(clientIp(request));
    return sendJson(response, 200, {
      registered: true,
      status: "pending",
      message: "Login request sent to Admin. You will be able to login using Google once the Admin approves your request.",
    });
  }
  if (url.pathname === "/api/auth/session" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === "string" ? body.idToken.trim() : "";
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch (error) {
      if (error.status === 401 || error.status === 400) {
        recordLoginFailure(request);
        return sendJson(response, error.status, { error: error.message });
      }
      throw error;
    }
    if (typeof decoded.uid !== "string" || !decoded.uid
      || !Number.isFinite(decoded.exp) || !Number.isFinite(decoded.auth_time)) {
      return sendJson(response, 401, { error: "The Google sign-in token is incomplete or expired." });
    }
    if (decoded.email_verified !== true || typeof decoded.email !== "string") {
      return sendJson(response, 403, { error: "A verified Google email account is required to sign in." });
    }
    const cfg = getEffectiveFirebaseConfig();
    const record = await fsGetDoc(cfg, idToken, `appUsers/${decoded.uid}`);
    if (!record) {
      if (isAdminIdentity(decoded)) {
        return sendJson(response, 403, {
          code: "admin-code-required",
          error: "Administrator sign-in uses the Admin tab with your 6-digit Admin code.",
        });
      }
      return sendJson(response, 403, {
        code: "not-registered",
        error: "Your Google account is not registered yet. Click Register with Google to send a login request to the Admin.",
      });
    }
    if (record.status === "pending") {
      return sendJson(response, 403, {
        code: "pending",
        error: "Login request sent to Admin. You will be able to login using Google once the Admin approves your request.",
      });
    }
    if (record.status === "denied") {
      return sendJson(response, 403, {
        code: "denied",
        error: "Your access request was declined by the Admin.",
      });
    }
    if (record.status !== "approved") {
      return sendJson(response, 403, {
        code: "pending",
        error: "Your account is awaiting Admin approval before you can sign in.",
      });
    }
    loginAttempts.delete(clientIp(request));
    const identity = clientIdentity(decoded, { record, role: "user", pinConfigured: false });
    const expiresAt = sessionExpiry(Date.now(), decoded.auth_time, decoded.exp);
    const maxAge = Math.floor((expiresAt - Date.now()) / 1000);
    if (maxAge <= 0) return sendJson(response, 401, { error: "The sign-in token has expired. Sign in again." });
    setCookie(response, appCookie, appSessionValue(decoded.uid, expiresAt, identity), maxAge, request);
    const sessionCandidate = { uid: decoded.uid, ...identity, expiresAt };
    const existingAutoToken = resolveSessionUpstoxToken(request, response, sessionCandidate);
    let upstoxAccessRequest = null;
    if (!existingAutoToken && canUseUpstoxAccessRequest(sessionCandidate)
      && process.env.UPSTOX_CLIENT_ID && process.env.UPSTOX_CLIENT_SECRET) {
      upstoxAccessRequest = await initiateUpstoxAccessRequest(sessionCandidate, request, { force: false });
    }
    return sendJson(response, 200, {
      authenticated: true,
      uid: decoded.uid,
      ...identity,
      expiresAt,
      upstoxConnected: Boolean(existingAutoToken),
      ...(upstoxAccessRequest ? { upstoxAccessRequest } : {}),
    });
  }
  if (url.pathname === "/api/auth/admin/login" && request.method === "POST") {
    const notReady = appNotReadyReason();
    if (notReady) return sendJson(response, 503, { error: notReady });
    if (!checkLoginThrottle(request, response)) return;
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === "string" ? body.idToken.trim() : "";
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const setupCode = body.setupCode === true;
    if (!/^\d{6}$/.test(code)) {
      return sendJson(response, 400, { error: "Enter a 6-digit numeric Admin access code." });
    }
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch (error) {
      if (error.status === 401 || error.status === 400) {
        recordLoginFailure(request);
        return sendJson(response, error.status, { error: error.message });
      }
      throw error;
    }
    if (typeof decoded.uid !== "string" || !decoded.uid
      || !Number.isFinite(decoded.exp) || !Number.isFinite(decoded.auth_time)
      || decoded.email_verified !== true || typeof decoded.email !== "string") {
      return sendJson(response, 401, { error: "A verified Google administrator sign-in is required." });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const googleAuthAgeSec = nowSec - decoded.auth_time;
    if (googleAuthAgeSec > 120 || googleAuthAgeSec < -60) {
      recordLoginFailure(request);
      return sendJson(response, 401, {
        code: "reauth-required",
        error: "Admin login requires fresh Google authentication. Please authenticate with Google again.",
      });
    }
    const cfg = getEffectiveFirebaseConfig();
    const authorizedAdmin = await isAuthorizedAdmin(cfg, idToken, decoded);
    if (!authorizedAdmin) {
      recordLoginFailure(request);
      return sendJson(response, 403, { error: "This Google account does not have administrator privileges." });
    }
    const envCode = adminCodeFromEnv();
    const adminEmail = decoded.email.trim().toLowerCase();
    if (envCode) {
      if (!safeEqual(code, envCode)) {
        recordLoginFailure(request);
        return sendJson(response, 401, { error: "The 6-digit Admin code is incorrect." });
      }
    } else {
      const adminConfig = await fsGetDoc(cfg, idToken, "adminConfig/access");
      if (!adminConfig) {
        if (!setupCode) {
          return sendJson(response, 409, {
            setupRequired: true,
            error: "No static 6-digit Admin code is saved in the database yet. Confirm your 6-digit code below to save it in Firestore and sign in as Admin.",
          });
        }
        const salt = randomBytes(16).toString("base64url");
        const hash = await pinDigest(code, salt);
        await fsCommitWrite(
          cfg,
          idToken,
          "adminConfig/access",
          {
            codeSalt: salt,
            codeHash: hash,
            configuredByUid: decoded.uid,
            configuredByEmail: adminEmail,
          },
          {
            serverTimestampFields: ["updatedAt"],
            preconditionExists: false,
          },
        );
      } else if (typeof adminConfig.codeSalt === "string" && typeof adminConfig.codeHash === "string") {
        const candidate = await pinDigest(code, adminConfig.codeSalt);
        if (!safeEqual(candidate, adminConfig.codeHash)) {
          recordLoginFailure(request);
          return sendJson(response, 401, { error: "The 6-digit Admin code is incorrect." });
        }
      } else if (typeof adminConfig.staticCode === "string" && /^\d{6}$/.test(adminConfig.staticCode.trim())) {
        if (!safeEqual(code, adminConfig.staticCode.trim())) {
          recordLoginFailure(request);
          return sendJson(response, 401, { error: "The 6-digit Admin code is incorrect." });
        }
        const salt = randomBytes(16).toString("base64url");
        const hash = await pinDigest(code, salt);
        await fsCommitWrite(
          cfg,
          idToken,
          "adminConfig/access",
          {
            codeSalt: salt,
            codeHash: hash,
            configuredByUid: decoded.uid,
            configuredByEmail: adminEmail,
          },
          {
            serverTimestampFields: ["updatedAt"],
            preconditionExists: true,
          },
        );
      } else {
        if (!setupCode) {
          return sendJson(response, 409, {
            setupRequired: true,
            error: "The database Admin code record needs to be initialized. Confirm a 6-digit Admin code to save it.",
          });
        }
        const salt = randomBytes(16).toString("base64url");
        const hash = await pinDigest(code, salt);
        await fsCommitWrite(
          cfg,
          idToken,
          "adminConfig/access",
          {
            codeSalt: salt,
            codeHash: hash,
            configuredByUid: decoded.uid,
            configuredByEmail: adminEmail,
          },
          {
            serverTimestampFields: ["updatedAt"],
            preconditionExists: true,
          },
        );
      }
    }
    await ensureAdminDocumentsRest(cfg, idToken, decoded);
    loginAttempts.delete(clientIp(request));
    const identity = clientIdentity(decoded, {
      record: { name: decoded.name || "Administrator", email: adminEmail, phoneNumber: isAdminIdentity(decoded) ? ADMIN_PHONE : null },
      role: "admin",
      pinConfigured: true,
    });
    const expiresAt = sessionExpiry(Date.now(), decoded.auth_time, decoded.exp);
    const maxAge = Math.floor((expiresAt - Date.now()) / 1000);
    if (maxAge <= 0) return sendJson(response, 401, { error: "The sign-in token has expired. Sign in again." });
    setCookie(response, appCookie, appSessionValue(decoded.uid, expiresAt, identity), maxAge, request);
    const sessionCandidate = { uid: decoded.uid, ...identity, expiresAt };
    const existingAutoToken = resolveSessionUpstoxToken(request, response, sessionCandidate);
    let upstoxAccessRequest = null;
    if (!existingAutoToken && canUseUpstoxAccessRequest(sessionCandidate)
      && process.env.UPSTOX_CLIENT_ID && process.env.UPSTOX_CLIENT_SECRET) {
      upstoxAccessRequest = await initiateUpstoxAccessRequest(sessionCandidate, request, { force: false });
    }
    return sendJson(response, 200, {
      authenticated: true,
      uid: decoded.uid,
      ...identity,
      role: "admin",
      expiresAt,
      upstoxConnected: Boolean(existingAutoToken),
      ...(upstoxAccessRequest ? { upstoxAccessRequest } : {}),
    });
  }
  if (url.pathname === "/api/auth/admin/code-status" && request.method === "GET") {
    const session = await requireAdmin(request, response);
    if (!session) return;
    return sendJson(response, 200, {
      envOverride: Boolean(adminCodeFromEnv()),
      dbPath: "adminConfig/access",
    });
  }
  if (url.pathname === "/api/auth/admin/code" && request.method === "POST") {
    const session = await requireAdmin(request, response);
    if (!session) return;
    if (adminCodeFromEnv()) {
      return sendJson(response, 409, {
        error: "The static Admin code is overridden by the ADMIN_ACCESS_CODE environment secret.",
      });
    }
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === "string" && body.idToken.trim()
      ? body.idToken.trim()
      : extractBearerToken(request);
    const currentCode = typeof body.currentCode === "string" ? body.currentCode.trim() : "";
    const newCode = typeof body.newCode === "string" ? body.newCode.trim() : "";
    if (!/^\d{6}$/.test(newCode)) {
      return sendJson(response, 400, { error: "Choose a 6-digit numeric Admin code." });
    }
    const decoded = await verifyFirebaseIdToken(idToken);
    if (decoded.uid !== session.uid || decoded.email_verified !== true || typeof decoded.email !== "string") {
      return sendJson(response, 403, { error: "Admin verification failed. Sign in again." });
    }
    const cfg = getEffectiveFirebaseConfig();
    const existingConfig = await fsGetDoc(cfg, idToken, "adminConfig/access");
    if (existingConfig?.codeSalt && existingConfig?.codeHash) {
      if (!/^\d{6}$/.test(currentCode)) {
        return sendJson(response, 400, { error: "Enter your current 6-digit Admin code." });
      }
      const candidate = await pinDigest(currentCode, existingConfig.codeSalt);
      if (!safeEqual(candidate, existingConfig.codeHash)) {
        return sendJson(response, 401, { error: "Current 6-digit Admin code is incorrect." });
      }
    }
    const salt = randomBytes(16).toString("base64url");
    const hash = await pinDigest(newCode, salt);
    await fsCommitWrite(
      cfg,
      idToken,
      "adminConfig/access",
      {
        codeSalt: salt,
        codeHash: hash,
        configuredByUid: decoded.uid,
        configuredByEmail: decoded.email.trim().toLowerCase(),
      },
      {
        serverTimestampFields: ["updatedAt"],
        preconditionExists: Boolean(existingConfig),
      },
    );
    return sendJson(response, 200, { updated: true, source: "firestore" });
  }
  if (
    ["/api/auth/pin/status", "/api/auth/pin/login", "/api/auth/pin", "/api/auth/token/request", "/api/auth/token/verify", "/api/auth/register/email-verify"].includes(url.pathname)
    && request.method === "POST"
  ) {
    return sendJson(response, 410, {
      error: "Phone SMS and user PIN login have been replaced by Google Sign-In and Admin approval.",
    });
  }
  if (url.pathname === "/api/admin/registrations" && request.method === "GET") {
    const session = await requireAdmin(request, response);
    if (!session) return;
    const idToken = extractBearerToken(request);
    if (!idToken) return sendJson(response, 401, { error: "Include a verified Firebase bearer token." });
    const decoded = await verifyFirebaseIdToken(idToken);
    if (decoded.uid !== session.uid) return sendJson(response, 403, { error: "Token mismatch." });
    const cfg = getEffectiveFirebaseConfig();
    const docs = await fsListCollection(cfg, idToken, "appUsers", 100);
    const registrations = docs.map(({ id, data }) => ({
      uid: id,
      name: data.displayName ?? data.name ?? "—",
      email: data.email ?? null,
      role: data.role === "admin" ? "admin" : "user",
      status: data.status ?? "pending",
      createdAtMs: parseFirestoreTimeMs(data.createdAt ?? data.createdAtMs),
      decidedAtMs: parseFirestoreTimeMs(data.decidedAt ?? data.decidedAtMs),
    })).sort((left, right) => right.createdAtMs - left.createdAtMs);
    return sendJson(response, 200, { registrations });
  }
  if (url.pathname === "/api/admin/registrations" && request.method === "POST") {
    const session = await requireAdmin(request, response);
    if (!session) return;
    const body = await readJsonBody(request);
    const idToken = typeof body.idToken === "string" && body.idToken.trim()
      ? body.idToken.trim()
      : extractBearerToken(request);
    if (!idToken) return sendJson(response, 401, { error: "Include a verified Firebase bearer token." });
    const decoded = await verifyFirebaseIdToken(idToken);
    if (decoded.uid !== session.uid) return sendJson(response, 403, { error: "Token mismatch." });
    const uid = typeof body.uid === "string" ? body.uid : "";
    const decision = body.decision;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || !["approve", "deny"].includes(decision)) {
      return sendJson(response, 400, { error: "Provide a valid user and approval decision." });
    }
    const cfg = getEffectiveFirebaseConfig();
    const nextStatus = decision === "approve" ? "approved" : "denied";
    await fsCommitWrite(
      cfg,
      idToken,
      `appUsers/${uid}`,
      {
        status: nextStatus,
        decidedBy: session.uid,
      },
      {
        updateMaskFields: ["status", "decidedBy"],
        serverTimestampFields: ["decidedAt", "updatedAt"],
        preconditionExists: true,
      },
    );
    return sendJson(response, 200, { updated: true, uid, status: nextStatus });
  }
  if (url.pathname === "/api/logout" && request.method === "POST") {
    const uid = getAppSession(request)?.uid;
    clearCookie(response, appCookie, request);
    clearCookie(response, tokenCookie, request);
    if (uid) profileCache.delete(uid);
    for (const client of marketClients) {
      if (uid && client.uid === uid) client.socket.close(1000, "Account signed out");
    }
    if (uid) marketStreamManager.stop(uid);
    return sendJson(response, 200, { authenticated: false });
  }
  if (url.pathname === "/api/status" && request.method === "GET") {
    const cfg = getEffectiveFirebaseConfig();
    const projectId = cfg.projectId || undefined;
    const currentOriginCallbackUrl = `${getEffectiveAppBaseUrl(request)}/api/auth/callback`;
    const upstoxRedirectUri = getUpstoxRedirectUri(request);
    const upstoxPostbackUrl = getPostbackUrl(request, upstoxRedirectUri);
    const upstoxNotifierUrl = getNotifierUrl(request);
    const upstoxOAuthConfigured = getOAuthError(request) === null;
    const upstoxConfigured = upstoxOAuthConfigured;
    const notReady = appNotReadyReason();
    if (notReady) {
      return sendJson(response, 200, {
        appReady: false,
        error: notReady,
        authenticated: false,
        projectId,
        upstoxConfigured,
        upstoxOAuthConfigured,
        upstoxRedirectUri,
        currentOriginCallbackUrl,
        upstoxPostbackUrl,
        upstoxNotifierUrl,
      });
    }
    const session = getAppSession(request);
    if (!session) {
      return sendJson(response, 200, {
        appReady: true,
        authenticated: false,
        projectId,
        upstoxConfigured,
        upstoxOAuthConfigured,
        upstoxRedirectUri,
        currentOriginCallbackUrl,
        upstoxPostbackUrl,
        upstoxNotifierUrl,
      });
    }
    const token = await resolveSessionUpstoxTokenAsync(request, response, session);
    const user = {
      uid: session.uid,
      email: session.email ?? null,
      displayName: session.displayName ?? null,
      role: session.role,
      phoneNumber: session.phoneNumber ?? null,
      photoURL: session.photoURL ?? null,
      emailVerified: session.emailVerified === true,
      authMethod: session.authMethod ?? (session.role === "admin" ? "Google + Admin Code" : "Google"),
      signedInAt: Number.isFinite(session.signedInAt) ? session.signedInAt : null,
      accountStatus: session.accountStatus ?? (session.role === "admin" ? "active" : "approved"),
      pinConfigured: session.pinConfigured === true,
      expiresAt: session.expiresAt,
    };
    if (!token) {
      let upstoxAccessRequest = serializeAccessRequestState(session, request);
      if (url.searchParams.get("autoRequest") === "1"
        && upstoxAccessRequest.eligible
        && upstoxAccessRequest.status === "idle") {
        upstoxAccessRequest = await initiateUpstoxAccessRequest(session, request, { force: false });
      }
      return sendJson(response, 200, {
        appReady: true,
        authenticated: true,
        user,
        projectId,
        upstoxConfigured,
        upstoxOAuthConfigured,
        upstoxRedirectUri,
        currentOriginCallbackUrl,
        upstoxPostbackUrl,
        upstoxNotifierUrl,
        upstoxConnected: false,
        upstoxAccessRequest,
      });
    }
    const forceRefresh = url.searchParams.get("refresh") === "1";
    let cached = !forceRefresh ? profileCache.get(session.uid) : null;
    if (!cached || cached.expiresAt <= Date.now()) {
      const [profileResult, fundsResult] = await Promise.allSettled([
        upstoxJson("/v2/user/profile", token),
        upstoxJson("/v2/user/get-funds-and-margin", token),
      ]);
      const profileUnauthorized = profileResult.status === "rejected" && profileResult.reason?.status === 401;
      const fundsUnauthorized = fundsResult.status === "rejected" && fundsResult.reason?.status === 401;
      if (profileUnauthorized && fundsUnauthorized) {
        clearCookie(response, tokenCookie, request);
        purgeUpstoxAutoToken(session, token);
        await deleteEncryptedUpstoxToken(firestore(), session.uid).catch(() => undefined);
        profileCache.delete(session.uid);
        return sendJson(response, 200, {
          appReady: true,
          authenticated: true,
          user,
          projectId,
          upstoxConfigured,
          upstoxOAuthConfigured,
          upstoxRedirectUri,
          currentOriginCallbackUrl,
          upstoxPostbackUrl,
          upstoxNotifierUrl,
          upstoxConnected: false,
          upstoxAccessRequest: serializeAccessRequestState(session, request),
          error: "Upstox session expired. Request access or connect again.",
        });
      }
      const profile = profileResult.status === "fulfilled"
        ? profileResult.value?.data ?? null
        : null;
      const profileError = profileResult.status === "rejected"
        ? (profileResult.reason?.message || "Could not load Upstox profile.")
        : null;
      const funds = fundsResult.status === "fulfilled"
        ? fundsResult.value?.data ?? null
        : null;
      const fundsError = fundsResult.status === "rejected"
        ? (fundsResult.reason?.message || "Could not load Upstox funds & margin.")
        : null;
      cached = { profile, profileError, funds, fundsError, expiresAt: Date.now() + 60_000 };
      profileCache.set(session.uid, cached);
    }
    return sendJson(response, 200, {
      appReady: true,
      authenticated: true,
      user,
      projectId,
      upstoxConfigured,
      upstoxOAuthConfigured,
      upstoxRedirectUri,
      currentOriginCallbackUrl,
      upstoxPostbackUrl,
      upstoxNotifierUrl,
      upstoxConnected: true,
      upstoxAccessRequest: {
        eligible: canUseUpstoxAccessRequest(session) && upstoxOAuthConfigured,
        status: "approved",
        notifierUrl: upstoxNotifierUrl,
      },
      profile: cached.profile,
      ...(cached.profileError ? { profileError: cached.profileError } : {}),
      funds: cached.funds,
      ...(cached.fundsError ? { fundsError: cached.fundsError } : {}),
    });
  }
  if (url.pathname === "/api/auth/upstox/request-access" && request.method === "POST") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    const existingToken = await resolveSessionUpstoxTokenAsync(request, response, session);
    if (existingToken) {
      return sendJson(response, 200, {
        connected: true,
        status: "approved",
        message: "Upstox is already connected for your account.",
      });
    }
    const accessRequest = await initiateUpstoxAccessRequest(session, request, { force: true });
    const message = accessRequest.notifierMismatch
      ? `Approval prompt sent, but Upstox My Apps has Notifier URL set to ${accessRequest.registeredNotifierUrl}. Update it to ${accessRequest.expectedNotifierUrl} or use Sign in with Upstox OAuth.`
      : "Approval notification sent. Complete Sign in with Upstox OAuth in this Chayas session to securely connect your account.";
    return sendJson(response, 200, {
      requested: true,
      ...accessRequest,
      message,
    });
  }
  if ((url.pathname === "/api/webhooks/upstox/notifier" || url.pathname === "/api/webhooks/upstox/notifier/") && request.method === "POST") {
    const expectedToken = process.env.UPSTOX_NOTIFIER_TOKEN?.trim();
    if (expectedToken) {
      const providedToken = url.searchParams.get("token") ?? "";
      if (!providedToken || !safeEqual(providedToken, expectedToken)) {
        return sendJson(response, 401, { error: "Invalid notifier token." });
      }
    }
    const expectedClientId = process.env.UPSTOX_CLIENT_ID?.trim();
    if (!expectedClientId) {
      return sendJson(response, 503, { error: "UPSTOX_CLIENT_ID is not configured." });
    }
    const body = await readJsonBody(request, 32 * 1024);
    const payload = body?.data && typeof body.data === "object" ? body.data : body;
    const clientId = sanitizeShortString(payload?.client_id ?? body?.client_id, 128);
    const accessToken = typeof (payload?.access_token ?? body?.access_token) === "string"
      ? String(payload?.access_token ?? body?.access_token).trim()
      : "";
    if (!clientId || !safeEqual(clientId, expectedClientId)) {
      return sendJson(response, 401, { error: "Notifier client_id mismatch." });
    }
    if (accessToken.length < 20) {
      return sendJson(response, 400, { error: "Notifier payload did not include a valid access_token." });
    }
    const profileResult = await upstoxJson("/v2/user/profile", accessToken);
    const profile = profileResult?.data ?? null;
    if (!profile || !profile.user_id) {
      return sendJson(response, 401, { error: "Upstox rejected the delivered access token." });
    }
    const expiresAt = parseUpstoxExpiryMs(
      payload?.expires_at ?? payload?.expiry ?? body?.expires_at ?? body?.expiry,
    );
    const expectedOwnerUid = process.env.UPSTOX_OWNER_UID?.trim();
    const expectedUpstoxUserId = process.env.UPSTOX_USER_ID?.trim();
    const notifierUserId = sanitizeShortString(payload?.user_id ?? body?.user_id, 64);
    if (!expectedOwnerUid || !expectedUpstoxUserId) {
      return sendJson(response, 202, {
        received: true,
        connected: false,
        message: "Notifier received. Configure UPSTOX_OWNER_UID and UPSTOX_USER_ID to enable secure automatic connection; OAuth remains available.",
      });
    }
    if (!safeEqual(String(profile.user_id), expectedUpstoxUserId)
      || (notifierUserId && !safeEqual(notifierUserId, expectedUpstoxUserId))) {
      return sendJson(response, 403, { error: "Notifier Upstox account does not match the configured owner account." });
    }
    await saveEncryptedUpstoxToken(firestore(), expectedOwnerUid, expectedUpstoxUserId, accessToken, expiresAt, signingSecret());
    const ownerIdentity = { uid: expectedOwnerUid, role: "admin" };
    storeUpstoxAutoToken(ownerIdentity, accessToken, expiresAt, profile);
    lastUpstoxNotifierMeta = {
      receivedAt: Date.now(),
      expiresAt,
      userId: sanitizeShortString(profile.user_id, 64),
    };
    globalThis.__chayasLastUpstoxNotifierMeta = lastUpstoxNotifierMeta;
    return sendJson(response, 202, {
      received: true,
      connected: true,
      message: "Upstox approval verified and securely linked to the configured owner account.",
      expiresAt,
    });
  }
  if (url.pathname === "/api/webhooks/upstox/postback" && request.method === "POST") {
    const expectedToken = process.env.UPSTOX_POSTBACK_TOKEN?.trim();
    if (expectedToken) {
      const providedToken = url.searchParams.get("token") ?? "";
      if (!providedToken || !safeEqual(providedToken, expectedToken)) {
        return sendJson(response, 401, { error: "Invalid postback token." });
      }
    }
    const body = await readJsonBody(request, 16 * 1024);
    const orderId = sanitizeShortString(body?.order_id, 64);
    const status = sanitizeShortString(body?.status, 64);
    if (!orderId || !status) {
      return sendJson(response, 400, { error: "Invalid order postback payload." });
    }
    const update = {
      orderId,
      exchangeOrderId: sanitizeShortString(body?.exchange_order_id, 64),
      userId: sanitizeShortString(body?.user_id, 64),
      updateType: sanitizeShortString(body?.update_type, 32) || "order",
      exchange: sanitizeShortString(body?.exchange, 16),
      instrumentKey: sanitizeShortString(body?.instrument_key ?? body?.instrument_token, 128),
      tradingSymbol: sanitizeShortString(body?.trading_symbol ?? body?.tradingsymbol, 64),
      transactionType: sanitizeShortString(body?.transaction_type, 16),
      orderType: sanitizeShortString(body?.order_type, 16),
      product: sanitizeShortString(body?.product, 16),
      validity: sanitizeShortString(body?.validity, 16),
      status,
      statusMessage: sanitizeShortString(body?.status_message, 200),
      quantity: finiteOrNull(body?.quantity),
      filledQuantity: finiteOrNull(body?.filled_quantity),
      pendingQuantity: finiteOrNull(body?.pending_quantity),
      price: finiteOrNull(body?.price),
      triggerPrice: finiteOrNull(body?.trigger_price),
      averagePrice: finiteOrNull(body?.average_price),
      orderTimestamp: sanitizeShortString(body?.order_timestamp, 64),
      exchangeTimestamp: sanitizeShortString(body?.exchange_timestamp, 64),
      receivedAt: Date.now(),
    };
    orderUpdates.unshift(update);
    if (orderUpdates.length > maxOrderUpdates) {
      orderUpdates.length = maxOrderUpdates;
    }
    return sendJson(response, 200, { received: true, orderId });
  }
  if (url.pathname === "/api/orders/updates" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    const token = resolveSessionUpstoxToken(request, response, session);
    if (!session || !token) return sendJson(response, 200, { updates: [] });
    const upstoxUserId = profileCache.get(session.uid)?.profile?.user_id;
    if (!upstoxUserId) return sendJson(response, 200, { updates: [] });
    const updates = orderUpdates.filter((item) => item.userUid === session.uid || (upstoxUserId && item.userId === upstoxUserId)).slice(0, 50);
    return sendJson(response, 200, { updates });
  }
  if (url.pathname === "/api/funds" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = resolveSessionUpstoxToken(request, response);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting funds." });
    try {
      const result = await upstoxJson("/v2/user/get-funds-and-margin", token);
      return sendJson(response, 200, { funds: result?.data ?? null });
    } catch (error) {
      return sendJson(response, error.status === 401 ? 401 : 502, {
        error: error.message || "Could not load Upstox funds & margin.",
      });
    }
  }
  if (url.pathname === "/api/models/synthesize" && request.method === "POST") {
    if (!hasAppAccess(request, response)) return;
    if (!process.env.GEMINI_API_KEY) {
      return sendJson(response, 200, { available: false, signal: null });
    }
    const body = await readJsonBody(request, 24 * 1024);
    let contextText = "";
    if (body.context && typeof body.context === "object") {
      try {
        contextText = JSON.stringify(body.context).slice(0, 12_000);
      } catch {
        return sendJson(response, 400, { error: "Model context must be valid JSON." });
      }
    }
    if (!contextText) return sendJson(response, 400, { error: "Model context is required." });
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const prompt = [
      "You are an internal quantitative regime synthesis worker inside an Indian index-options model bus.",
      "Output ONLY raw JSON (no markdown fences) with exact keys: {\"bias\":\"bullish\"|\"bearish\"|\"neutral\",\"confidence\":0.0-1.0,\"stretchPotential\":0.0-1.0}.",
      "stretchPotential estimates whether trend momentum and breakout strength justify extending a 1:3 option target beyond 1:3 (0.0 = low, 1.0 = very strong continuation).",
      "Base your output strictly on the supplied live market metrics and specialist model findings.",
      contextText,
    ].join("\n\n");
    try {
      const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.15, maxOutputTokens: 160 },
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const result = await upstream.json().catch(() => null);
      if (!upstream.ok) return sendJson(response, 200, { available: false, signal: null });
      const rawText = result?.candidates?.[0]?.content?.parts
        ?.map((part) => typeof part.text === "string" ? part.text : "")
        .join("")
        .trim() ?? "";
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return sendJson(response, 200, { available: false, signal: null });
      const parsed = JSON.parse(jsonMatch[0]);
      const bias = ["bullish", "bearish", "neutral"].includes(parsed?.bias) ? parsed.bias : "neutral";
      const confidence = Math.max(0, Math.min(1, Number(parsed?.confidence) || 0));
      const stretchPotential = Math.max(0, Math.min(1, Number(parsed?.stretchPotential) || 0));
      return sendJson(response, 200, {
        available: true,
        signal: { bias, confidence, stretchPotential, updatedAt: Date.now() },
      });
    } catch {
      return sendJson(response, 200, { available: false, signal: null });
    }
  }
  if (url.pathname === "/api/model-state" && ["GET", "PUT"].includes(request.method)) {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Account session expired. Sign in again." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    if (!instrumentKey || instrumentKey.length > 200) {
      return sendJson(response, 400, { error: "Provide a valid instrumentKey." });
    }
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) {
      return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    }
    const userId = createHash("sha256").update(session.uid).digest("hex");
    const instrumentId = createHash("sha256").update(instrumentKey).digest("hex");
    let document;
    try {
      document = firestore().collection("accounts").doc(userId).collection("models").doc(instrumentId);
    } catch (error) {
      console.error("Could not initialize Firestore model storage:", error.message);
      return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
    }
    if (request.method === "GET") {
      try {
        const saved = await document.get();
        return sendJson(response, 200, { state: saved.exists ? saved.get("state") : null });
      } catch (error) {
        console.error("Could not load persisted model state:", error.message);
        return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
      }
    }
    const body = await readJsonBody(request, 64 * 1024);
    if (!isSavedModelState(body.state, instrumentKey)) {
      return sendJson(response, 400, { error: "Model checkpoint has an invalid shape or does not match the instrument." });
    }
    try {
      await document.set({
        instrumentKey,
        state: body.state,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return sendJson(response, 200, { saved: true, instrumentKey });
    } catch (error) {
      console.error("Could not save persisted model state:", error.message);
      return sendJson(response, 503, { error: "Persistent model storage is unavailable. Check Firestore setup and service permissions." });
    }
  }
  if (url.pathname === "/api/auth/upstox/url" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    const oauthError = getOAuthError(request);
    if (oauthError) return sendJson(response, 503, { error: oauthError });
    const redirectUri = getUpstoxRedirectUri(request);
    const { state, nonce } = createPendingOAuthAttempt(session, redirectUri);
    const loginUrl = new URL("https://api.upstox.com/v2/login/authorization/dialog");
    loginUrl.searchParams.set("response_type", "code");
    loginUrl.searchParams.set("client_id", process.env.UPSTOX_CLIENT_ID.trim());
    loginUrl.searchParams.set("redirect_uri", redirectUri);
    loginUrl.searchParams.set("state", state);
    setCookie(response, oauthStateCookie, nonce, 600, request, "/api/auth/callback");
    return sendJson(response, 200, { url: loginUrl.toString(), redirectUri });
  }
  if (url.pathname === "/api/auth/upstox" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    const oauthError = getOAuthError(request);
    if (oauthError) return sendJson(response, 503, { error: oauthError });
    const redirectUri = getUpstoxRedirectUri(request);
    const { state, nonce } = createPendingOAuthAttempt(session, redirectUri);
    const loginUrl = new URL("https://api.upstox.com/v2/login/authorization/dialog");
    loginUrl.searchParams.set("response_type", "code");
    loginUrl.searchParams.set("client_id", process.env.UPSTOX_CLIENT_ID.trim());
    loginUrl.searchParams.set("redirect_uri", redirectUri);
    loginUrl.searchParams.set("state", state);
    setCookie(response, oauthStateCookie, nonce, 600, request, "/api/auth/callback");
    response.writeHead(302, { Location: loginUrl.toString(), "Cache-Control": "no-store" });
    return response.end();
  }
  if ((url.pathname === "/api/auth/callback" || url.pathname === "/api/auth/callback/") && request.method === "GET") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const providerError = url.searchParams.get("error_description") || url.searchParams.get("error");
    const savedNonce = parseCookies(request)[oauthStateCookie];
    const baseUrl = getEffectiveAppBaseUrl(request);
    clearCookie(response, oauthStateCookie, request, "/api/auth/callback");
    clearCookie(response, oauthStateCookie, request, "/");
    if (providerError) {
      return sendOAuthCallbackHtml(response, 400, {
        ok: false,
        error: `Upstox denied authorization: ${providerError}`,
        fallbackUrl: `${baseUrl}/?connection_error=upstox_auth_failed`,
      });
    }
    const attempt = consumePendingOAuthAttempt(state, savedNonce);
    if (!code || !attempt) {
      return sendOAuthCallbackHtml(response, 400, {
        ok: false,
        error: "Upstox sign-in state expired or could not be verified. Close this window and click Sign in with Upstox OAuth again.",
        fallbackUrl: `${baseUrl}/?connection_error=upstox_auth_failed`,
      });
    }
    const currentSession = getAppSession(request);
    if (currentSession && currentSession.uid !== attempt.session.uid) {
      return sendOAuthCallbackHtml(response, 403, {
        ok: false,
        error: "Signed-in account changed during Upstox OAuth. Please try again.",
        fallbackUrl: `${baseUrl}/?connection_error=upstox_auth_failed`,
      });
    }
    const boundSession = currentSession ?? attempt.session;
    const oauthError = getOAuthError(request);
    if (oauthError) {
      return sendOAuthCallbackHtml(response, 500, {
        ok: false,
        error: oauthError,
        fallbackUrl: `${baseUrl}/?connection_error=upstox_auth_failed`,
      });
    }
    try {
      const form = new URLSearchParams({
        code,
        client_id: process.env.UPSTOX_CLIENT_ID.trim(),
        client_secret: process.env.UPSTOX_CLIENT_SECRET.trim(),
        redirect_uri: attempt.redirectUri || getUpstoxRedirectUri(request),
        grant_type: "authorization_code",
      });
      const result = await upstoxJson("/v2/login/authorization/token", "", { method: "POST", body: form });
      if (typeof result?.access_token !== "string" || result.access_token.length < 20) {
        throw new Error("Upstox token exchange did not return a valid access token.");
      }
      const expiresIn = Math.max(300, Math.min(Number(result.expires_in) || tokenLifetimeSeconds, tokenLifetimeSeconds));
      const tokenExpiresAt = Math.min(Date.now() + expiresIn * 1000, nextUpstoxExpiryMs());
      marketStreamManager.stop(boundSession.uid);
      setCookie(response, tokenCookie, encryptToken(result.access_token, tokenExpiresAt, boundSession.uid), expiresIn, request);
      storeUpstoxAutoToken(boundSession, result.access_token, tokenExpiresAt);
      pendingUpstoxRequests.delete(boundSession.uid);
      profileCache.delete(boundSession.uid);
      return sendOAuthCallbackHtml(response, 200, {
        ok: true,
        fallbackUrl: `${baseUrl}/?connected=1`,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Upstox token exchange failed.";
      return sendOAuthCallbackHtml(response, 400, {
        ok: false,
        error: detail,
        fallbackUrl: `${baseUrl}/?connection_error=upstox_auth_failed`,
      });
    }
  }
  if (url.pathname === "/api/instruments" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const group = url.searchParams.get("group") ?? "";
    const query = url.searchParams.get("q") ?? "";
    const instruments = await getInstrumentCatalog(group, query);
    return sendJson(response, 200, { instruments, source: "Upstox instrument master", updatedAt: instrumentsCacheTime });
  }
  if (url.pathname === "/api/quotes" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const requested = (url.searchParams.get("keys") ?? "").split(",").filter(Boolean);
    if (requested.length === 0 || requested.length > 100) return sendJson(response, 400, { error: "Request between 1 and 100 instrument keys." });
    const authorizedInstruments = await getAuthorizedInstruments(requested);
    if (authorizedInstruments.length !== requested.length) return sendJson(response, 400, { error: "One or more instrument keys are not in the current Upstox instrument master." });
    const token = resolveSessionUpstoxToken(request, response);
    const quotes = {};
    if (token) {
      try {
        const query = new URLSearchParams({ instrument_key: requested.join(",") });
        const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
        const requestedByKey = new Map(requested.map((key) => [key.replace(/:/g, "|"), key]));
        for (const [key, quote] of Object.entries(result?.data ?? {})) {
          if (!quote || typeof quote !== "object") continue;
          const instrumentKey = matchRequestedInstrumentKey(requestedByKey, key, quote);
          if (!instrumentKey) continue;
          const parsed = parseQuote(instrumentKey, quote);
          if (parsed) quotes[instrumentKey] = parsed;
        }
      } catch (error) {
        console.warn("Authenticated Upstox quotes failed, falling back to authenticated candles:", error.message);
      }
    }
    let missingInstruments = authorizedInstruments.filter((item) => !quotes[item.instrument_key]);
    if (token && missingInstruments.length > 0) {
      try {
        const missingKeys = missingInstruments.map((item) => item.instrument_key);
        const query = new URLSearchParams({ instrument_key: missingKeys.join(",") });
        const ltpResult = await upstoxJson(`/v3/market-quote/ltp?${query}`, token);
        const requestedByKey = new Map(missingKeys.map((key) => [key.replace(/:/g, "|"), key]));
        for (const [responseKey, ltp] of Object.entries(ltpResult?.data ?? {})) {
          if (!ltp || typeof ltp !== "object") continue;
          const instrumentKey = matchRequestedInstrumentKey(requestedByKey, responseKey, ltp);
          if (!instrumentKey || quotes[instrumentKey]) continue;
          const parsed = parseQuote(instrumentKey, { ...ltp, prev_close_price: ltp.prev_close_price ?? ltp.cp });
          if (parsed && parsed.lastPrice > 0) quotes[instrumentKey] = parsed;
        }
      } catch (error) {
        console.warn("Authenticated Upstox LTP fallback failed:", error.message);
      }
      missingInstruments = authorizedInstruments.filter((item) => !quotes[item.instrument_key]);
    }
    if (missingInstruments.length > 0) {
      const fallbackQuotes = await fetchPublicQuotesForInstruments(missingInstruments, token ?? "");
      Object.assign(quotes, fallbackQuotes);
    }
    return sendJson(response, 200, {
      quotes,
      feedSource: token && Object.keys(quotes).length ? "upstox" : "public",
      receivedAt: Date.now(),
    });
  }
  if (url.pathname === "/api/candles" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    const timeframe = url.searchParams.get("timeframe") ?? "";
    const frame = {
      "5m": ["minutes", "5", 30, true],
      "15m": ["minutes", "15", 30, true],
      "30m": ["minutes", "30", 90, true],
      "1h": ["hours", "1", 90, true],
      "4h": ["hours", "4", 90, true],
      "1D": ["days", "1", 365, false],
      "1M": ["months", "1", 365 * 5, false],
    }[timeframe];
    if (!frame) return sendJson(response, 400, { error: "Unsupported candle timeframe." });
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    const token = resolveSessionUpstoxToken(request, response) ?? "";
    const toDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const from = new Date(Date.now() - frame[2] * 24 * 60 * 60 * 1000);
    const fromDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(from);
    const cacheKey = `${instrumentKey}:${timeframe}:${toDate}`;
    const now = Date.now();
    const cached = candleCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return sendJson(response, 200, { ...cached.payload, cached: true });
    }
    const coolingUntil = candleRateLimitCooldown.get(cacheKey) ?? 0;
    if (coolingUntil > now) {
      const retryAfterMs = coolingUntil - now;
      if (cached?.payload) return sendJson(response, 200, { ...cached.payload, cached: true, stale: true, retryAfterMs });
      return sendJson(response, 429, { error: "Upstox candle history is temporarily rate limited. Retrying automatically.", retryAfterMs });
    }
    if (coolingUntil) candleRateLimitCooldown.delete(cacheKey);
    let pending = candleInflight.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        let historicalRows = [];
        let intradayRows = [];
        try {
          historicalRows = await runUpstoxCandleRequest(() => fetchUpstoxCandlesRaw(instrumentKey, frame[0], frame[1], toDate, fromDate, token));
          if (frame[3]) intradayRows = await runUpstoxCandleRequest(() => fetchUpstoxIntradayCandlesRaw(instrumentKey, frame[0], frame[1], token));
        } catch (error) {
          if (token && error.status === 401) {
            historicalRows = await runUpstoxCandleRequest(() => fetchUpstoxCandlesRaw(instrumentKey, frame[0], frame[1], toDate, fromDate, ""));
            if (frame[3]) intradayRows = await runUpstoxCandleRequest(() => fetchUpstoxIntradayCandlesRaw(instrumentKey, frame[0], frame[1], ""));
          } else {
            throw error;
          }
        }
        const candles = normalizeUpstoxCandles([...historicalRows, ...intradayRows], true).slice(-180);
        const payload = {
          candles,
          source: token ? "Upstox historical candle API" : "Upstox public market candles",
          timeframe,
          instrumentKey,
        };
        candleRateLimitCooldown.delete(cacheKey);
        candleCache.set(cacheKey, { payload, expiresAt: Date.now() + (candleCacheTtlMs[timeframe] ?? 30_000) });
        if (candleCache.size > 500) {
          for (const [key, value] of candleCache) {
            if (value.expiresAt <= Date.now() || candleCache.size > 400) candleCache.delete(key);
            if (candleCache.size <= 400) break;
          }
        }
        return payload;
      })();
      candleInflight.set(cacheKey, pending);
    }
    try {
      const payload = await pending;
      return sendJson(response, 200, { ...payload, cached: candleCache.get(cacheKey)?.expiresAt > Date.now() });
    } catch (error) {
      if (Number(error?.status) === 429) {
        const retryAfterMs = Math.max(5_000, Math.min(30_000, Number(error.retryAfterMs) || 15_000));
        candleRateLimitCooldown.set(cacheKey, Date.now() + retryAfterMs);
        if (candleRateLimitCooldown.size > 500) {
          for (const [key, until] of candleRateLimitCooldown) {
            if (until <= Date.now() || candleRateLimitCooldown.size > 400) candleRateLimitCooldown.delete(key);
            if (candleRateLimitCooldown.size <= 400) break;
          }
        }
        if (cached?.payload) return sendJson(response, 200, { ...cached.payload, cached: true, stale: true, retryAfterMs });
        return sendJson(response, 429, { error: "Upstox candle history is temporarily rate limited. Retrying automatically.", retryAfterMs });
      }
      throw error;
    } finally {
      if (candleInflight.get(cacheKey) === pending) candleInflight.delete(cacheKey);
    }
  }
  if (url.pathname === "/api/option-chain" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const token = resolveSessionUpstoxToken(request, response);
    if (!token) return sendJson(response, 401, { error: "Connect Upstox before requesting an option chain." });
    const instrumentKey = url.searchParams.get("instrumentKey") ?? "";
    const authorized = await getAuthorizedKeys([instrumentKey]);
    if (authorized.length !== 1) return sendJson(response, 400, { error: "Instrument key is not in the current Upstox instrument master." });
    const master = await fetchInstrumentMaster();
    const underlying = master.find((item) => item.instrument_key === instrumentKey);
    const optionSegments = underlying?.segment === "MCX_FO" ? ["MCX_FO"] : ["NSE_FO", "BSE_FO"];
    const expiries = [...new Set(master
      .filter((item) => item.underlying_key === instrumentKey
        && optionSegments.includes(item.segment)
        && instrumentExpiryMs(item.expiry, optionSegments.includes("MCX_FO") ? "commodity" : "equity") > Date.now())
      .map((item) => new Date(instrumentExpiryMs(item.expiry, optionSegments.includes("MCX_FO") ? "commodity" : "equity")).toISOString().slice(0, 10)))]
      .sort();
    if (expiries.length === 0) {
      return sendJson(response, 404, { error: "No active option expiries for this underlying were found in the Upstox instrument master." });
    }
    const requestedExpiry = url.searchParams.get("expiry");
    // If a selected contract expires or disappears from the current instrument master,
    // roll forward to the next available expiry instead of leaving the chain unusable.
    const expiry = requestedExpiry && expiries.includes(requestedExpiry)
      ? requestedExpiry
      : requestedExpiry
        ? expiries.find((availableExpiry) => availableExpiry >= requestedExpiry) ?? expiries[0]
        : expiries[0];
    const query = new URLSearchParams({ instrument_key: instrumentKey, expiry_date: expiry });
    const result = await upstoxJson(`/v2/option/chain?${query}`, token);
    const strikes = (result.data ?? []).map((row) => ({
      strike: row.strike_price,
      expiry: row.expiry,
      pcr: finiteOrNull(row.pcr),
      underlyingSpotPrice: row.underlying_spot_price,
      call: parseOptionLeg(row.call_options),
      put: parseOptionLeg(row.put_options),
    }));
    return sendJson(response, 200, { strikes, expiry, expiries, source: "Upstox option chain API" });
  }
  if (url.pathname === "/api/options/resolve" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const underlyingKey = url.searchParams.get("underlyingKey") ?? "";
    const optionType = (url.searchParams.get("optionType") ?? "CE").toUpperCase();
    const spot = Number(url.searchParams.get("spot"));
    if (!["CE", "PE"].includes(optionType)) {
      return sendJson(response, 400, { error: "optionType must be CE or PE." });
    }
    if (!Number.isFinite(spot) || spot <= 0) {
      return sendJson(response, 400, { error: "A valid positive spot price is required." });
    }
    const master = await fetchInstrumentMaster();
    const now = Date.now();
    const underlying = master.find((item) => item.instrument_key === underlyingKey);
    const optionSegments = underlying?.segment === "MCX_FO" ? ["MCX_FO"] : ["NSE_FO", "BSE_FO"];
    const candidates = master.filter((item) => item.underlying_key === underlyingKey
      && optionSegments.includes(item.segment)
      && String(item.instrument_type).toUpperCase() === optionType
      && instrumentExpiryMs(item.expiry, optionSegments.includes("MCX_FO") ? "commodity" : "equity") > now
      && Number.isFinite(Number(item.strike_price)));
    if (candidates.length === 0) {
      return sendJson(response, 404, { error: "No active option contracts found for this underlying." });
    }
    const nearestExpiry = Math.min(...candidates.map((item) => instrumentExpiryMs(item.expiry, optionSegments.includes("MCX_FO") ? "commodity" : "equity")));
    const expiryContracts = candidates.filter((item) => instrumentExpiryMs(item.expiry, optionSegments.includes("MCX_FO") ? "commodity" : "equity") === nearestExpiry);
    expiryContracts.sort((left, right) => Math.abs(Number(left.strike_price) - spot) - Math.abs(Number(right.strike_price) - spot));
    const chosen = expiryContracts[0];
    const contract = {
      instrumentKey: chosen.instrument_key,
      tradingSymbol: chosen.trading_symbol,
      underlyingKey,
      strikePrice: Number(chosen.strike_price),
      optionType,
      expiry: new Date(nearestExpiry).toISOString().slice(0, 10),
      lotSize: Math.max(1, Number(chosen.lot_size) || 1),
      exchange: chosen.exchange || "",
      segment: chosen.segment || "",
    };
    let quote = null;
    const token = resolveSessionUpstoxToken(request, response);
    if (token) {
      try {
        const query = new URLSearchParams({ instrument_key: chosen.instrument_key });
        const result = await upstoxJson(`/v3/market-quote/quotes?${query}`, token);
        const firstQuote = Object.values(result?.data ?? {})[0];
        if (firstQuote && typeof firstQuote === "object") {
          quote = parseQuote(chosen.instrument_key, firstQuote);
        }
      } catch (error) {
        console.warn("Authenticated Upstox option quote failed:", error.message);
        // Fall through to authenticated Upstox candles below.
      }
    }
    if (!quote) {
      const quotesMap = await fetchPublicQuotesForInstruments([chosen]);
      quote = quotesMap[chosen.instrument_key] ?? null;
    }
    return sendJson(response, 200, { contract, quote });
  }
  if (url.pathname === "/api/upstox/live-trading" && ["GET", "PUT"].includes(request.method)) {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in again before changing live-trading settings." });
    const upstoxConnected = Boolean(resolveSessionUpstoxToken(request, response, session));
    const readiness = getLiveTradingReadinessDiagnostics(upstoxConnected);
    const available = readiness.ready;
    const document = firestore().collection("brokerSettings").doc(sessionBrokerSettingsId(session));
    if (request.method === "GET") {
      try {
        const snapshot = await document.get();
        const settings = snapshot.exists ? snapshot.data() : {};
        const enabled = available
          && settings?.liveAlgoEnabled === true
          && Number(settings?.sessionExpiresAt) === Number(session.expiresAt)
          && Number(session.expiresAt) > Date.now();
        return sendJson(response, 200, { available, enabled, mode: enabled ? "live" : "paper", readiness });
      } catch (error) {
        console.error("Could not read per-session Upstox live settings:", error.message);
        return sendJson(response, 503, { error: "Could not verify live-trading authorization. Paper mode remains active." });
      }
    }
    const body = await readJsonBody(request, 8 * 1024);
    if (body?.enabled !== true && body?.enabled !== false) {
      return sendJson(response, 400, { error: "Provide enabled=true or enabled=false." });
    }
    if (body.enabled) {
      if (!available) {
        return sendJson(response, 403, {
          error: "Live execution is locked. The deployment owner must first enable UPSTOX_LIVE_TRADING_ENABLED and confirm broker/exchange algo approval, registered static-IP routing, and applicable user eligibility. Paper mode remains active.",
        });
      }
      if (!resolveSessionUpstoxToken(request, response, session)) {
        return sendJson(response, 401, { error: "Connect your own Upstox account before enabling live execution." });
      }
      if (body.acknowledged !== true) {
        return sendJson(response, 400, { error: "Explicit live-trading acknowledgement is required." });
      }
    }
    try {
      const previous = await document.get();
      const previousSettings = previous.exists ? previous.data() : {};
      await document.set({
        uid: session.uid,
        liveAlgoEnabled: body.enabled,
        liveExitEnabled: body.enabled || previousSettings?.liveExitEnabled === true,
        sessionExpiresAt: session.expiresAt,
        brokerUserId: profileCache.get(session.uid)?.profile?.user_id ?? null,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return sendJson(response, 200, {
        available,
        enabled: body.enabled && available,
        mode: body.enabled && available ? "live" : "paper",
      });
    } catch (error) {
      console.error("Could not persist per-session Upstox live authorization:", error.message);
      return sendJson(response, 503, { error: "Could not save live-trading authorization. Paper mode remains active." });
    }
  }
  if (url.pathname === "/api/upstox/order" && request.method === "POST") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    if (!session || !upstoxLiveTradingIsApproved(true)) {
      return sendJson(response, 403, { error: "Live order execution is locked until this deployment is approved and configured for Upstox retail algo requirements. Paper mode remains active." });
    }
    const body = await readJsonBody(request, 16 * 1024);
    const requestId = normalizeLiveOrderRequestId(body?.requestId);
    if (!requestId) return sendJson(response, 400, { error: "A stable requestId is required for durable broker-order idempotency." });
    const transactionType = sanitizeShortString(body?.transactionType, 8).toUpperCase();
    const tag = sanitizeShortString(body?.tag, 20) || "chayas_algo";
    const isManagedExit = transactionType === "SELL" && tag === "chayas_exit";
    const liveAuthorization = await firestore().collection("brokerSettings").doc(sessionBrokerSettingsId(session)).get();
    const liveSettings = liveAuthorization.exists ? liveAuthorization.data() : {};
    const sameSession = Number(liveSettings?.sessionExpiresAt) === Number(session.expiresAt)
      && Number(session.expiresAt) > Date.now();
    const entryAuthorized = sameSession && liveSettings?.liveAlgoEnabled === true;
    const exitAuthorized = sameSession && liveSettings?.liveExitEnabled === true && isManagedExit;
    if (!entryAuthorized && !exitAuthorized) {
      return sendJson(response, 403, { error: "Live orders are not authorized for this signed-in session. Enable live trading explicitly or continue in paper mode." });
    }
    const token = resolveSessionUpstoxToken(request, response, session);
    if (!token) {
      return sendJson(response, 401, { error: "Connect your own Upstox account before placing live broker orders." });
    }
    if (body?.liveConfirmed !== true) {
      return sendJson(response, 400, { error: "Live Upstox execution must be explicitly enabled." });
    }
    if (!entryAuthorized && !isManagedExit) {
      return sendJson(response, 403, { error: "Live mode is disabled; only managed exit orders are permitted." });
    }
    const instrumentKey = sanitizeShortString(body?.instrumentKey, 80);
    const orderType = sanitizeShortString(body?.orderType, 16).toUpperCase() || "MARKET";
    const product = sanitizeShortString(body?.product, 4).toUpperCase() || "I";
    const quantity = Number(body?.quantity);
    if (!["BUY", "SELL"].includes(transactionType)) {
      return sendJson(response, 400, { error: "transactionType must be BUY or SELL." });
    }
    if (orderType !== "MARKET" || product !== "I") {
      return sendJson(response, 400, { error: "Guarded live execution permits only intraday MARKET orders." });
    }
    const authorized = await getAuthorizedInstruments([instrumentKey]);
    if (authorized.length !== 1) {
      return sendJson(response, 400, { error: "Instrument key is not valid in the current Upstox master." });
    }
    const inst = authorized[0];
    const segment = String(inst.segment ?? "").toUpperCase();
    const instrumentType = String(inst.instrument_type ?? "").toUpperCase();
    if (!["NSE_FO", "BSE_FO"].includes(segment) || !["CE", "PE"].includes(instrumentType)) {
      return sendJson(response, 400, { error: "Only NSE/BSE index option contracts are eligible for guarded live execution." });
    }
    // Read all execution-critical values from the authenticated broker immediately before submission.
    let brokerQuote, brokerFunds, brokerPositions, brokerOrders, brokerTrades;
    try {
      [brokerQuote, brokerFunds, brokerPositions, brokerOrders, brokerTrades] = await Promise.all([
        upstoxLiveBroker.getOptionQuote(token, instrumentKey),
        upstoxLiveBroker.getFunds(token),
        upstoxLiveBroker.getPositions(token),
        upstoxLiveBroker.getOrderBook(token),
        upstoxLiveBroker.getTradeBook(token),
      ]);
    } catch (error) {
      return sendJson(response, error.status === 401 ? 401 : 503, { error: 'Could not verify fresh Upstox quote, funds, positions, order book, and trade book. No order was sent.' });
    }
    const sessionDate = indiaDateKey(Date.now());
    let pnlResult = { verified: false, pnl: null };
    try {
      const upstoxDate = formatUpstoxSessionDate(sessionDate);
      const chargesBySegment = await upstoxLiveBroker.getSessionCharges(token, {
        trades: brokerTrades,
        fromDate: upstoxDate,
        toDate: upstoxDate,
        financialYear: indiaFinancialYearKey(sessionDate),
      });
      const ledger = buildBrokerSessionPnlLedger({
        brokerPositions, brokerOrders, brokerTrades, chargesBySegment, sessionDate,
      });
      pnlResult = calculateVerifiedSessionPnl({
        ledger, brokerPositions, brokerOrders, brokerTrades, sessionDate,
      });
      if (!pnlResult.verified) throw new Error(pnlResult.reason || "Broker P&L reconciliation failed.");
      await firestore().collection("liveTradingPnl").doc(`${session.uid}_${sessionDate}`).set({
        ...ledger,
        uid: session.uid,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (error) {
      console.warn("Could not verify the complete Upstox session P&L and charges:", error.message);
      pnlResult = { verified: false, pnl: null };
    }
    const policyDecision = evaluateLiveOrder({
      settings: { enabled: entryAuthorized || exitAuthorized, mode: 'AUTO' },
      readiness: liveTradingReadiness(process.env, true), instrument: inst, quote: brokerQuote,
      funds: brokerFunds, positions: brokerPositions, dailyPnl: pnlResult.pnl,
      dailyPnlVerified: pnlResult.verified, transactionType, orderType, product, quantity, env: process.env,
    });
    if (!policyDecision.ok) return sendJson(response, 403, { error: policyDecision.reason, orderSent: false });
    const lotSize = Math.max(1, Number(inst.lot_size) || 1);
    const maxLots = Math.max(1, Number(process.env.LIVE_TRADING_MAX_LOTS) || 1);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity % lotSize !== 0 || quantity > lotSize * maxLots) {
      return sendJson(response, 400, { error: `Quantity must be a positive multiple of lot size ${lotSize} (max ${maxLots} lot).` });
    }
    const normalizedOrder = { instrumentKey, transactionType, orderType, product, quantity, tag };
    const payload = buildUpstoxV3MarketOrder(normalizedOrder);
    const fingerprint = liveOrderFingerprint(normalizedOrder);
    const intentRef = firestore().collection("liveOrderIntents").doc(liveOrderIntentId(session.uid, requestId));
    try {
      await intentRef.create({
        uid: session.uid, requestId, fingerprint, instrumentKey, transactionType, quantity, tag,
        status: "SUBMITTING", sessionExpiresAt: session.expiresAt,
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      });
    } catch {
      const existing = await intentRef.get().catch(() => null);
      if (!existing?.exists) return sendJson(response, 503, { error: "Could not persist order intent; no broker request was sent." });
      const saved = existing.data() ?? {};
      if (saved.fingerprint !== fingerprint) return sendJson(response, 409, { error: "requestId is already bound to a different order." });
      return sendJson(response, 202, { requestId, orderId: saved.orderId ?? null, status: saved.status === "SUBMITTED" ? "submitted" : saved.status === "REJECTED" ? "rejected" : "unknown", message: "This intent was already attempted and will not be resubmitted. Reconcile with Upstox." });
    }
    let result = null;
    try {
      const placed = await upstoxLiveBroker.placeMarketOrder(token, payload);
      result = { data: { order_id: placed.orderId }, raw: placed.raw };
    } catch (error) {
      const classification = classifyUpstoxSubmission({ httpStatus: error.status ?? 0, payload: error.payload ?? null });
      if (classification.status === 'REJECTED') {
        await intentRef.set({ status: 'REJECTED', statusMessage: classification.message, updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => undefined);
        return sendJson(response, 422, { requestId, status: 'rejected', error: classification.message, orderSent: false });
      }
    }
    if (!result) {
      await intentRef.set({ status: "UNKNOWN", statusMessage: "Broker submission outcome is ambiguous; reconcile before any further action.", updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => undefined);
      return sendJson(response, 202, {
        requestId,
        status: "unknown",
        error: "The broker submission outcome is unknown. No automatic retry or endpoint fallback will occur; reconcile with Upstox.",
      });
    }
    const orderId = String(result.data.order_id);
    await intentRef.set({ status: "SUBMITTED", orderId, brokerResponse: result, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    const record = {
      orderId,
      exchangeOrderId: "",
      userId: profileCache.get(session.uid)?.profile?.user_id || session.uid,
      status: "submitted",
      updateType: "algo_order",
      tradingSymbol: inst.trading_symbol || instrumentKey,
      instrumentToken: instrumentKey,
      transactionType,
      orderType,
      product,
      quantity,
      filledQuantity: 0,
      averagePrice: 0,
      statusMessage: "Submitted via guarded Upstox V3 HFT endpoint; awaiting broker reconciliation.",
      orderTimestamp: new Date().toISOString(),
      receivedAt: Date.now(),
    };
    orderUpdates.unshift(record);
    if (orderUpdates.length > maxOrderUpdates) orderUpdates.length = maxOrderUpdates;
    return sendJson(response, 202, {
      requestId,
      orderId,
      status: "submitted",
      instrumentKey,
      tradingSymbol: inst.trading_symbol || instrumentKey,
      transactionType,
      quantity,
      executedAt: Date.now(),
    });
  }
  if (url.pathname === "/api/upstox/orders" && request.method === "GET") {
    if (!hasAppAccess(request, response)) return;
    const session = getAppSession(request);
    const token = resolveSessionUpstoxToken(request, response, session);
    if (!token) return sendJson(response, 200, { orders: [] });
    try {
      const result = await upstoxJson("/v2/order/retrieve-all", token);
      const orders = Array.isArray(result?.data) ? result.data.slice(0, 40) : [];
      return sendJson(response, 200, { orders });
    } catch {
      return sendJson(response, 200, { orders: [] });
    }
  }
  return sendJson(response, 404, { error: "API route not found." });
}

function parseOptionLeg(option) {
  if (!option) return null;
  const data = option.market_data ?? {};
  const greeks = option.option_greeks ?? {};
  const currentOi = finiteOrNull(data.oi);
  const previousOi = finiteOrNull(data.previous_oi ?? data.prev_oi);
  const providerOiChange = finiteOrNull(data.change_in_oi ?? data.change_oi ?? data.oi_change);
  return {
    instrumentKey: option.instrument_key,
    ltp: finiteOrNull(data.ltp),
    volume: finiteOrNull(data.volume),
    oi: currentOi,
    previousOi,
    changeInOi: providerOiChange ?? (currentOi !== null && previousOi !== null ? currentOi - previousOi : null),
    bid: finiteOrNull(data.bid_price),
    bidQuantity: finiteOrNull(data.bid_qty),
    ask: finiteOrNull(data.ask_price),
    askQuantity: finiteOrNull(data.ask_qty),
    delta: finiteOrNull(greeks.delta),
    gamma: finiteOrNull(greeks.gamma),
    theta: finiteOrNull(greeks.theta),
    vega: finiteOrNull(greeks.vega),
    iv: finiteOrNull(greeks.iv),
  };
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isFiniteArray(value, length) {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

function isSavedModelState(value, instrumentKey) {
  return Boolean(value && typeof value === "object"
    && value.version === 1
    && value.instrumentKey === instrumentKey
    && Number.isSafeInteger(value.observedTicks) && value.observedTicks >= 0
    && Number.isSafeInteger(value.labeledSamples) && value.labeledSamples >= 0
    && Array.isArray(value.firstLayer) && value.firstLayer.length === 8
    && value.firstLayer.every((weights) => isFiniteArray(weights, 4))
    && isFiniteArray(value.firstBias, 8)
    && isFiniteArray(value.outputLayer, 8)
    && Number.isFinite(value.outputBias)
    && isFiniteArray(value.logisticWeights, 4)
    && Number.isFinite(value.logisticBias)
    && Array.isArray(value.recentCorrect) && value.recentCorrect.length <= 100
    && value.recentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(value.logisticRecentCorrect) && value.logisticRecentCorrect.length <= 100
    && value.logisticRecentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(value.sampleHistory) && value.sampleHistory.length <= 512
    && value.sampleHistory.every((sample) => sample
      && Number.isFinite(sample.time)
      && isFiniteArray(sample.features, 4)
      && (sample.label === 0 || sample.label === 1)));
}

function isAllowedOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return false;
  const configured = [
    process.env.APP_BASE_URL,
    process.env.APP_URL,
    ...(process.env.ALLOWED_ORIGINS ?? "").split(","),
  ].map((value) => value?.trim().replace(/\/+$/, "")).filter(Boolean);
  if (configured.includes(origin)) return true;
  const host = request.headers["x-forwarded-host"] ?? request.headers.host;
  const scheme = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim()
    ?? (production ? "https" : "http");
  return origin === `${scheme}://${host}`;
}

async function validateClientKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 1500) throw new Error("Subscribe to between 1 and 1,500 instrument keys.");
  const uniqueKeys = [...new Set(keys)];
  const valid = await getAuthorizedKeys(uniqueKeys);
  if (valid.length !== uniqueKeys.length) throw new Error("One or more instrument keys are not in the Upstox instrument master.");
  return valid;
}

let viteDevServer = null;
if (!production) {
  const { createServer: createViteServer } = await import("vite");
  viteDevServer = await createViteServer({
    server: {
      middlewareMode: true,
      hmr: process.env.DISABLE_HMR === "true" ? false : undefined,
    },
    appType: "spa",
  });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)
        && url.pathname !== "/api/internal/daily-login-codes"
        && url.pathname !== "/api/webhooks/upstox/postback"
        && url.pathname !== "/api/webhooks/upstox/postback/"
        && url.pathname !== "/api/webhooks/upstox/notifier"
        && url.pathname !== "/api/webhooks/upstox/notifier/"
        && !isAllowedOrigin(request)) {
        return sendJson(response, 403, { error: "Request origin is not allowed." });
      }
      return await serveApi(request, response, url);
    }
    if (viteDevServer) {
      return viteDevServer.middlewares(request, response, (err) => {
        if (err) {
          if (response.headersSent) return response.end();
          sendJson(response, 500, { error: err.message || "Unexpected dev server error." });
        }
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return sendJson(response, 405, { error: "Method not allowed." });
    }
    const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    let file = resolve(distRoot, `.${pathname}`);
    if (!file.startsWith(`${distRoot}${sep}`) && file !== resolve(distRoot, "index.html")) {
      return sendJson(response, 403, { error: "Forbidden." });
    }
    try {
      await access(file);
    } catch {
      if (!extname(pathname)) {
        file = resolve(distRoot, "index.html");
        await access(file);
      } else {
        return sendJson(response, 404, { error: "Not found." });
      }
    }
    const contentTypes = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
      ".ico": "image/x-icon",
    };
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(file)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": extname(file) === ".html" ? "no-cache" : "public, max-age=3600",
    });
    if (request.method === "HEAD") return response.end();
    createReadStream(file).pipe(response);
  } catch (error) {
    if (response.headersSent) return response.end();
    const status = Number(error.status) || (error.message?.includes("too large") ? 413 : 502);
    sendJson(response, status, { error: error.message || "Unexpected server error." });
  }
});

const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname !== "/ws") return;
  const session = getAppSession(request);
  if (!isAllowedOrigin(request) || !session) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  webSocketServer.handleUpgrade(request, socket, head, (clientSocket) => {
    webSocketServer.emit("connection", clientSocket, request);
  });
});

webSocketServer.on("connection", (socket, request) => {
  const session = getAppSession(request);
  if (!session) {
    socket.close(1008, "Account session expired");
    return;
  }
  const token = resolveSessionUpstoxToken(request, null, session);
  const client = {
    socket,
    uid: session.uid,
    keys: new Set(),
    stream: null,
    pollTimer: null,
    polling: false,
    mode: token ? "upstox" : "public",
    token,
    optionChainKeys: new Set(),
  };
  const sessionExpiryTimer = setTimeout(
    () => socket.close(1008, "Account session expired"),
    Math.max(0, session.expiresAt - Date.now()),
  );
  marketClients.add(client);

  async function pushPublicTick() {
    if (client.polling || client.socket.readyState !== WebSocket.OPEN || client.keys.size === 0) return;
    client.polling = true;
    try {
      const instruments = await getAuthorizedInstruments([...client.keys]);
      if (instruments.length === 0 || client.socket.readyState !== WebSocket.OPEN) return;
      const quotes = await fetchPublicQuotesForInstruments(instruments);
      const feeds = {};
      for (const [instrumentKey, quote] of Object.entries(quotes)) {
        feeds[instrumentKey] = quoteToFeedPayload(quote);
      }
      if (Object.keys(feeds).length > 0 && client.socket.readyState === WebSocket.OPEN) {
        sendToClient(client.socket, {
          type: "feed",
          currentTs: Date.now(),
          feeds,
        });
      }
    } catch (error) {
      console.warn("Public market stream poll failed:", error.message);
    } finally {
      client.polling = false;
    }
  }

  function startPublicPolling() {
    clearInterval(client.pollTimer);
    client.pollTimer = null;
    if (client.keys.size === 0) return;
    void pushPublicTick();
    client.pollTimer = setInterval(() => {
      void pushPublicTick();
    }, 5_000);
  }

  if (token) {
    marketStreamManager.attach(client, token);
    portfolioStreamManager.attach(client, token);
    sendToClient(socket, { type: "status", status: marketStreamManager.getStatus(client) });
    sendToClient(socket, { type: "portfolio_status", status: "connecting" });
  } else {
    sendToClient(socket, { type: "status", status: "connected", detail: "Receiving live Indian market data feed." });
  }

  socket.on("message", async (message) => {
    try {
      const requestMessage = JSON.parse(message.toString("utf8"));
      if (requestMessage.type === "subscribe_option_chain") {
        if (client.mode !== "upstox" || !client.token) {
          throw new Error("Connect your own Upstox account to stream the option chain.");
        }
        const master = await fetchInstrumentMaster();
        const eligible = master.filter((item) => item.segment === "NSE_FO"
          && ["CE", "PE"].includes(String(item.instrument_type ?? "").toUpperCase())
          && item.underlying_key);
        const underlyingKeys = [...new Set(eligible.map((item) => item.underlying_key))];
        const spots = new Map();
        for (let offset = 0; offset < underlyingKeys.length; offset += 500) {
          const batch = underlyingKeys.slice(offset, offset + 500);
          const query = new URLSearchParams({ instrument_key: batch.join(",") });
          const result = await upstoxJson(`/v3/market-quote/ltp?${query}`, client.token);
          const requested = new Map(batch.map((key) => [normalizeUpstoxInstrumentKey(key), key]));
          for (const [responseKey, quote] of Object.entries(result?.data ?? {})) {
            const matched = matchRequestedInstrumentKey(requested, responseKey, quote);
            const price = Number(quote?.last_price);
            if (matched && Number.isFinite(price) && price > 0) spots.set(matched, price);
          }
        }
        const selected = buildAtmOptionChainSubscriptions(master, spots, {
          now: Date.now(),
          strikesEachSide: 1,
          maxKeys: MAX_FULL_FEED_KEYS,
        });
        if (selected.instrumentKeys.length === 0) {
          throw new Error("No active NSE F&O contracts have a valid live underlying quote. Check the Upstox connection and market session.");
        }
        const combined = [...new Set([...client.keys, ...selected.instrumentKeys])];
        if (combined.length > MAX_FULL_FEED_KEYS) {
          throw new Error(`Existing subscriptions plus ATM option chain need ${combined.length} keys; the Upstox Full-feed combined limit is ${MAX_FULL_FEED_KEYS}. Unsubscribe other instruments first.`);
        }
        const valid = await validateClientKeys(combined);
        marketStreamManager.setSubscriptions(client, valid);
        client.optionChainKeys = new Set(selected.instrumentKeys);
        sendToClient(socket, {
          type: "option_chain_subscribed",
          policy: "ATM",
          mode: "full",
          underlyingCount: selected.underlyingCount,
          contractCount: selected.instrumentKeys.length,
          skippedUnderlyingCount: selected.skippedUnderlyingCount,
          strikesEachSide: 1,
          expiries: selected.expiries,
          keys: selected.instrumentKeys,
          receivedAt: Date.now(),
          tradingEnabled: false,
        });
      } else if (requestMessage.type === "subscribe") {
        const keys = await validateClientKeys(requestMessage.keys);
        if (client.mode === "upstox") {
          marketStreamManager.setSubscriptions(client, keys);
        } else {
          client.keys = new Set(keys);
          startPublicPolling();
        }
        sendToClient(socket, { type: "subscribed", keys });
      } else if (requestMessage.type === "unsubscribe") {
        if (client.mode === "upstox") {
          marketStreamManager.setSubscriptions(client, []);
        } else {
          client.keys = new Set();
          clearInterval(client.pollTimer);
          client.pollTimer = null;
        }
        sendToClient(socket, { type: "subscribed", keys: [] });
      } else {
        throw new Error("Unsupported market-data request.");
      }
    } catch (error) {
      sendToClient(socket, { type: "error", error: error.message });
    }
  });
  socket.on("close", () => {
    clearTimeout(sessionExpiryTimer);
    clearInterval(client.pollTimer);
    marketClients.delete(client);
    marketStreamManager.detach(client);
    portfolioStreamManager.detach(client);
  });
  socket.on("error", (error) => console.error("Browser market socket error:", error.message));
});

const heartbeat = setInterval(() => {
  for (const client of webSocketServer.clients) {
    if (client.readyState === WebSocket.OPEN) client.ping();
  }
}, 25_000);

let liveReconciliationWorker = null;

server.listen(port, "0.0.0.0", () => {
  console.log(`Chayas server listening on 0.0.0.0:${port}`);
  const reconciliationWorkerEnabled = process.env.LIVE_TRADING_RECONCILIATION_WORKER_ENABLED === "true";
  const strategyCycleEnabled = process.env.LIVE_TRADING_STRATEGY_CYCLE_ENABLED === "true";
  const exitCycleEnabled = process.env.LIVE_TRADING_EXIT_CYCLE_ENABLED === "true";
  if (reconciliationWorkerEnabled || strategyCycleEnabled || exitCycleEnabled) {
    try {
      const db = firestore();
      const runExitCycle = exitCycleEnabled ? createLiveIndexExitRuntime({
        db, broker: upstoxLiveBroker,
        executeLiveOrders: process.env.LIVE_TRADING_ORDER_EXECUTION_ENABLED === "true",
      }) : null;
      const runStrategyCycle = strategyCycleEnabled ? createLiveIndexStrategyRuntime({
        db,
        broker: upstoxLiveBroker,
        fetchInstrumentMaster,
        maxLots: Number(process.env.LIVE_TRADING_MAX_LOTS) || 1,
        maxOrderValue: Number(process.env.LIVE_TRADING_MAX_ORDER_VALUE_INR) || 10_000,
        maxOpenPositions: Number(process.env.LIVE_TRADING_MAX_OPEN_POSITIONS) || 1,
        maxDailyLoss: Number(process.env.LIVE_TRADING_MAX_DAILY_LOSS_INR) || 2_000,
        executeLiveOrders: process.env.LIVE_TRADING_ORDER_EXECUTION_ENABLED === "true",
      }) : null;
      const processAuthorizedSession = createAuthorizedSessionReconciliationProcessor({
        db,
        broker: upstoxLiveBroker,
        loadToken: (uid) => loadEncryptedUpstoxToken(db, uid, signingSecret()),
        runStrategyCycle,
        runExitCycle,
      });
      liveReconciliationWorker = createLiveTradingWorker({
        db,
        processAuthorizedSession,
        logger: console,
        intervalMs: 5_000,
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxConcurrentSessions: 2,
      });
      liveReconciliationWorker.start();
      console.log("Upstox authorized-session worker started (reconciliation, protective-exit monitoring, and/or candidate evaluation according to opt-in flags).");
    } catch (error) {
      console.error("Could not start Upstox session reconciliation worker:", error.message);
    }
  }
});

async function shutdown() {
  clearInterval(heartbeat);
  marketStreamManager.stopAll();
  portfolioStreamManager.stopAll();
  webSocketServer.close();
  if (liveReconciliationWorker) await liveReconciliationWorker.stop().catch((error) =>
    console.error("Could not stop live reconciliation worker cleanly:", error.message));
  if (viteDevServer) await viteDevServer.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
