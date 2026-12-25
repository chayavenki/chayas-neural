import test from "node:test";
import assert from "node:assert/strict";
import { createLiveIndexExitRuntime } from "./liveIndexExitRuntime.js";

function memoryFirestore(documents) {
  const docs = new Map(Object.entries(documents));
  return {
    docs,
    collection(name) {
      return {
        where(field, operator, value) {
          return {
            limit(maximum) {
              return {
                async get() {
                  const prefix = `${name}/`;
                  const rows = [...docs.entries()].filter(([path, data]) =>
                    path.startsWith(prefix) && path.split("/").length === 2
                    && (operator !== "==" || data?.[field] === value)).slice(0, maximum);
                  return { docs: rows.map(([path, data]) => ({
                    id: path.slice(prefix.length), data: () => data,
                  })) };
                },
              };
            },
          };
        },
      };
    },
  };
}

const now = Date.parse("2026-12-28T10:00:00+05:30");
const position = {
  uid: "user-1", positionId: "position-1", status: "OPEN", quantity: 25,
  averageEntryPrice: 100, stopPrice: 90, targetPrice: 130,
  strategyPlan: { riskPerUnit: 10, targetR: 3 },
  contract: { instrumentKey: "NSE_FO|OPT1", optionType: "CE", segment: "NSE_FO", lotSize: 25 },
};

test("exit runtime monitors only durable bot positions and emits stop-loss signals from fresh broker quotes", async () => {
  const db = memoryFirestore({ "liveTradingPositions/user-1__position-1": position });
  let quoteCalls = 0;
  const broker = {
    async getMarketQuotes(_token, keys) {
      quoteCalls += 1;
      assert.deepEqual(keys, ["NSE_FO|OPT1"]);
      return { "NSE_FO|OPT1": {
        instrumentKey: "NSE_FO|OPT1", lastPrice: 85, lastTradeTime: now - 1000,
      } };
    },
    async getPositions() { return [{ instrument_token: "NSE_FO|OPT1", net_quantity: 25 }]; },
  };
  const runtime = createLiveIndexExitRuntime({ db, broker, now: () => now });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough",
    authorization: { liveExitEnabled: true }, assertLease: async () => {},
  });
  assert.equal(result.status, "EXIT_SIGNAL");
  assert.equal(result.decisions[0].action, "EXIT");
  assert.equal(result.decisions[0].reasonCode, "STOP_LOSS");
  assert.equal(result.decisions[0].execution.status, "DISABLED");
  assert.equal(quoteCalls, 1);
});

test("exit runtime holds on stale quotes and skips positions already exiting", async () => {
  const exiting = { ...position, status: "EXIT_PENDING" };
  const db = memoryFirestore({
    "liveTradingPositions/user-1__position-1": exiting,
  });
  let quoteCalls = 0;
  const broker = {
    async getMarketQuotes() { quoteCalls += 1; return {}; },
    async getPositions() { return []; },
  };
  const runtime = createLiveIndexExitRuntime({ db, broker, now: () => now });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough",
    authorization: { liveExitEnabled: true }, assertLease: async () => {},
  });
  assert.equal(result.status, "NO_OPEN_POSITIONS");
  assert.equal(quoteCalls, 0);
});

test("exit runtime does not call broker outside market hours", async () => {
  const db = memoryFirestore({ "liveTradingPositions/user-1__position-1": position });
  let calls = 0;
  const runtime = createLiveIndexExitRuntime({
    db, broker: { async getMarketQuotes() { calls += 1; }, async getPositions() { calls += 1; } },
    now: () => Date.parse("2026-12-26T18:00:00+05:30"),
  });
  const result = await runtime({
    uid: "user-1", workerId: "worker-1", fencingToken: 2,
    token: "authenticated-upstox-token-long-enough",
    authorization: { liveExitEnabled: true }, assertLease: async () => {},
  });
  assert.equal(result.status, "MARKET_CLOSED");
  assert.equal(calls, 0);
});
