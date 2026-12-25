import test from "node:test";
import assert from "node:assert/strict";
import { reduceLivePosition } from "./livePositionStore.js";

const entry = (eventId, quantity, averagePrice) => ({
  type: "ENTRY_FILL", eventId, brokerTradeId: "broker-" + eventId, quantity, averagePrice,
});
const exit = (eventId, quantity, averagePrice) => ({
  type: "EXIT_FILL", eventId, brokerTradeId: "broker-" + eventId, quantity, averagePrice,
});

test("position reducer aggregates partial entry fills using weighted average price", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, entry("entry-0002", 5, 130)).position;
  assert.equal(p.quantity, 15);
  assert.equal(p.averageEntryPrice, 110);
  assert.equal(p.status, "OPEN");
});

test("position reducer makes repeated event IDs idempotent", () => {
  const event = entry("entry-0001", 10, 100);
  const first = reduceLivePosition(null, event).position;
  const duplicate = reduceLivePosition(first, event);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.position.quantity, 10);
});

test("position reducer tracks partial exits and realized P&L from actual fill prices", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 10, 100)).position;
  p = reduceLivePosition(p, { type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 10, requestId: "exit-req-001" }).position;
  p = reduceLivePosition(p, exit("exitfill-001", 4, 125)).position;
  assert.equal(p.quantity, 6);
  assert.equal(p.realizedPnl, 100);
  assert.equal(p.status, "EXIT_PENDING");
  p = reduceLivePosition(p, exit("exitfill-002", 6, 90)).position;
  assert.equal(p.quantity, 0);
  assert.equal(p.realizedPnl, 40);
  assert.equal(p.status, "CLOSED");
});

test("position reducer rejects over-exits and entry fills after exit begins", () => {
  let p = reduceLivePosition(null, entry("entry-0001", 5, 100)).position;
  p = reduceLivePosition(p, { type: "EXIT_REQUESTED", eventId: "request-0001", quantity: 5 }).position;
  assert.throws(() => reduceLivePosition(p, entry("entry-0002", 1, 100)), /after an exit/);
  assert.throws(() => reduceLivePosition(p, exit("exitfill-001", 6, 110)), /exceeds/);
});
