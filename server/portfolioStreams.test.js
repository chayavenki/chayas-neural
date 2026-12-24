import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPortfolioStreamManager } from "./portfolioStreams.js";

class FakeUpstreamSocket extends EventEmitter {
  static OPEN = 1;
  static CLOSING = 2;
  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    FakeUpstreamSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeUpstreamSocket.OPEN;
    this.emit("open");
  }

  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", code);
  }
}

class FakeClientSocket {
  static OPEN = 1;
  readyState = FakeClientSocket.OPEN;
  messages = [];

  send(value) {
    this.messages.push(JSON.parse(value));
  }

  close() {
    this.readyState = 3;
  }
}

test("portfolio updates are isolated by authenticated user and forwarded to their browser", () => {
  FakeUpstreamSocket.instances = [];
  const received = [];
  const manager = createPortfolioStreamManager({
    WebSocket: FakeUpstreamSocket,
    onUpdate(uid, update) {
      received.push({ uid, update });
    },
    logger: { error() {} },
  });
  const first = { uid: "user-1", socket: new FakeClientSocket() };
  const second = { uid: "user-2", socket: new FakeClientSocket() };

  manager.attach(first, "token-one");
  manager.attach(second, "token-two");

  assert.equal(FakeUpstreamSocket.instances.length, 2);
  const [firstStream, secondStream] = FakeUpstreamSocket.instances;
  assert.match(firstStream.url, /portfolio-stream-feed/);
  assert.match(firstStream.url, /update_types=order%2Cposition%2Cholding/);
  assert.equal(firstStream.options.headers.Authorization, "Bearer token-one");
  assert.equal(secondStream.options.headers.Authorization, "Bearer token-two");

  firstStream.open();
  firstStream.emit("message", Buffer.from(JSON.stringify({
    update_type: "order",
    order_id: "order-123",
    status: "complete",
    user_id: "broker-user-1",
  })));

  assert.deepEqual(received, [{
    uid: "user-1",
    update: {
      update_type: "order",
      order_id: "order-123",
      status: "complete",
      user_id: "broker-user-1",
    },
  }]);
  assert.equal(first.socket.messages.some((message) => message.type === "portfolio_update"), true);
  assert.equal(second.socket.messages.some((message) => message.type === "portfolio_update"), false);

  manager.stopAll();
});

test("tabs for one user share a single portfolio stream", () => {
  FakeUpstreamSocket.instances = [];
  const manager = createPortfolioStreamManager({
    WebSocket: FakeUpstreamSocket,
    logger: { error() {} },
  });
  const firstTab = { uid: "user-1", socket: new FakeClientSocket() };
  const secondTab = { uid: "user-1", socket: new FakeClientSocket() };

  manager.attach(firstTab, "same-token");
  manager.attach(secondTab, "same-token");

  assert.equal(FakeUpstreamSocket.instances.length, 1);
  manager.stopAll();
});
