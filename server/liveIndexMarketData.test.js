import test from "node:test";
import assert from "node:assert/strict";
import { fetchFiveIndexMarketData, FIVE_INDEXES } from "./liveIndexMarketData.js";

const now = Date.parse("2026-12-26T10:00:00+05:30");
const token = "authenticated-upstox-token-that-is-long-enough";
function candleRows(count, intervalMs, startAt, daily = false) {
  return Array.from({ length: count }, (_, index) => {
    const time = startAt - (count - index) * intervalMs;
    const stamp = new Date(time).toISOString();
    const close = 25000 + index;
    return [stamp, close - 2, close + 3, close - 4, close, 1000, 5000];
  });
}

function brokerFixture({ staleKey = null } = {}) {
  const intraday = candleRows(60, 5 * 60_000, now);
  const daily = candleRows(25, 24 * 60 * 60_000, Date.parse("2026-12-25T10:00:00+05:30"));
  return {
    async getMarketQuotes(_token, keys) {
      return Object.fromEntries(keys.filter((key) => key !== staleKey).map((key) => [key, {
        instrumentKey: key, lastPrice: 25000, lastTradeTime: now - 1000, receivedAt: now,
      }]));
    },
    async getIntradayCandles() { return intraday.slice(-3); },
    async getHistoricalCandles(_token, _key, options) {
      if (options.unit === "minutes") return intraday;
      return daily;
    },
  };
}

test("five-index market pipeline returns authenticated, completed and sufficiently deep snapshots", async () => {
  const result = await fetchFiveIndexMarketData({ broker: brokerFixture(), token, now });
  assert.equal(Object.keys(result.snapshots).length, 5);
  for (const index of FIVE_INDEXES) {
    const snapshot = result.snapshots[index.symbol];
    assert.equal(snapshot.status, "READY");
    assert.equal(snapshot.quoteFresh, true);
    assert.ok(snapshot.candles5m.length >= 60);
    assert.ok(snapshot.candles1d.length >= 20);
    assert.ok(snapshot.candles5m.every((bar) => bar.time + 5 * 60_000 <= now));
  }
  assert.equal(result.sessionDate, "2026-12-26");
});

test("five-index market pipeline marks missing index quotes as WAITING_DATA", async () => {
  const result = await fetchFiveIndexMarketData({
    broker: brokerFixture({ staleKey: "BSE_INDEX|SENSEX" }), token, now,
  });
  assert.equal(result.snapshots.SENSEX.status, "WAITING_DATA");
  assert.match(result.snapshots.SENSEX.reason, /quote is missing/);
  assert.equal(result.snapshots.NIFTY.status, "READY");
});

test("five-index market pipeline rejects missing authenticated market-data dependencies", async () => {
  await assert.rejects(() => fetchFiveIndexMarketData({ broker: {}, token }), /authenticated Upstox broker/);
});


test("five-index collector refreshes quotes but reuses candle history within the cache window", async () => {
  let quoteCalls = 0;
  let candleCalls = 0;
  const base = now;
  const broker = {
    async getMarketQuotes(_token, keys) {
      quoteCalls += 1;
      return Object.fromEntries(keys.map((key) => [key, {
        instrumentKey: key, lastPrice: 25000, lastTradeTime: base - 1000,
      }]));
    },
    async getIntradayCandles() { candleCalls += 1; return candleRows(60, 5 * 60_000, base); },
    async getHistoricalCandles(_token, _key, options) {
      candleCalls += 1;
      return options.unit === "minutes"
        ? candleRows(60, 5 * 60_000, base)
        : candleRows(25, 24 * 60 * 60_000, Date.parse("2026-12-25T10:00:00+05:30"));
    },
  };
  const cache = new Map();
  await fetchFiveIndexMarketData({ broker, token, now: base, candleCache: cache });
  await fetchFiveIndexMarketData({ broker, token, now: base + 1000, candleCache: cache });
  assert.equal(quoteCalls, 2);
  assert.equal(candleCalls, 15);
  await fetchFiveIndexMarketData({ broker, token, now: base + 61_000, candleCache: cache });
  assert.equal(candleCalls, 30);
});
