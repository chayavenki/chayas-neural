import { resolveQuoteFromProviders } from "./marketDataProviders.js";
import { runUpstoxCandleRequest } from "./upstoxCandleQueue.js";

const YAHOO_HOSTS = [
  "https://query1.finance.yahoo.com",
  "https://query2.finance.yahoo.com",
];

const UPSTOX_PUBLIC_BASE = "https://api.upstox.com";

const INDEX_YAHOO_MAP = new Map([
  ["NSE_INDEX|Nifty 50", "^NSEI"],
  ["BSE_INDEX|SENSEX", "^BSESN"],
  ["NSE_INDEX|Nifty Bank", "^NSEBANK"],
  ["NSE_INDEX|NIFTY MID SELECT", "NIFTY_MID_SELECT.NS"],
  ["NSE_INDEX|Nifty Fin Service", "NIFTY_FIN_SERVICE.NS"],
  ["NSE_INDEX|India VIX", "^INDIAVIX"],
  ["NSE_INDEX|Nifty IT", "^CNXIT"],
  ["NSE_INDEX|Nifty Next 50", "^NSMIDCP"],
  ["NSE_INDEX|Nifty 500", "^CRSLDX"],
]);

const DEFAULT_STOCK_SYMBOLS = [
  "RELIANCE",
  "TCS",
  "HDFCBANK",
  "ICICIBANK",
  "INFY",
  "SBIN",
  "BHARTIARTL",
  "ITC",
  "LT",
  "BAJFINANCE",
  "AXISBANK",
  "KOTAKBANK",
];

const QUOTE_CACHE_TTL_MS = 4_000;
const quoteCache = new Map();

export function getDefaultStockSymbols() {
  return DEFAULT_STOCK_SYMBOLS;
}

export function resolveYahooSymbol(instrument) {
  if (!instrument || typeof instrument !== "object") return null;
  const key = instrument.instrument_key || instrument.instrumentKey || "";
  if (INDEX_YAHOO_MAP.has(key)) return INDEX_YAHOO_MAP.get(key);
  const symbol = typeof instrument.trading_symbol === "string"
    ? instrument.trading_symbol.trim().toUpperCase()
    : typeof instrument.symbol === "string"
      ? instrument.symbol.trim().toUpperCase()
      : "";
  const segment = instrument.segment || "";
  const exchange = instrument.exchange || "";
  if (!symbol) return null;
  if (segment === "NSE_EQ" || (exchange === "NSE" && instrument.instrument_type === "EQ")) {
    return `${symbol}.NS`;
  }
  if (segment === "BSE_EQ" || (exchange === "BSE" && instrument.instrument_type === "EQ")) {
    return `${symbol}.BO`;
  }
  return null;
}

function finiteOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function indiaDateString(offsetDays = 0) {
  const date = new Date(Date.now() - offsetDays * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function getRetryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
}

async function fetchYahooQuote(instrumentKey, yahooSymbol) {
  let lastError = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1m&range=1d`;
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        lastError = new Error(`Yahoo chart request failed (${response.status})`);
        continue;
      }
      const payload = await response.json();
      const result = payload?.chart?.result?.[0];
      const meta = result?.meta;
      if (!meta) continue;
      const lastPrice = finiteOrNull(meta.regularMarketPrice ?? meta.fulldayPrice);
      if (lastPrice === null) continue;
      const previousClose = finiteOrNull(meta.previousClose ?? meta.chartPreviousClose);
      const netChange = finiteOrNull(meta.fulldayChange)
        ?? (previousClose !== null ? Number((lastPrice - previousClose).toFixed(4)) : null);
      const marketTimeSec = finiteOrNull(meta.regularMarketTime);
      const quote = {
        instrumentKey,
        lastPrice,
        previousClose,
        netChange,
        volume: finiteOrNull(meta.regularMarketVolume),
        openInterest: null,
        previousOpenInterest: null,
        high: finiteOrNull(meta.regularMarketDayHigh),
        low: finiteOrNull(meta.regularMarketDayLow),
        lastTradeTime: marketTimeSec !== null ? marketTimeSec * 1000 : Date.now(),
        receivedAt: Date.now(),
        source: "India public market feed",
      };
      return quote;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) return null;
  return null;
}

export async function fetchUpstoxCandlesRaw(instrumentKey, unit, interval, toDate, fromDate, token = "") {
  const path = `/v3/historical-candle/${encodeURIComponent(instrumentKey)}/${unit}/${interval}/${toDate}/${fromDate}`;
  const response = await fetch(`${UPSTOX_PUBLIC_BASE}${path}`, {
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload?.errors?.[0]?.message ?? payload?.message ?? `Candle request failed (${response.status}).`;
    const err = new Error(detail);
    err.status = response.status;
    if (response.status === 429) err.retryAfterMs = getRetryAfterMs(response);
    throw err;
  }
  return Array.isArray(payload?.data?.candles) ? payload.data.candles : [];
}

export async function fetchUpstoxIntradayCandlesRaw(instrumentKey, unit, interval, token = "") {
  const path = `/v3/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/${unit}/${interval}`;
  try {
    const response = await fetch(`${UPSTOX_PUBLIC_BASE}${path}`, {
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      if (response.status === 429) {
        const error = new Error("Upstox candle request was rate limited.");
        error.status = 429;
        error.retryAfterMs = getRetryAfterMs(response);
        throw error;
      }
      return [];
    }
    const payload = await response.json().catch(() => null);
    return Array.isArray(payload?.data?.candles) ? payload.data.candles : [];
  } catch (error) {
    if (error?.status === 429) throw error;
    return [];
  }
}

export function normalizeUpstoxCandles(rows, ascending = false) {
  const byTime = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const time = Date.parse(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5]) || 0;
    const oi = Number(row[6]) || 0;
    if (!Number.isFinite(time) || !Number.isFinite(close)) continue;
    byTime.set(time, {
      time,
      open: Number.isFinite(open) ? open : close,
      high: Number.isFinite(high) ? high : close,
      low: Number.isFinite(low) ? low : close,
      close,
      volume,
      oi,
    });
  }
  return [...byTime.values()].sort((left, right) => (ascending ? left.time - right.time : right.time - left.time));
}

async function fetchUpstoxPublicCandleQuote(instrumentKey, token = "") {
  try {
    const toDate = indiaDateString(0);
    const fromDate = indiaDateString(14);
    const [intradayRows, dailyRows] = await Promise.all([
      runUpstoxCandleRequest(() => fetchUpstoxIntradayCandlesRaw(instrumentKey, "minutes", "1", token)),
      runUpstoxCandleRequest(() => fetchUpstoxCandlesRaw(instrumentKey, "days", "1", toDate, fromDate, token)).catch(() => []),
    ]);
    const intraday = normalizeUpstoxCandles(intradayRows);
    const daily = normalizeUpstoxCandles(dailyRows);
    if (intraday.length > 0) {
      const latest = intraday[0];
      let high = -Infinity;
      let low = Infinity;
      let volume = 0;
      for (const bar of intraday) {
        if (bar.high > high) high = bar.high;
        if (bar.low < low) low = bar.low;
        volume += bar.volume || 0;
      }
      const todayKey = indiaDateString(0);
      const prevDay = daily.find((bar) => new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(bar.time)) !== todayKey) ?? daily[1] ?? daily[0] ?? null;
      const previousClose = prevDay ? prevDay.close : null;
      const previousOpenInterest = prevDay ? prevDay.oi : null;
      return {
        instrumentKey,
        lastPrice: latest.close,
        previousClose,
        netChange: previousClose !== null ? Number((latest.close - previousClose).toFixed(4)) : null,
        volume: volume > 0 ? volume : null,
        openInterest: latest.oi > 0 ? latest.oi : null,
        previousOpenInterest: previousOpenInterest && previousOpenInterest > 0 ? previousOpenInterest : null,
        high: Number.isFinite(high) ? high : latest.high,
        low: Number.isFinite(low) ? low : latest.low,
        lastTradeTime: latest.time,
        receivedAt: Date.now(),
        source: "Upstox public market candles",
      };
    }
    if (daily.length > 0) {
      const latest = daily[0];
      const previous = daily[1] ?? null;
      const previousClose = previous ? previous.close : null;
      return {
        instrumentKey,
        lastPrice: latest.close,
        previousClose,
        netChange: previousClose !== null ? Number((latest.close - previousClose).toFixed(4)) : null,
        volume: latest.volume > 0 ? latest.volume : null,
        openInterest: latest.oi > 0 ? latest.oi : null,
        previousOpenInterest: previous && previous.oi > 0 ? previous.oi : null,
        high: latest.high,
        low: latest.low,
        lastTradeTime: latest.time,
        receivedAt: Date.now(),
        source: "Upstox public market candles",
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchSinglePublicQuote(instrument, token = "") {
  const key = instrument.instrument_key || instrument.instrumentKey;
  const cached = quoteCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < QUOTE_CACHE_TTL_MS) {
    return cached.quote;
  }
  const yahooSymbol = resolveYahooSymbol(instrument);
  const providers = {
    yahoo: yahooSymbol ? () => fetchYahooQuote(key, yahooSymbol) : async () => null,
    upstoxPublic: () => fetchUpstoxPublicCandleQuote(key, token),
  };
  const preferredOrder = String(process.env.MARKET_DATA_PROVIDER_ORDER || "yahoo,upstoxPublic")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const quote = await resolveQuoteFromProviders(instrument, providers, preferredOrder);
  if (quote) {
    quoteCache.set(key, { quote, fetchedAt: Date.now() });
  }
  return quote;
}

export async function fetchPublicQuotesForInstruments(instruments, token = "") {
  const quotes = {};
  const concurrency = 6;
  for (let index = 0; index < instruments.length; index += concurrency) {
    const batch = instruments.slice(index, index + concurrency);
    const results = await Promise.all(batch.map((item) => fetchSinglePublicQuote(item, token)));
    for (const quote of results) {
      if (quote) quotes[quote.instrumentKey] = quote;
    }
  }
  return quotes;
}

export function quoteToFeedPayload(quote) {
  return {
    fullFeed: {
      marketFF: {
        ltpc: {
          ltp: quote.lastPrice,
          ltt: quote.lastTradeTime ?? quote.receivedAt ?? Date.now(),
          cp: quote.previousClose,
        },
        marketOHLC: {
          ohlc: [
            {
              interval: "1d",
              high: quote.high,
              low: quote.low,
              close: quote.lastPrice,
              vol: quote.volume ?? 0,
            },
          ],
        },
        vtt: quote.volume ?? 0,
        oi: quote.openInterest ?? 0,
      },
    },
  };
}
