import test from "node:test";
import assert from "node:assert/strict";
import type { Candle, OptionLeg, OptionStrike } from "../market";
import { rankAllOptionContracts } from "./optionSelectionEngine.ts";

function candles(): Candle[] {
  return Array.from({ length: 60 }, (_, index) => {
    const close = 100 + index * 0.8;
    return {
      time: index * 300_000,
      open: close - 0.2,
      high: close + 0.5,
      low: close - 0.5,
      close,
      volume: index > 54 ? 2_000 : 1_000,
      oi: 10_000,
    };
  });
}

function leg(instrumentKey: string, delta: number): OptionLeg {
  return {
    instrumentKey, ltp: 120, volume: 5_000, oi: 25_000, previousOi: 24_000, changeInOi: 1_000,
    bid: 119, bidQuantity: 10, ask: 121, askQuantity: 10,
    delta, gamma: 0.004, theta: -1.2, vega: 0.8, iv: 22,
  };
}

test("ranks every eligible CE and PE contract without a top-N cap", () => {
  const rows: OptionStrike[] = [
    { strike: 100, expiry: "2027-01-28", call: leg("CE100", 0.5), put: leg("PE100", -0.5) },
    { strike: 110, expiry: "2027-01-28", call: leg("CE110", 0.4), put: leg("PE110", -0.4) },
  ];
  const result = rankAllOptionContracts(rows, candles());
  assert.equal(result.length, 4);
  assert.deepEqual(new Set(result.map((item) => item.instrumentKey)), new Set(["CE100", "PE100", "CE110", "PE110"]));
  assert.ok(result.every((item) => item.score >= 0 && item.score <= 100));
  assert.ok(result.every((item, index) => index === 0 || result[index - 1].score >= item.score));
  assert.ok(result.every((item) => item.technicalAvailable && item.technicalScore !== null));
});

test("does not fabricate missing Greeks or premium values", () => {
  const incomplete = { ...leg("CE100", 0.5), vega: null };
  const rows: OptionStrike[] = [{
    strike: 100,
    expiry: "2027-01-28",
    call: incomplete,
    put: { ...leg("PE100", -0.5), ltp: null },
  }];
  assert.deepEqual(rankAllOptionContracts(rows, candles()), []);
});

test("keeps a Greeks/liquidity ranking visible when underlying history is unavailable", () => {
  const rows: OptionStrike[] = [{
    strike: 100,
    expiry: "2027-01-28",
    call: leg("CE100", 0.5),
    put: null,
  }];
  const [candidate] = rankAllOptionContracts(rows, []);
  assert.equal(candidate.technicalAvailable, false);
  assert.equal(candidate.technicalScore, null);
  assert.ok(candidate.reasons.includes("Underlying 5-minute technical history unavailable"));
});
