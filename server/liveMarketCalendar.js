function indiaCalendarYear(now) {
  return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", year: "numeric" }).format(new Date(now));
}

function validateHolidayRows(rows) {
  if (!Array.isArray(rows)) throw new Error("Upstox market holiday response is not an array.");
  return rows.map((row) => {
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.date ?? ""))
      || !["TRADING_HOLIDAY", "SETTLEMENT_HOLIDAY", "SPECIAL_TIMING"].includes(row.holiday_type)
      || !Array.isArray(row.closed_exchanges) || !Array.isArray(row.open_exchanges)) {
      throw new Error("Upstox market holiday response contains an incomplete calendar row.");
    }
    for (const entry of row.open_exchanges) {
      if (!entry || typeof entry.exchange !== "string"
        || !Number.isFinite(Number(entry.start_time)) || !Number.isFinite(Number(entry.end_time))
        || Number(entry.end_time) <= Number(entry.start_time)) {
        throw new Error("Upstox market holiday response contains invalid exchange timings.");
      }
    }
    return {
      date: row.date, holiday_type: row.holiday_type,
      closed_exchanges: [...row.closed_exchanges],
      open_exchanges: row.open_exchanges.map((entry) => ({
        exchange: entry.exchange, start_time: Number(entry.start_time), end_time: Number(entry.end_time),
      })),
    };
  });
}

/** Cache the authenticated Upstox market calendar for the current India year. */
export function createLiveMarketCalendar({ broker, now = () => Date.now(), ttlMs = 6 * 60 * 60_000 }) {
  if (!broker || typeof broker.getMarketHolidays !== "function") {
    throw new TypeError("Upstox market-holiday adapter is required.");
  }
  const cache = new Map();
  return async function loadMarketCalendar({ token }) {
    const current = now();
    const year = indiaCalendarYear(current);
    const cached = cache.get(year);
    if (cached && current - cached.fetchedAt >= 0 && current - cached.fetchedAt < ttlMs) return cached;
    const rows = await broker.getMarketHolidays(token);
    const holidays = validateHolidayRows(rows);
    const result = { verified: true, year, holidays, fetchedAt: current };
    cache.set(year, result);
    return result;
  };
}
