import assert from "node:assert/strict";
import testCase from "node:test";
import { evaluateResearchValidation } from "./researchValidation.ts";

function risingCandles(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.5;
    const open = close - 0.2;
    return {
      time: index * 300_000,
      open,
      high: close + 0.3,
      low: open - 0.3,
      close,
      volume: 1000,
      oi: 0,
    };
  });
}

function oscillatingCandles(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.015 + Math.sin(index * 0.8) * 2.5;
    const open = index === 0 ? close : 100 + (index - 1) * 0.015 + Math.sin((index - 1) * 0.8) * 2.5;
    return {
      time: index * 300_000,
      open,
      high: Math.max(open, close) + 0.25,
      low: Math.min(open, close) - 0.25,
      close,
      volume: 1000,
      oi: 0,
    };
  });
}

testCase("research classifier identifies a persistent rising trend", () => {
  const result = evaluateResearchValidation(risingCandles(120));
  assert.equal(result.regime, "TRENDING_UP");
  assert.equal(result.volatility, "NORMAL");
  assert.equal(result.candleCount, 120);
  assert.equal(result.sufficientlyTested, false);
  assert.ok(result.warnings.some((warning) => warning.includes("EMA crossover")));
});

testCase("research benchmark produces separate training and out-of-sample samples", () => {
  const result = evaluateResearchValidation(oscillatingCandles(240));
  assert.equal(result.outOfSampleStart, 168);
  assert.ok(result.training.trades > 0);
  assert.ok(result.outOfSample.trades > 0);
  assert.ok(result.outOfSample.maxDrawdownPoints >= 0);
  assert.ok(result.costBpsPerSide > 0);
});

testCase("research validation fails closed for short candle history", () => {
  const result = evaluateResearchValidation(risingCandles(30));
  assert.equal(result.sufficientlyTested, false);
  assert.equal(result.regime, "TRENDING_UP");
  assert.ok(result.warnings.some((warning) => warning.includes("at least 80 candles")));
});
