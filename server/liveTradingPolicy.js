// Hard fail-closed until a durable server-side strategy worker is implemented,
// deployed, and independently verified. An environment flag alone must never
// be able to assert that implementation exists.
const SERVER_WORKER_IMPLEMENTED = false;

const DEFAULTS = Object.freeze({
  maxLots: 1,
  maxOrderValue: 10000,
  maxDailyLoss: 2000,
  maxOpenPositions: 1,
  quoteMaxAgeMs: 15000,
  marginBuffer: 1.1,
});

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function liveTradingReadiness(env = {}, upstoxConnected = false) {
  const reasons = [];
  if (env.LIVE_TRADING_ENABLED !== "true") reasons.push("LIVE_TRADING_ENABLED must be true in server secrets.");
  if (!SERVER_WORKER_IMPLEMENTED || env.LIVE_TRADING_SERVER_WORKER_READY !== "true") reasons.push("The durable server-side strategy and execution worker has not been implemented, deployed, and validated.");
  if (env.LIVE_TRADING_AUTOMATION_ENABLED !== "true") reasons.push("LIVE_TRADING_AUTOMATION_ENABLED must be true after the server worker is validated.");
  if (env.UPSTOX_STATIC_IP_VERIFIED !== "true") reasons.push("Verify the registered Upstox static IP before enabling order placement.");
  const egressIp = String(env.UPSTOX_EGRESS_STATIC_IP ?? "").trim();
  const registeredIp = String(env.UPSTOX_REGISTERED_STATIC_IP ?? "").trim();
  if (!egressIp || !registeredIp || egressIp !== registeredIp) reasons.push("The Cloud Run outbound static IP must exactly match the Upstox registered static IP.");
  if (!upstoxConnected) reasons.push("Connect the Upstox account first.");
  return { ready: reasons.length === 0, reasons, checkedAt: Date.now() };
}

export function marketSessionOpen(now = Date.now(), segment = null, marketHolidays = []) {
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(now));
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const minute = Number(values.hour) * 60 + Number(values.minute);
  const regularSession = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(values.weekday)
    && minute >= 555 && minute < 930;
  const holiday = Array.isArray(marketHolidays) ? marketHolidays.find((row) => row?.date === dateParts) : null;
  if (!holiday) return regularSession;
  const exchangeCodes = segment === "NSE_FO" ? ["NFO"]
    : segment === "BSE_FO" ? ["BFO"]
      : ["NFO", "BFO"];
  const closed = Array.isArray(holiday.closed_exchanges) ? holiday.closed_exchanges : [];
  if (holiday.holiday_type === "SETTLEMENT_HOLIDAY") {
    if (exchangeCodes.every((exchange) => closed.includes(exchange))) return false;
    return regularSession;
  }
  const openRows = Array.isArray(holiday.open_exchanges) ? holiday.open_exchanges : [];
  return exchangeCodes.some((exchange) => {
    if (closed.includes(exchange)) return false;
    const entry = openRows.find((row) => row?.exchange === exchange);
    const startTime = Number(entry?.start_time);
    const endTime = Number(entry?.end_time);
    return Number.isFinite(startTime) && Number.isFinite(endTime)
      && now >= startTime && now < endTime;
  });
}

export function evaluateLiveOrder({ settings, readiness, instrument, quote, funds, positions, dailyPnl, dailyPnlVerified = false, transactionType, orderType, product, quantity, now = Date.now(), env = {}, marketHolidays = [], marketCalendarVerified = false }) {
  const reject = (reason) => ({ ok: false, reason });
  if (!readiness?.ready) return reject(readiness?.reasons?.[0] ?? "Live execution is not ready.");
  if (settings?.enabled !== true || settings?.mode !== "AUTO") return reject("Live auto trading is not enabled for this account.");
  if (marketCalendarVerified !== true) return reject("Verified Upstox market holiday calendar is unavailable; live orders fail closed.");
  if (!marketSessionOpen(now, instrument?.segment, marketHolidays)) return reject("The relevant NSE/BSE derivatives exchange is closed or outside its official trading session.");
  if (!["BUY", "SELL"].includes(transactionType)) return reject("Only BUY and SELL orders are supported.");
  if (orderType !== "MARKET" || product !== "I") return reject("Only intraday market orders are supported.");
  if (!instrument || !["NSE_FO", "BSE_FO"].includes(instrument.segment) || !["CE", "PE"].includes(String(instrument.instrument_type ?? "").toUpperCase())) return reject("Only NSE/BSE index option contracts are permitted.");
  const lotSize = Math.max(1, Number(instrument.lot_size) || 1);
  const maxLots = Math.floor(positiveNumber(env.LIVE_TRADING_MAX_LOTS, DEFAULTS.maxLots));
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity % lotSize !== 0 || quantity > lotSize * maxLots) return reject(`Quantity must be a multiple of ${lotSize} and no more than ${maxLots} lot(s).`);
  const price = Number(quote?.lastPrice);
  const lastTradeTime = Number(quote?.lastTradeTime);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(lastTradeTime) || lastTradeTime <= 0 || now - lastTradeTime > DEFAULTS.quoteMaxAgeMs || lastTradeTime > now + 5000) return reject("A fresh Upstox option quote is required; stale or missing prices fail closed.");
  if (!Array.isArray(positions)) return reject("Broker positions are unavailable; exposure checks cannot be verified.");
  const pnl = Number(dailyPnl);
  if (transactionType === "BUY") {
    if (dailyPnlVerified !== true || !Number.isFinite(pnl)) return reject("Verified India-session realized plus unrealized daily P&L is unavailable; new live entries fail closed.");
    const maxDailyLoss = positiveNumber(env.LIVE_TRADING_MAX_DAILY_LOSS_INR, DEFAULTS.maxDailyLoss);
    if (pnl <= -maxDailyLoss) return reject("The configured realized-plus-unrealized daily loss limit has been reached.");
  }
  const currentPositions = positions.filter((position) => Number(position.net_quantity) !== 0);
  if (transactionType === "BUY") {
    const maxOpen = Math.floor(positiveNumber(env.LIVE_TRADING_MAX_OPEN_POSITIONS, DEFAULTS.maxOpenPositions));
    if (currentPositions.length >= maxOpen) return reject("The maximum number of open broker positions has been reached.");
    const availableMargin = Number(funds?.equity?.available_margin);
    if (!Number.isFinite(availableMargin) || availableMargin <= 0) return reject("Live equity available margin is unavailable.");
    const notional = price * quantity;
    const maxOrderValue = positiveNumber(env.LIVE_TRADING_MAX_ORDER_VALUE_INR, DEFAULTS.maxOrderValue);
    if (notional > maxOrderValue) return reject("The order exceeds the configured maximum order value.");
    if (availableMargin < notional * DEFAULTS.marginBuffer) return reject("Available broker margin is insufficient for this order plus the safety buffer.");
  } else {
    const held = currentPositions.find((position) => (position.instrument_token ?? position.instrument_key) === instrument.instrument_key);
    const netQuantity = Number(held?.net_quantity) || 0;
    if (netQuantity <= 0 || quantity > netQuantity) return reject("SELL quantity exceeds the verified long quantity held at Upstox.");
  }
  return { ok: true, price, estimatedNotional: price * quantity, verifiedDailyPnl: pnl, lotSize };
}
