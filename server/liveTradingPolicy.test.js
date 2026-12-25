import test from "node:test";
import assert from "node:assert/strict";
import { evaluateLiveOrder, liveTradingReadiness, marketSessionOpen } from "./liveTradingPolicy.js";

const now = Date.parse("2026-12-28T05:00:00.000Z");
const env = {
  LIVE_TRADING_ENABLED: "true", LIVE_TRADING_AUTOMATION_ENABLED: "true",
  LIVE_TRADING_SERVER_WORKER_READY: "true", UPSTOX_STATIC_IP_VERIFIED: "true",
  UPSTOX_EGRESS_STATIC_IP: "203.0.113.10", UPSTOX_REGISTERED_STATIC_IP: "203.0.113.10",
};
const instrument = { instrument_key: "NSE_FO|TEST", segment: "NSE_FO", instrument_type: "CE", lot_size: 25 };
const quote = { lastPrice: 100, lastTradeTime: now };
const settings = { enabled: true, mode: "AUTO" };

test("readiness requires explicit server-worker validation and exact static IP match", () => {
  assert.equal(liveTradingReadiness({}, true).ready, false);
  assert.equal(liveTradingReadiness({ ...env, LIVE_TRADING_SERVER_WORKER_READY: "false" }, true).ready, false);
  assert.equal(liveTradingReadiness(env, true).ready, true, "all explicit readiness gates permit order evaluation");
  assert.equal(liveTradingReadiness({ ...env, UPSTOX_EGRESS_STATIC_IP: "203.0.113.11" }, true).ready, false);
  assert.equal(liveTradingReadiness(env, false).ready, false, "a disconnected Upstox account must remain blocked");
});

test("market session uses India Standard Time and weekdays", () => {
  assert.equal(marketSessionOpen(now), true);
  assert.equal(marketSessionOpen(Date.parse("2026-12-26T05:00:00.000Z")), false);
});

test("BUY requires a fresh quote, funds, broker positions and one-lot limits", () => {
  const common = { settings, readiness: { ready: true }, instrument, quote, funds: { equity: { available_margin: 10000 } }, positions: [], dailyPnl: 0, dailyPnlVerified: true, transactionType: "BUY", orderType: "MARKET", product: "I", quantity: 25, now, env };
  assert.equal(evaluateLiveOrder(common).ok, true);
  assert.equal(evaluateLiveOrder({ ...common, quote: { ...quote, lastTradeTime: now - 30000 } }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, quantity: 50 }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, funds: { equity: { available_margin: 100 } } }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, dailyPnl: -2500, positions: [{ pnl: -2500, net_quantity: 0 }] }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, dailyPnlVerified: false }).ok, false, "missing full-session P&L must fail closed");
  assert.equal(evaluateLiveOrder({ ...common, positions: [{ pnl: 0, net_quantity: 25 }] }).ok, false);
});

test("SELL is limited to verified long quantity", () => {
  const common = { settings, readiness: { ready: true }, instrument, quote, funds: { equity: { available_margin: 10000 } }, positions: [{ pnl: 0, instrument_token: instrument.instrument_key, net_quantity: 25 }], dailyPnl: 0, dailyPnlVerified: true, transactionType: "SELL", orderType: "MARKET", product: "I", quantity: 25, now, env };
  assert.equal(evaluateLiveOrder(common).ok, true);
  assert.equal(evaluateLiveOrder({ ...common, quantity: 50 }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, dailyPnlVerified: false, dailyPnl: null }).ok, true, "verified broker long quantity and a fresh quote must still allow a risk-reducing exit");
});
