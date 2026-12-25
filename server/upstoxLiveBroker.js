const API_BASE = "https://api.upstox.com";
const HFT_BASE = "https://api-hft.upstox.com";

function normalizeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

async function requestJson(fetchImpl, url, token, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload?.errors?.[0]?.message ?? payload?.message ?? `Upstox request failed (${response.status}).`;
    const error = new Error(String(message).slice(0, 240));
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return normalizeObject(payload);
}

function requireToken(token) {
  if (typeof token !== "string" || token.length < 20) throw new Error("A valid Upstox access token is required.");
}

export function createUpstoxLiveBroker({ fetchImpl = fetch } = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");

  async function getStaticIp(token) {
    requireToken(token);
    return requestJson(fetchImpl, `${API_BASE}/v2/user/ip`, token);
  }

  async function getOptionQuote(token, instrumentKey) {
    requireToken(token);
    if (typeof instrumentKey !== "string" || !instrumentKey.trim()) throw new Error("instrumentKey is required.");
    const query = new URLSearchParams({ instrument_key: instrumentKey.trim() });
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/market-quote/quotes?${query}`, token);
    const raw = result.data?.[instrumentKey.trim()] ?? Object.values(normalizeObject(result.data))[0];
    if (!raw || !Number.isFinite(Number(raw.last_price))) throw new Error("Upstox did not return a usable option quote.");
    const rawTime = raw.last_trade_time ?? raw.last_trade_time_ms;
    const numericTime = Number(rawTime);
    const lastTradeTime = Number.isFinite(numericTime) && numericTime > 0
      ? (numericTime < 1e12 ? numericTime * 1000 : numericTime)
      : Date.parse(String(rawTime ?? ""));
    return {
      instrumentKey: instrumentKey.trim(),
      lastPrice: Number(raw.last_price),
      lastTradeTime: Number.isFinite(lastTradeTime) ? lastTradeTime : null,
      receivedAt: Date.now(),
      raw,
    };
  }

  async function getFunds(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/user/get-funds-and-margin?segment=SEC`, token);
    return normalizeObject(result.data);
  }

  async function getPositions(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/portfolio/short-term-positions`, token);
    return Array.isArray(result.data) ? result.data : [];
  }

  async function getOrderBook(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/order/retrieve-all`, token);
    return Array.isArray(result.data) ? result.data : [];
  }

  async function getOrderDetails(token, orderId) {
    requireToken(token);
    if (typeof orderId !== "string" || !orderId.trim()) throw new Error("orderId is required.");
    const query = new URLSearchParams({ order_id: orderId.trim() });
    return requestJson(fetchImpl, `${API_BASE}/v2/order/details?${query}`, token);
  }

  async function placeMarketOrder(token, orderPayload) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${HFT_BASE}/v3/order/place`, token, {
      method: "POST",
      body: JSON.stringify(orderPayload),
      timeoutMs: 15_000,
    });
    const orderId = result.data?.order_id;
    if (typeof orderId !== "string" || !orderId) {
      const error = new Error("Upstox response did not contain a broker order ID; submission must be reconciled.");
      error.ambiguous = true;
      error.payload = result;
      throw error;
    }
    return { orderId, raw: result };
  }

  return Object.freeze({
    getStaticIp,
    getOptionQuote,
    getFunds,
    getPositions,
    getOrderBook,
    getOrderDetails,
    placeMarketOrder,
  });
}
