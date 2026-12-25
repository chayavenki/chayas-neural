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

  async function getProfile(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/user/profile`, token);
    const profile = normalizeObject(result.data);
    if (typeof profile.user_id !== "string" || !profile.user_id) {
      throw new Error("Upstox profile response is missing the authenticated user ID.");
    }
    return profile;
  }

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
    const result = await requestJson(fetchImpl, `${API_BASE}/v3/user/get-funds-and-margin`, token, {
      headers: { "Api-Version": "3.0" },
    });
    const data = normalizeObject(result.data);
    const available = normalizeObject(data.available_to_trade);
    const cash = normalizeObject(available.cash_available_to_trade);
    const pledge = normalizeObject(available.pledge_available_to_trade);
    const total = Number(available.total);
    const cashTotal = Number(cash.total);
    const pledgeTotal = Number(pledge.total);
    // Preserve the normalized field consumed by the risk policy. Prefer the
    // broker-reported aggregate; never infer it from unavailable balances.
    if (!Number.isFinite(total) || total < 0) {
      throw new Error("Upstox V3 funds response is missing available_to_trade.total; live risk checks must fail closed.");
    }
    return {
      ...data,
      equity: {
        available_margin: total,
        cash_available_to_trade: Number.isFinite(cashTotal) ? cashTotal : null,
        pledge_available_to_trade: Number.isFinite(pledgeTotal) ? pledgeTotal : null,
      },
    };
  }

  async function getTradeCharges(token, { fromDate, toDate, segment, financialYear }) {
    requireToken(token);
    if (!/^\d{2}-\d{2}-\d{4}$/.test(String(fromDate ?? ""))
      || !/^\d{2}-\d{2}-\d{4}$/.test(String(toDate ?? ""))
      || !["EQ", "FO", "COM", "CD"].includes(segment)
      || !/^\d{4}$/.test(String(financialYear ?? ""))) {
      throw new TypeError("Valid dd-mm-yyyy dates, Upstox segment, and financial year are required for charges reconciliation.");
    }
    const query = new URLSearchParams({ from_date: fromDate, to_date: toDate, segment, financial_year: financialYear });
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/trade/profit-loss/charges?${query}`, token);
    const breakdown = normalizeObject(result.data?.charges_breakdown);
    const total = breakdown.total == null ? Number.NaN : Number(breakdown.total);
    if (!Number.isFinite(total) || total < 0) {
      throw new Error("Upstox charges response is missing a valid charges_breakdown.total; daily P&L must fail closed.");
    }
    return { segment, total, breakdown, raw: result };
  }

  async function getSessionCharges(token, { trades, fromDate, toDate, financialYear }) {
    requireToken(token);
    if (!Array.isArray(trades)) throw new TypeError("Broker trades are required to scope session charges.");
    const segmentByPrefix = new Map([
      ["NSE_FO", "FO"], ["BSE_FO", "FO"], ["MCX_FO", "COM"],
      ["NSE_EQ", "EQ"], ["BSE_EQ", "EQ"], ["NSE_CD", "CD"], ["BSE_CD", "CD"], ["NCD_FO", "CD"],
    ]);
    const segments = new Set();
    for (const trade of trades) {
      const prefix = String(trade?.instrument_token ?? "").split("|")[0];
      const segment = segmentByPrefix.get(prefix);
      if (!segment) throw new Error("A broker trade has an unsupported instrument segment; session charges cannot be fully reconciled.");
      segments.add(segment);
    }
    const entries = await Promise.all([...segments].map(async (segment) => [segment,
      await getTradeCharges(token, { fromDate, toDate, segment, financialYear }),
    ]));
    return Object.fromEntries(["EQ", "FO", "COM", "CD"].map((segment) => [
      segment, entries.find(([key]) => key === segment)?.[1] ?? { segment, total: 0, breakdown: null },
    ]));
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

  async function getTradeBook(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/order/trades/get-trades-for-day`, token);
    if (!Array.isArray(result.data)) throw new Error("Upstox trade book response is not an array; reconciliation must fail closed.");
    return result.data.map((trade) => {
      if (!trade || typeof trade.trade_id !== "string" || !trade.trade_id
        || typeof trade.order_id !== "string" || !trade.order_id
        || !Number.isFinite(Number(trade.quantity)) || Number(trade.quantity) <= 0
        || !Number.isFinite(Number(trade.average_price)) || Number(trade.average_price) <= 0
        || !["BUY", "SELL"].includes(String(trade.transaction_type).toUpperCase())) {
        throw new Error("Upstox trade book contains an incomplete trade; reconciliation must fail closed.");
      }
      return {
        ...trade,
        trade_id: trade.trade_id,
        order_id: trade.order_id,
        quantity: Number(trade.quantity),
        average_price: Number(trade.average_price),
        transaction_type: String(trade.transaction_type).toUpperCase(),
      };
    });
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
    getProfile,
    getOptionQuote,
    getFunds,
    getTradeCharges,
    getSessionCharges,
    getPositions,
    getOrderBook,
    getTradeBook,
    getOrderDetails,
    placeMarketOrder,
  });
}
