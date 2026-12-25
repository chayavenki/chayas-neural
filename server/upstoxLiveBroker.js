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

  async function getMarketHolidays(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/market/holidays`, token);
    if (!Array.isArray(result?.data)) throw new Error("Upstox market holiday response is not an array.");
    return result.data;
  }

  async function getMarketQuotes(token, instrumentKeys) {
    requireToken(token);
    if (!Array.isArray(instrumentKeys) || instrumentKeys.length < 1 || instrumentKeys.length > 500
      || instrumentKeys.some((key) => typeof key !== "string" || !key.trim())) {
      throw new TypeError("Between 1 and 500 valid instrument keys are required for a quote snapshot.");
    }
    const keys = [...new Set(instrumentKeys.map((key) => key.trim()))];
    const query = new URLSearchParams({ instrument_key: keys.join(",") });
    const result = await requestJson(fetchImpl, `${API_BASE}/v3/market-quote/quotes?${query}`, token);
    const requested = new Map(keys.map((key) => [key.replace(/:/g, "|"), key]));
    const quotes = {};
    for (const [responseKey, rawValue] of Object.entries(normalizeObject(result.data))) {
      const raw = normalizeObject(rawValue);
      const normalizedKey = responseKey.replace(/:/g, "|");
      const instrumentKey = requested.get(normalizedKey)
        ?? keys.find((key) => key === raw.instrument_token);
      if (!instrumentKey) continue;
      const lastPrice = Number(raw.last_price);
      if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;
      const rawTime = raw.last_trade_time ?? raw.last_trade_time_ms;
      const numericTime = Number(rawTime);
      const lastTradeTime = Number.isFinite(numericTime) && numericTime > 0
        ? (numericTime < 1e12 ? numericTime * 1000 : numericTime)
        : Date.parse(String(rawTime ?? ""));
      quotes[instrumentKey] = {
        instrumentKey, lastPrice,
        previousClose: Number.isFinite(Number(raw.prev_close_price)) ? Number(raw.prev_close_price) : null,
        netChange: Number.isFinite(Number(raw.net_change)) ? Number(raw.net_change) : null,
        volume: Number.isFinite(Number(raw.volume)) ? Number(raw.volume) : null,
        openInterest: Number.isFinite(Number(raw.oi)) ? Number(raw.oi) : null,
        previousOpenInterest: Number.isFinite(Number(raw.previous_oi ?? raw.prev_oi)) ? Number(raw.previous_oi ?? raw.prev_oi) : null,
        high: Number.isFinite(Number(raw.ohlc?.high)) ? Number(raw.ohlc.high) : null,
        low: Number.isFinite(Number(raw.ohlc?.low)) ? Number(raw.ohlc.low) : null,
        lastTradeTime: Number.isFinite(lastTradeTime) ? lastTradeTime : null,
        receivedAt: Date.now(), raw,
      };
    }
    return quotes;
  }

  async function getHistoricalCandles(token, instrumentKey, { unit = "days", interval = "1", fromDate, toDate }) {
    requireToken(token);
    if (typeof instrumentKey !== "string" || !instrumentKey.trim()
      || !["minutes", "hours", "days", "weeks", "months"].includes(unit)
      || !/^\d+$/.test(String(interval))
      || !/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate ?? ""))
      || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate ?? ""))) {
      throw new TypeError("Valid instrument, candle interval, and ISO date range are required.");
    }
    const path = `/v3/historical-candle/${encodeURIComponent(instrumentKey.trim())}/${unit}/${interval}/${toDate}/${fromDate}`;
    const result = await requestJson(fetchImpl, `${API_BASE}${path}`, token);
    if (!Array.isArray(result.data?.candles)) throw new Error("Upstox historical candle response is malformed.");
    return result.data.candles;
  }

  async function getIntradayCandles(token, instrumentKey, { unit = "minutes", interval = "5" } = {}) {
    requireToken(token);
    if (typeof instrumentKey !== "string" || !instrumentKey.trim()
      || !["minutes", "hours"].includes(unit) || !/^\d+$/.test(String(interval))) {
      throw new TypeError("Valid instrument and intraday candle interval are required.");
    }
    const path = `/v3/historical-candle/intraday/${encodeURIComponent(instrumentKey.trim())}/${unit}/${interval}`;
    const result = await requestJson(fetchImpl, `${API_BASE}${path}`, token);
    if (!Array.isArray(result.data?.candles)) throw new Error("Upstox intraday candle response is malformed.");
    return result.data.candles;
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
    if (!Array.isArray(result.data)) throw new Error("Upstox positions response is not an array; exposure checks must fail closed.");
    return result.data;
  }

  async function getOrderBook(token) {
    requireToken(token);
    const result = await requestJson(fetchImpl, `${API_BASE}/v2/order/retrieve-all`, token);
    if (!Array.isArray(result.data)) throw new Error("Upstox order-book response is not an array; order reconciliation must fail closed.");
    return result.data;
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
    getMarketHolidays,
    getProfile,
    getMarketQuotes,
    getHistoricalCandles,
    getIntradayCandles,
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
