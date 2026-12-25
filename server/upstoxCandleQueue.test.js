import test from "node:test";
import assert from "node:assert/strict";
import { runUpstoxCandleRequest } from "./upstoxCandleQueue.js";

test("serializes candle requests and recovers the queue after a failure", async () => {
  const events = [];
  let active = 0;
  const task = (name, fail = false) => runUpstoxCandleRequest(async () => {
    active += 1;
    events.push(`start:${name}`);
    assert.equal(active, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    events.push(`end:${name}`);
    if (fail) throw new Error("expected test failure");
    return name;
  });

  const results = await Promise.allSettled([task("one"), task("two", true), task("three")]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal(results[2].status, "fulfilled");
  assert.deepEqual(events, [
    "start:one", "end:one",
    "start:two", "end:two",
    "start:three", "end:three",
  ]);
});

test("retries a rate-limited request before releasing the queue", async () => {
  let attempts = 0;
  const result = await runUpstoxCandleRequest(async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("rate limited");
      error.status = 429;
      error.retryAfterMs = 1;
      throw error;
    }
    return "recovered";
  });
  assert.equal(result, "recovered");
  assert.equal(attempts, 2);
});
