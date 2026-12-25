import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStrategyGates, rankOptionCandidates } from "./strategyGateEngine.js";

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
  assert.equal(result.gates.every((item) => !item.pass), true);
});

test("unsupported market group or direction is rejected", () => {
  const result = evaluateStrategyGates({ group: "crypto", side: "BUY" }, 1_800_000_000_000);
  assert.equal(result.qualified, false);
  assert.equal(result.gates[0].name, "REQUEST");
});

test("backend option ranking keeps the nearest expiry and ranks provider OI/volume", () => {
  const now = Date.parse("2026-12-26T10:00:00+05:30");
  const instruments = [
    { instrumentKey: "ABC-CE-NEAR", group: "stocks", optionType: "CE", expiry: "2026-12-31", underlyingSymbol: "ABC", symbol: "ABC CE", name: "ABC" },
    { instrumentKey: "ABC-PE-NEAR", group: "stocks", optionType: "PE", expiry: "2026-12-31", underlyingSymbol: "ABC", symbol: "ABC PE", name: "ABC" },
    { instrumentKey: "ABC-CE-FAR", group: "stocks", optionType: "CE", expiry: "2027-01-28", underlyingSymbol: "ABC", symbol: "ABC CE", name: "ABC" },
    { instrumentKey: "XYZ-CE-NEAR", group: "stocks", optionType: "CE", expiry: "2026-12-31", underlyingSymbol: "XYZ", symbol: "XYZ CE", name: "XYZ" },
  ];
  const quote = (oi, previousOpenInterest, volume) => ({
    receivedAt: now - 1_000, openInterest: oi, previousOpenInterest, volume,
  });
  const ranked = rankOptionCandidates(instruments, {
    "ABC-CE-NEAR": quote(120_000, 100_000, 50_000),
    "ABC-PE-NEAR": quote(105_000, 100_000, 30_000),
    "ABC-CE-FAR": quote(500_000, 100_000, 200_000),
    "XYZ-CE-NEAR": quote(130_000, 100_000, 80_000),
  }, "stocks", 10, now);
  assert.deepEqual(ranked.map((item) => item.instrumentKey), ["XYZ-CE-NEAR", "ABC-CE-NEAR"]);
});
