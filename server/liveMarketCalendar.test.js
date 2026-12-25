import test from "node:test";
import assert from "node:assert/strict";
import { createLiveMarketCalendar } from "./liveMarketCalendar.js";

const holidayRows = [{
  date: "2026-12-25", holiday_type: "TRADING_HOLIDAY",
  closed_exchanges: ["NFO", "BFO"], open_exchanges: [],
}];

test("market calendar validates and caches Upstox exchange holiday data", async () => {
  let now = Date.parse("2026-12-26T05:00:00.000Z");
  let calls = 0;
  const load = createLiveMarketCalendar({
    broker: { async getMarketHolidays() { calls += 1; return holidayRows; } },
    now: () => now,
    ttlMs: 60_000,
  });
  const first = await load({ token: "authenticated-token" });
  now += 30_000;
  const second = await load({ token: "authenticated-token" });
  assert.equal(first.verified, true);
  assert.deepEqual(first.holidays[0].closed_exchanges, ["NFO", "BFO"]);
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.equal(calls, 1);
});

test("market calendar fails closed on malformed holiday or exchange timing data", async () => {
  const load = createLiveMarketCalendar({
    broker: { async getMarketHolidays() {
      return [{
        date: "2026-12-25", holiday_type: "SPECIAL_TIMING",
        closed_exchanges: [], open_exchanges: [{ exchange: "NFO", start_time: "bad", end_time: 100 }],
      }];
    } },
  });
  await assert.rejects(() => load({ token: "authenticated-token" }), /invalid exchange timings/);
});

test("market calendar refreshes when the India calendar year changes", async () => {
  let now = Date.parse("2026-12-31T18:30:00.000Z");
  const years = [];
  const load = createLiveMarketCalendar({
    broker: { async getMarketHolidays() { years.push(new Date(now).getUTCFullYear()); return []; } },
    now: () => now,
  });
  await load({ token: "authenticated-token" });
  now = Date.parse("2027-01-01T00:00:00.000Z");
  const result = await load({ token: "authenticated-token" });
  assert.equal(result.year, "2027");
  assert.equal(years.length, 2);
});
