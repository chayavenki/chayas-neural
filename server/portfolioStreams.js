import { createHash } from "node:crypto";

function send(client, value, WebSocket) {
  if (client.socket.readyState === WebSocket.OPEN) {
    client.socket.send(JSON.stringify(value));
  }
}

export function createPortfolioStreamManager({
  WebSocket,
  onUpdate = () => {},
  logger = console,
  idleTimeoutMs = 30_000,
}) {
  const streams = new Map();

  function isCurrent(stream) {
    return streams.get(stream.uid) === stream && !stream.closing;
  }

  function broadcast(stream, value) {
    for (const client of stream.clients) send(client, value, WebSocket);
  }

  function stopStream(stream, closeClients = false) {
    if (stream.closing) return;
    stream.closing = true;
    clearTimeout(stream.retryTimer);
    clearTimeout(stream.idleTimer);
    if (streams.get(stream.uid) === stream) streams.delete(stream.uid);
    if (closeClients) {
      for (const client of stream.clients) {
        client.portfolioStream = null;
        client.socket.close(1012, "Upstox credentials changed");
      }
    }
    stream.clients.clear();
    const socket = stream.socket;
    stream.socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close(1000, "No active portfolio subscribers");
    }
  }

  function connect(stream) {
    if (!isCurrent(stream) || stream.socket || stream.clients.size === 0) return;
    broadcast(stream, { type: "portfolio_status", status: "connecting" });
    const url = "wss://api.upstox.com/v2/feed/portfolio-stream-feed?update_types=order%2Cposition%2Cholding";
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${stream.token}`, Accept: "*/*" },
      followRedirects: true,
      handshakeTimeout: 15_000,
      maxPayload: 2 * 1024 * 1024,
    });
    stream.socket = socket;
    socket.on("open", () => {
      if (!isCurrent(stream) || stream.socket !== socket) return;
      stream.retryCount = 0;
      broadcast(stream, { type: "portfolio_status", status: "connected" });
    });
    socket.on("message", (raw) => {
      if (!isCurrent(stream)) return;
      try {
        const update = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
        if (!update || typeof update !== "object" || Array.isArray(update)) return;
        onUpdate(stream.uid, update);
        broadcast(stream, { type: "portfolio_update", update, receivedAt: Date.now() });
      } catch (error) {
        logger.error("Could not decode an Upstox portfolio update:", error.message);
        broadcast(stream, { type: "portfolio_status", status: "error" });
      }
    });
    socket.on("error", (error) => {
      logger.error("Upstox portfolio stream error:", error.message);
      broadcast(stream, { type: "portfolio_status", status: "error" });
    });
    socket.on("close", (code) => {
      if (stream.socket === socket) stream.socket = null;
      if (!isCurrent(stream)) return;
      broadcast(stream, { type: "portfolio_status", status: "disconnected", code });
      if (stream.clients.size > 0 && stream.retryCount < 8) {
        const delay = Math.min(30_000, 1000 * (2 ** stream.retryCount));
        stream.retryCount += 1;
        stream.retryTimer = setTimeout(() => connect(stream), delay);
      }
    });
  }

  function attach(client, token) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    let stream = streams.get(client.uid);
    if (stream && stream.tokenHash !== tokenHash) {
      stopStream(stream, true);
      stream = null;
    }
    if (!stream) {
      stream = {
        uid: client.uid,
        token,
        tokenHash,
        socket: null,
        clients: new Set(),
        retryTimer: null,
        retryCount: 0,
        idleTimer: null,
        closing: false,
      };
      streams.set(client.uid, stream);
    }
    clearTimeout(stream.idleTimer);
    stream.idleTimer = null;
    client.portfolioStream = stream;
    stream.clients.add(client);
    connect(stream);
    return stream;
  }

  function detach(client) {
    const stream = client.portfolioStream;
    if (!stream) return;
    client.portfolioStream = null;
    stream.clients.delete(client);
    if (stream.clients.size === 0) {
      stream.idleTimer = setTimeout(() => stopStream(stream), idleTimeoutMs);
    }
  }

  function stopAll() {
    for (const stream of streams.values()) stopStream(stream, true);
  }

  return { attach, detach, stopAll };
}
