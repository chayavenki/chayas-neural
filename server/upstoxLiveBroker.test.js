import test from "node:test";
import assert from "node:assert/strict";
import { createUpstoxLiveBroker } from "./upstoxLiveBroker.js";

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    const result = await handler(String(url), options);
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      json: async () => result.payload,
    };
  };
  return { fetchImpl, calls };
}

const TOKEN = "upstox-access-token-that-is-long-enough";

test("broker quote adapter normalizes epoch-second trade timestamps", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    status: 200,
    payload: { status: "success", data: { "NSE_FO|OPT": { last_price: 125.5, last_trade_time: 1_800_000_000 } } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const quote = await broker.getOptionQuote(TOKEN, "NSE_FO|OPT");
  assert.equal(quote.instrumentKey, "NSE_FO|OPT");
  assert.equal(quote.lastPrice, 125.5);
  assert.equal(quote.lastTradeTime, 1_800_000_000_000);
  assert.match(calls[0].url, /market-quote\/quotes/);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
});

test("broker adapter exposes funds, positions, order book, and order detail reads", async () => {
  const { fetchImpl, calls } = mockFetch(async (url) => {
    if (url.includes("/v2/user/profile")) return { status: 200, payload: { data: { user_id: "upstox-user-1" } } };
    if (url.includes("get-funds-and-margin")) return { status: 200, payload: { data: { available_to_trade: { total: 50000, cash_available_to_trade: { total: 40000 }, pledge_available_to_trade: { total: 10000 } } } } };
    if (url.includes("short-term-positions")) return { status: 200, payload: { data: [{ net_quantity: 25 }] } };
    if (url.includes("retrieve-all")) return { status: 200, payload: { data: [{ order_id: "ord-1" }] } };
    if (url.includes("get-trades-for-day")) return { status: 200, payload: { data: [{ trade_id: "trade-1", order_id: "ord-1", quantity: "25", average_price: "100", transaction_type: "BUY" }] } };
    return { status: 200, payload: { data: { status: "complete", average_price: 100 } } };
  });
  const broker = createUpstoxLiveBroker({ fetchImpl });
  assert.equal((await broker.getProfile(TOKEN)).user_id, "upstox-user-1");
  const funds = await broker.getFunds(TOKEN);
  assert.equal(funds.equity.available_margin, 50000);
  assert.equal(funds.equity.cash_available_to_trade, 40000);
  assert.equal(calls[0].url, "https://api.upstox.com/v3/user/get-funds-and-margin");
  assert.equal(calls[0].options.headers["Api-Version"], "3.0");
  assert.equal((await broker.getPositions(TOKEN))[0].net_quantity, 25);
  assert.equal((await broker.getOrderBook(TOKEN))[0].order_id, "ord-1");
  const trades = await broker.getTradeBook(TOKEN);
  assert.equal(trades[0].trade_id, "trade-1");
  assert.equal(trades[0].quantity, 25);
  assert.equal(trades[0].average_price, 100);
  assert.equal((await broker.getOrderDetails(TOKEN, "ord-1")).data.average_price, 100);
  assert.equal(calls.length, 6);
});

test("broker adapter places only through the Upstox V3 HFT endpoint", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    status: 200,
    payload: { status: "success", data: { order_id: "broker-order-1" } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const placed = await broker.placeMarketOrder(TOKEN, { quantity: 25, order_type: "MARKET" });
  assert.equal(placed.orderId, "broker-order-1");
  assert.equal(calls[0].url, "https://api-hft.upstox.com/v3/order/place");
  assert.equal(calls[0].options.method, "POST");
});

test("broker adapter preserves broker errors and rejects missing credentials", async () => {
  const { fetchImpl } = mockFetch(async () => ({
    status: 401,
    payload: { errors: [{ message: "Token expired" }] },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getPositions(TOKEN), (error) => error.status === 401 && /Token expired/.test(error.message));
  await assert.rejects(() => broker.getPositions("short"), /valid Upstox access token/);
});

test("ambiguous successful-looking response without order ID is marked for reconciliation", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { status: "success", data: {} } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.placeMarketOrder(TOKEN, {}), (error) => error.ambiguous === true);
});

test("trade book rejects incomplete fills rather than accepting unverifiable accounting data", async () => {
  const { fetchImpl } = mockFetch(async () => ({
    status: 200,
    payload: { status: "success", data: [{ trade_id: "trade-1", order_id: "ord-1", quantity: 0, average_price: 100, transaction_type: "BUY" }] },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getTradeBook(TOKEN), /incomplete trade/);
});

test("funds adapter rejects an incomplete V3 available-to-trade response", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { data: { available_to_trade: {} } } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getFunds(TOKEN), /available_to_trade.total/);
});


test("broker adapter retrieves actual Upstox trade charges for a validated segment and date range", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    status: 200,
    payload: { status: "success", data: { charges_breakdown: {
      total: 34.5, brokerage: 20, taxes: { gst: 3.6, stt: 5 },
      charges: { transaction: 5.9, clearing: 0, sebi_turnover: 0 },
    } } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const result = await broker.getTradeCharges(TOKEN, {
    fromDate: "26-12-2026", toDate: "26-12-2026", segment: "FO", financialYear: "2627",
  });
  assert.equal(result.total, 34.5);
  assert.equal(result.segment, "FO");
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v2/trade/profit-loss/charges");
  assert.equal(url.searchParams.get("segment"), "FO");
  assert.equal(url.searchParams.get("financial_year"), "2627");
});

test("charges adapter fails closed for invalid input or missing broker total", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { data: { charges_breakdown: {} } } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getTradeCharges(TOKEN, {
    fromDate: "2026-12-26", toDate: "26-12-2026", segment: "FO", financialYear: "2627",
  }), /Valid dd-mm-yyyy/);
  await assert.rejects(() => broker.getTradeCharges(TOKEN, {
    fromDate: "26-12-2026", toDate: "26-12-2026", segment: "FO", financialYear: "2627",
  }), /charges_breakdown.total/);
});


test("session charges query only segments represented in today's broker trades", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    status: 200, payload: { data: { charges_breakdown: { total: 21.5 } } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const charges = await broker.getSessionCharges(TOKEN, {
    trades: [
      { instrument_token: "NSE_FO|OPT1" },
      { instrument_token: "BSE_FO|OPT2" },
      { instrument_token: "MCX_FO|FUT1" },
    ],
    fromDate: "26-12-2026", toDate: "26-12-2026", financialYear: "2627",
  });
  assert.equal(calls.length, 2);
  assert.equal(charges.FO.total, 21.5);
  assert.equal(charges.COM.total, 21.5);
  assert.equal(charges.EQ.total, 0);
  assert.equal(charges.CD.total, 0);
});

test("session charges fail closed when any trade has an unknown instrument segment", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { data: { charges_breakdown: { total: 0 } } } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getSessionCharges(TOKEN, {
    trades: [{ instrument_token: "UNKNOWN|X" }],
    fromDate: "26-12-2026", toDate: "26-12-2026", financialYear: "2627",
  }), /unsupported instrument segment/);
});


test("charges adapter rejects a null broker total instead of interpreting it as zero", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { data: { charges_breakdown: { total: null } } } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getTradeCharges(TOKEN, {
    fromDate: "26-12-2026", toDate: "26-12-2026", segment: "FO", financialYear: "2627",
  }), /charges_breakdown.total/);
});


test("broker adapter fetches batch index quotes and preserves authenticated freshness fields", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    status: 200,
    payload: { data: {
      "NSE_INDEX:Nifty 50": { instrument_token: "NSE_INDEX|Nifty 50", last_price: 25000, prev_close_price: 24900, net_change: 100, last_trade_time: 1_800_000_000 },
      "BSE_INDEX:SENSEX": { instrument_token: "BSE_INDEX|SENSEX", last_price: 80000, prev_close_price: 79900, net_change: 100, last_trade_time: 1_800_000_000 },
    } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const quotes = await broker.getMarketQuotes(TOKEN, ["NSE_INDEX|Nifty 50", "BSE_INDEX|SENSEX"]);
  assert.equal(Object.keys(quotes).length, 2);
  assert.equal(quotes["NSE_INDEX|Nifty 50"].lastPrice, 25000);
  assert.equal(quotes["BSE_INDEX|SENSEX"].lastTradeTime, 1_800_000_000_000);
  assert.match(calls[0].url, /v3\/market-quote\/quotes/);
});

test("broker adapter fetches authenticated intraday and historical candles", async () => {
  const { fetchImpl, calls } = mockFetch(async (url) => ({
    status: 200,
    payload: { data: { candles: [[
      "2026-12-26T09:15:00+05:30", 100, 105, 99, 104, 5000, 10000,
    ]] } },
  }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const intraday = await broker.getIntradayCandles(TOKEN, "NSE_INDEX|Nifty 50");
  const daily = await broker.getHistoricalCandles(TOKEN, "NSE_INDEX|Nifty 50", {
    fromDate: "2026-12-01", toDate: "2026-12-26",
  });
  assert.equal(intraday.length, 1);
  assert.equal(daily.length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /historical-candle\/intraday/);
  assert.match(calls[1].url, /historical-candle\/NSE_INDEX%7CNifty%2050\/days\/1/);
});

test("broker candle adapter rejects invalid date ranges and malformed responses", async () => {
  const { fetchImpl } = mockFetch(async () => ({ status: 200, payload: { data: {} } }));
  const broker = createUpstoxLiveBroker({ fetchImpl });
  await assert.rejects(() => broker.getHistoricalCandles(TOKEN, "NSE_INDEX|Nifty 50", {
    fromDate: "01-12-2026", toDate: "2026-12-26",
  }), /Valid instrument/);
  await assert.rejects(() => broker.getIntradayCandles(TOKEN, "NSE_INDEX|Nifty 50"), /malformed/);
});


test("broker adapter retrieves the authenticated Upstox market holiday calendar", async () => {
  const { fetchImpl, calls } = mockFetch(async (url) => {
    assert.match(url, /\/v2\/market\/holidays$/);
    return {
      status: 200,
      payload: { status: "success", data: [{
        date: "2026-12-25", holiday_type: "TRADING_HOLIDAY",
        closed_exchanges: ["NFO", "BFO"], open_exchanges: [],
      }] },
    };
  });
  const broker = createUpstoxLiveBroker({ fetchImpl });
  const holidays = await broker.getMarketHolidays(TOKEN);
  assert.equal(holidays[0].date, "2026-12-25");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
});
