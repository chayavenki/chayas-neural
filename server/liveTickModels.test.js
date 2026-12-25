import test from "node:test";
import assert from "node:assert/strict";
import { LiveTickModels } from "./liveTickModels.js";

test("server tick models mature labels and publish neural/logistic probabilities", () => {
  const model = new LiveTickModels("NSE_INDEX|Nifty 50");
  let snapshot;
  const start = 1_800_000_000_000;
  for (let index = 0; index < 140; index += 1) {
    snapshot = model.observe(25_000 + index * 0.1, start + index * 1_000);
  }
  assert.ok(snapshot.labeledSamples >= 100);
  assert.ok(snapshot.neuralUpProbability >= 0 && snapshot.neuralUpProbability <= 1);
  assert.ok(snapshot.logisticUpProbability >= 0 && snapshot.logisticUpProbability <= 1);
  assert.ok(snapshot.observedTicks >= 140);
});

test("server tick model state can be exported and restored for the same instrument", () => {
  const model = new LiveTickModels("NSE_INDEX|Nifty 50");
  const start = 1_800_000_000_000;
  for (let index = 0; index < 140; index += 1) {
    model.observe(25_000 + index * 0.1, start + index * 1_000);
  }
  const state = model.exportState();
  const restored = new LiveTickModels("NSE_INDEX|Nifty 50");
  restored.restoreState(state);
  assert.equal(restored.snapshot().labeledSamples, model.snapshot().labeledSamples);
  assert.equal(restored.exportState().sampleHistory.length, state.sampleHistory.length);
  let next;
  for (let index = 140; index <= 156; index += 1) {
    next = restored.observe(25_000 + index * 0.1, start + index * 1_000);
  }
  assert.ok(next.neuralUpProbability >= 0 && next.neuralUpProbability <= 1);
});

test("server tick model rejects invalid and cross-instrument persisted state", () => {
  const model = new LiveTickModels("NSE_INDEX|Nifty 50");
  assert.throws(() => model.restoreState({ version: 1, instrumentKey: "BSE_INDEX|SENSEX" }), /invalid or belongs/);
  assert.equal(model.observe(Number.NaN, 1).observedTicks, 0);
  assert.equal(model.observe(100, Number.NaN).observedTicks, 0);
});

test("server tick model ignores out-of-order observations", () => {
  const model = new LiveTickModels("NSE_INDEX|Nifty 50");
  model.observe(100, 1000);
  const snapshot = model.observe(99, 500);
  assert.equal(snapshot.observedTicks, 1);
  assert.equal(snapshot.lastTickAt, 1000);
});
