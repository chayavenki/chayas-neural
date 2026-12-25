import test from "node:test";
import assert from "node:assert/strict";
import { updatePersistedFiveIndexModels } from "./liveIndexModelState.js";
import { FIVE_INDEXES } from "./liveIndexMarketData.js";

function memoryFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));
  return {
    docs,
    collection(name) {
      return {
        doc(id) {
          const path = `${name}/${id}`;
          return {
            path,
            async get() {
              const value = docs.get(path);
              return {
                exists: value !== undefined,
                data: () => value,
                get: (field) => value?.[field],
              };
            },
          };
        },
      };
    },
    async runTransaction(callback) {
      const writes = [];
      const tx = {
        async get(ref) {
          const value = docs.get(ref.path);
          return { exists: value !== undefined, data: () => value, get: (field) => value?.[field] };
        },
        set(ref, value) { writes.push([ref.path, structuredClone(value)]); },
      };
      const result = await callback(tx);
      for (const [path, value] of writes) docs.set(path, value);
      return result;
    },
  };
}

function snapshots(now, { stale = false } = {}) {
  return Object.fromEntries(FIVE_INDEXES.map((index) => [index.symbol, {
    quoteFresh: !stale,
    quote: { lastPrice: 25_000, lastTradeTime: now, receivedAt: now },
  }]));
}

test("five-index model state is persisted per UID and instrument under the worker lease", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 4, expiresAt: 9999999999999 },
  });
  const now = 1_800_000_000_000;
  const first = await updatePersistedFiveIndexModels({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 4, snapshots: snapshots(now), now,
  });
  assert.equal(Object.keys(first).length, 5);
  for (const index of FIVE_INDEXES) {
    assert.equal(first[index.instrumentKey].observedTicks, 1);
    const matching = [...db.docs.entries()].find(([path, value]) =>
      path.startsWith("liveIndexModelStates/") && value.instrumentKey === index.instrumentKey);
    assert.ok(matching);
    assert.equal(matching[1].uid, "user-1");
  }
});

test("five-index model state restores previous weights and ignores duplicate quote ticks", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 4, expiresAt: 9999999999999 },
  });
  const now = 1_800_000_000_000;
  const first = await updatePersistedFiveIndexModels({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 4, snapshots: snapshots(now), now,
  });
  const second = await updatePersistedFiveIndexModels({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 4, snapshots: snapshots(now), now: now + 1000,
  });
  assert.equal(second[FIVE_INDEXES[0].instrumentKey].observedTicks, first[FIVE_INDEXES[0].instrumentKey].observedTicks);
});

test("five-index model state refuses to persist after lease fencing changes", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 5, expiresAt: 9999999999999 },
  });
  await assert.rejects(() => updatePersistedFiveIndexModels({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 4,
    snapshots: snapshots(1_800_000_000_000), now: 1_800_000_000_000,
  }), /lease\/fencing token is stale/);
});

test("stale index quotes do not train or persist tick models", async () => {
  const db = memoryFirestore({
    "liveTradingWorkerLeases/user-1": { owner: "worker-1", fencingToken: 4, expiresAt: 9999999999999 },
  });
  const result = await updatePersistedFiveIndexModels({
    db, uid: "user-1", workerId: "worker-1", fencingToken: 4,
    snapshots: snapshots(1_800_000_000_000, { stale: true }), now: 1_800_000_000_000,
  });
  assert.equal(result[FIVE_INDEXES[0].instrumentKey].observedTicks, 0);
  assert.equal([...db.docs.keys()].filter((key) => key.startsWith("liveIndexModelStates/")).length, 0);
});
