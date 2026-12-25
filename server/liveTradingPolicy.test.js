import test from "node:test";
import assert from "node:assert/strict";
import { evaluateLiveOrder, liveTradingReadiness, marketSessionOpen } from "./liveTradingPolicy.js";

const now = Date.parse("2026-12-28T05:00:00.000Z");
const env = {
  LIVE_TRADING_ENABLED: "true", LIVE_TRADING_AUTOMATION_ENABLED: "true",
  LIVE_TRADING_SERVER_WORKER_READY: "true", UPSTOX_STATIC_IP_VERIFIED: "true",
  UPSTOX_EGRESS_STATIC_IP: "203.0.113.10", UPSTOX_REGISTERED_STATIC_IP: "203.0.113.10",
};
const instrument = { instrument_key: "NSE_FO|TEST", segment: "NSE_FO", lot_size: 25 };
const quote = { lastPrice: 100, lastTradeTime: now };
const settings = { enabled: true, mode: "AUTO" };

test("readiness fails closed until server worker and static IP are verified", () => {
  assert.equal(liveTradingReadiness({}, true).ready, false);
  assert.equal(liveTradingReadiness({ ...env, LIVE_TRADING_SERVER_WORKER_READY: "false" }, true).ready, false);
  assert.equal(liveTradingReadiness(env, true).ready, false, "an environment flag must not impersonate an implemented worker");
  assert.ok(liveTradingReadiness(env, true).reasons.some((reason) => reason.includes("worker")));
  assert.equal(liveTradingReadiness({ ...env, UPSTOX_EGRESS_STATIC_IP: "203.0.113.11" }, true).ready, false);
});

test("market session uses India Standard Time and weekdays", () => {
  assert.equal(marketSessionOpen(now), true);
  assert.equal(marketSessionOpen(Date.parse("2026-12-26T05:00:00.000Z")), false);
});

test("BUY requires a fresh quote, funds, broker positions and one-lot limits", () => {
  const common = { settings, readiness: { ready: true }, instrument, quote, funds: { equity: { available_margin: 10000 } }, positions: [], dailyPnl: 0, dailyPnlVerified: true, transactionType: "BUY", orderType: "MARKET", product: "I", quantity: 25, now, env, marketHolidays: [], marketCalendarVerified: true };
  assert.equal(evaluateLiveOrder(common).ok, true);
  assert.equal(evaluateLiveOrder({ ...common, marketCalendarVerified: false }).ok, false);
  assert.equal(evaluateLiveOrder({ ...common, marketHolidays: [{ date: "2026-12-28", holiday_type: "TRADING_HOLIDAY", closed_exchanges: ["NFO"], open_exchanges: [] }] }).ok, false);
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


test("market calendar blocks exchange holidays and honors special trading sessions", () => {
  const monday = Date.parse("2026-12-28T05:00:00.000Z");
  const holiday = [{
    date: "2026-12-28", holiday_type: "TRADING_HOLIDAY",
    closed_exchanges: ["NFO", "BFO"], open_exchanges: [],
  }];
  assert.equal(marketSessionOpen(monday, "NSE_FO", holiday), false);
  const saturday = Date.parse("2026-12-26T05:00:00.000Z");
  const special = [{
    date: "2026-12-26", holiday_type: "SPECIAL_TIMING", closed_exchanges: ["BFO"],
    open_exchanges: [{ exchange: "NFO", start_time: saturday - 60_000, end_time: saturday + 60 * 60_000 }],
  }];
  assert.equal(marketSessionOpen(saturday, "NSE_FO", special), true);
  assert.equal(marketSessionOpen(saturday, "BSE_FO", special), false);
  assert.equal(marketSessionOpen(saturday + 2 * 60 * 60_000, "NSE_FO", special), false);
});
