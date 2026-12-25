import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStrategyGates } from "./strategyGateEngine.js";

test("strategy gates fail closed when market evidence is missing", () => {
  const result = evaluateStrategyGates({
    group: "stocks",
    side: "LONG",
    quote: null,
    candles: [],
    dailyCandles: [],
    model: null,
    risk: null,
  }, 1_800_000_000_000);
  assert.equal(result.qualified, false);
  assert.deepEqual(result.gates.map((item) => item.name), [
    "QUOTE_FRESHNESS", "OI_VOLUME", "ICT_STRUCTURE", "DAILY_TREND", "NEURAL_LOGISTIC", "PAPER_RISK",
  ]);
  assert.equal(result.gates.every((item) => !item.pass), false);
});

test("unsupported market group or direction is rejected", () => {
  const result = evaluateStrategyGates({ group: "crypto", side: "BUY" }, 1_800_000_000_000);
  assert.equal(result.qualified, false);
  assert.equal(result.gates[0].name, "REQUEST");
});
