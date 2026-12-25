import test from "node:test";
import assert from "node:assert/strict";
import { buildHybridBaselineForecast, FORECAST_HORIZONS_MINUTES, MARKET_CATEGORIES, validateForecastRequest } from "./hybridMlEngine.js";

function makeCandles(count = 80, start = Date.now() - count * 300_000) {
  return Array.from({ length: count }, (_, index) => {
    const close = 1000 * Math.exp(index * 0.0004 + Math.sin(index / 5) * 0.001);
    return { time: start + index * 300_000, open: close * 0.999, high: close * 1.002, low: close * 0.998, close, volume: 1000 + index * 5 };
  });
}

test("shared engine explicitly covers every market category and all three horizons", () => {
  assert.deepEqual(MARKET_CATEGORIES, ["INDEX", "STOCK", "COMMODITY"]);
  assert.deepEqual(FORECAST_HORIZONS_MINUTES, [5, 15, 30]);
  for (const marketCategory of MARKET_CATEGORIES) {
    const result = buildHybridBaselineForecast({ marketCategory, candleInterval: "5m", candles: makeCandles() });
    assert.equal(result.marketCategory, marketCategory);
    assert.equal(result.status, "experimental");
    assert.deepEqual(result.forecasts.map((item) => item.horizonMinutes), [5, 15, 30]);
    assert.ok(result.forecasts.every((item) => item.interval95.lower <= item.pointEstimate && item.pointEstimate <= item.interval95.upper));
    assert.equal(result.trainingStatus, "NOT_TRAINED");
  }
});

test("missing or invalid data fails closed without fabricating forecasts", () => {
  const missing = buildHybridBaselineForecast({ marketCategory: "INDEX", candleInterval: "5m", candles: [] });
  assert.equal(missing.status, "unavailable");
  assert.deepEqual(missing.forecasts, []);
  assert.equal(validateForecastRequest({ marketCategory: "CRYPTO", candleInterval: "5m", candles: makeCandles() }).ok, false);
  assert.equal(validateForecastRequest({ marketCategory: "INDEX", candleInterval: "15m", candles: makeCandles() }).ok, false);
});

test("rejects unordered, malformed, and future-dated candles", () => {
  const ordered = makeCandles();
  const unordered = ordered.slice();
  [unordered[2], unordered[3]] = [unordered[3], unordered[2]];
  assert.equal(validateForecastRequest({ marketCategory: "STOCK", candleInterval: "5m", candles: unordered }).ok, false);
  const malformed = ordered.slice();
  malformed[10] = { ...malformed[10], high: 1 };
  assert.equal(validateForecastRequest({ marketCategory: "COMMODITY", candleInterval: "5m", candles: malformed }).ok, false);
  const future = ordered.slice();
  future[future.length - 1] = { ...future.at(-1), time: Date.now() + 120_000 };
  assert.equal(validateForecastRequest({ marketCategory: "INDEX", candleInterval: "5m", candles: future }).ok, false);
});

test("stale observations are marked unavailable rather than signaled", () => {
  const oldCandles = makeCandles(80, Date.now() - 24 * 60 * 60_000);
  const result = buildHybridBaselineForecast({ marketCategory: "COMMODITY", candleInterval: "5m", candles: oldCandles });
  assert.equal(result.status, "unavailable");
  assert.ok(result.forecasts.every((item) => item.signal === "UNAVAILABLE" && item.status === "STALE_DATA"));
});
