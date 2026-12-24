import assert from "node:assert/strict";
import testCase from "node:test";
import { evaluateIctStructure, PaperTradeStructureLearner } from "./ictStructureEngine.ts";
import { getIndianCommodityMarketSession } from "./modelOrchestrator.ts";

function bullishSweepCandles() {
  const candles = Array.from({ length: 34 }, (_, index) => {
    const base = 100 + index * 0.01;
    return {
      time: index * 300_000,
      open: base + 0.1,
      high: base + 0.5,
      low: base - 0.5,
      close: base - 0.1,
      volume: 1000,
      oi: 0,
    };
  });
  candles.push({
    time: 34 * 300_000,
    open: 97,
    high: 103,
    low: 95,
    close: 102,
    volume: 5000,
    oi: 0,
  });
  return candles;
}

testCase("ICT engine confirms a completed bullish sweep and displacement", () => {
  const result = evaluateIctStructure(bullishSweepCandles(), 102);
  assert.equal(result.ready, true);
  assert.equal(result.flags.liquiditySweep, true);
  assert.equal(result.flags.displacement, true);
  assert.equal(result.flags.marketStructureShift, true);
  assert.equal(result.action, "LONG");
  assert.equal(result.features.length, 10);
});

testCase("ICT engine fails closed when candle history is insufficient", () => {
  const result = evaluateIctStructure(bullishSweepCandles().slice(0, 20), 100);
  assert.equal(result.ready, false);
  assert.equal(result.action, "HOLD");
});

testCase("paper learner updates only from valid closed-trade outcomes", () => {
  const learner = new PaperTradeStructureLearner();
  const features = evaluateIctStructure(bullishSweepCandles(), 102).features;
  learner.observe(features, 1500);
  assert.equal(learner.snapshot().samples, 1);
  assert.equal(learner.snapshot().wins, 1);
  learner.observe([1, 2], -500);
  assert.equal(learner.snapshot().samples, 1);
});


testCase("MCX scheduled session uses extended evening hours in winter", () => {
  const session = getIndianCommodityMarketSession(Date.parse("2026-11-02T18:10:00.000Z")); // 23:40 IST
  assert.equal(session.isLive, true);
  assert.equal(session.nextOpenLabel, "Closes at 23:55 IST");
});

testCase("MCX scheduled session uses summer close and excludes weekends", () => {
  const summerEvening = getIndianCommodityMarketSession(Date.parse("2026-07-06T18:10:00.000Z")); // 23:40 IST
  const sunday = getIndianCommodityMarketSession(Date.parse("2026-07-05T05:00:00.000Z")); // Sunday 10:30 IST
  assert.equal(summerEvening.isLive, false);
  assert.equal(sunday.isLive, false);
});
