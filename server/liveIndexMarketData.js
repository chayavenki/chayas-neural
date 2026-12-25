const FIVE_INDEXES = Object.freeze([
  { symbol: "NIFTY", name: "Nifty 50", instrumentKey: "NSE_INDEX|Nifty 50" },
  { symbol: "SENSEX", name: "SENSEX", instrumentKey: "BSE_INDEX|SENSEX" },
  { symbol: "BANKNIFTY", name: "Nifty Bank", instrumentKey: "NSE_INDEX|Nifty Bank" },
  { symbol: "MIDCPNIFTY", name: "Nifty Midcap Select", instrumentKey: "NSE_INDEX|NIFTY MID SELECT" },
  { symbol: "FINNIFTY", name: "Nifty Fin Service", instrumentKey: "NSE_INDEX|Nifty Fin Service" },
]);

function indiaDateKey(time) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(time));
}

function shiftIsoDate(dateKey, days) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return [shifted.getUTCFullYear(), String(shifted.getUTCMonth() + 1).padStart(2, "0"), String(shifted.getUTCDate()).padStart(2, "0")].join("-");
}

function normalizeCandles(rows, now, intervalMs, excludeCurrentDay = false) {
  if (!Array.isArray(rows)) return [];
  const today = indiaDateKey(now);
  const byTime = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const time = Date.parse(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5]);
    const candleDate = Number.isFinite(time) ? indiaDateKey(time) : "";
    if (!Number.isFinite(time) || ![open, high, low, close, volume].every(Number.isFinite)
      || open <= 0 || low <= 0 || high < Math.max(open, close)
      || low > Math.min(open, close) || volume < 0
      || time + intervalMs > now
      || (excludeCurrentDay && candleDate >= today)) continue;
    byTime.set(time, { time, open, high, low, close, volume, oi: Number(row[6]) || 0 });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Fetch authenticated, server-owned quote and candle snapshots for the five
 * supported index underlyings. Missing/stale data is reported, never replaced
 * with public quotes or browser-provided values.
 */
export async function fetchFiveIndexMarketData({ broker, token, now = Date.now(), candleCache = null, candleCacheTtlMs = 60_000 }) {
  if (!broker || typeof broker.getMarketQuotes !== "function"
    || typeof broker.getIntradayCandles !== "function"
    || typeof broker.getHistoricalCandles !== "function"
    || typeof token !== "string" || token.length < 20) {
    throw new TypeError("An authenticated Upstox broker and token are required.");
  }
  const quotes = await broker.getMarketQuotes(token, FIVE_INDEXES.map((index) => index.instrumentKey));
  const today = indiaDateKey(now);
  const fromDate = shiftIsoDate(today, -120);
  const candleResults = await Promise.all(FIVE_INDEXES.map(async (index) => {
    const cached = candleCache instanceof Map ? candleCache.get(index.instrumentKey) : null;
    if (cached && Number.isFinite(cached.fetchedAt) && now - cached.fetchedAt >= 0
      && now - cached.fetchedAt < candleCacheTtlMs
      && Array.isArray(cached.candles5m) && Array.isArray(cached.candles1d)) {
      return { index, candles5m: cached.candles5m, candles1d: cached.candles1d, error: null, cached: true };
    }
    try {
      const intradayFromDate = shiftIsoDate(today, -30);
      const [intradayRows, historical5mRows, dailyRows] = await Promise.all([
        broker.getIntradayCandles(token, index.instrumentKey, { unit: "minutes", interval: "5" }),
        broker.getHistoricalCandles(token, index.instrumentKey, {
          unit: "minutes", interval: "5", fromDate: intradayFromDate, toDate: today,
        }),
        broker.getHistoricalCandles(token, index.instrumentKey, {
          unit: "days", interval: "1", fromDate, toDate: today,
        }),
      ]);
      const candles5m = normalizeCandles([...historical5mRows, ...intradayRows], now, 5 * 60_000);
      const candles1d = normalizeCandles(dailyRows, now, 24 * 60 * 60_000, true);
      if (candleCache instanceof Map) candleCache.set(index.instrumentKey, { fetchedAt: now, candles5m, candles1d });
      return { index, candles5m, candles1d, error: null, cached: false };
    } catch (error) {
      return { index, candles5m: [], candles1d: [], error: error.message || "Candle retrieval failed.", cached: false };
    }
  }));
  const snapshots = {};
  for (const item of candleResults) {
    const quote = quotes[item.index.instrumentKey] ?? null;
    const quoteAge = Number(quote?.lastTradeTime) > 0 ? now - Number(quote.lastTradeTime) : Number.NaN;
    const quoteFresh = Number.isFinite(quoteAge) && quoteAge >= 0 && quoteAge <= 15_000;
    const ready = quoteFresh && item.candles5m.length >= 60 && item.candles1d.length >= 20 && !item.error;
    snapshots[item.index.symbol] = {
      ...item.index,
      quote,
      candles5m: item.candles5m,
      candles1d: item.candles1d,
      quoteFresh,
      status: ready ? "READY" : "WAITING_DATA",
      reason: ready ? "" : item.error
        || (!quoteFresh ? "Authenticated index quote is missing, stale, or future-dated."
          : `Insufficient completed candles: ${item.candles5m.length}/60 intraday and ${item.candles1d.length}/20 daily.`),
      evaluatedAt: now,
    };
  }
  return { snapshots, sessionDate: today, evaluatedAt: now };
}

export { FIVE_INDEXES };
