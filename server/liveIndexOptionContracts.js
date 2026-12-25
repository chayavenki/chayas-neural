function expiryTimestamp(rawExpiry) {
  if (typeof rawExpiry === "number" && Number.isFinite(rawExpiry)) {
    return rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000;
  }
  const numeric = Number(rawExpiry);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  const raw = String(rawExpiry ?? "").trim();
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(raw);
  if (!dateOnly) return Date.parse(raw);
  return Date.parse(`${dateOnly[1]}T15:30:59+05:30`);
}

/** Resolve one nearest-expiry, nearest-ATM NSE/BSE index option from Upstox master rows. */
export function selectNearestExpiryIndexOption(instrumentMaster, {
  underlyingKey, optionType, spot, now = Date.now(),
}) {
  if (!Array.isArray(instrumentMaster) || typeof underlyingKey !== "string" || !underlyingKey
    || !["CE", "PE"].includes(optionType) || !Number.isFinite(spot) || spot <= 0) return null;
  const candidates = instrumentMaster.filter((item) => {
    const segment = String(item?.segment ?? "").toUpperCase();
    const type = String(item?.instrument_type ?? "").toUpperCase();
    const expiry = expiryTimestamp(item?.expiry);
    const strike = Number(item?.strike_price);
    const lotSize = Number(item?.lot_size);
    return item?.underlying_key === underlyingKey
      && ["NSE_FO", "BSE_FO"].includes(segment)
      && type === optionType
      && typeof item?.instrument_key === "string" && item.instrument_key
      && Number.isFinite(expiry) && expiry > now
      && Number.isFinite(strike) && strike > 0
      && Number.isSafeInteger(lotSize) && lotSize > 0;
  });
  if (!candidates.length) return null;
  const nearestExpiry = Math.min(...candidates.map((item) => expiryTimestamp(item.expiry)));
  const sameExpiry = candidates.filter((item) => expiryTimestamp(item.expiry) === nearestExpiry);
  sameExpiry.sort((left, right) =>
    Math.abs(Number(left.strike_price) - spot) - Math.abs(Number(right.strike_price) - spot)
    || String(left.instrument_key).localeCompare(String(right.instrument_key)));
  const chosen = sameExpiry[0];
  const expiry = expiryTimestamp(chosen.expiry);
  const expiryDate = typeof chosen.expiry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(chosen.expiry)
    ? chosen.expiry
    : new Date(expiry).toISOString().slice(0, 10);
  return {
    instrumentKey: chosen.instrument_key,
    tradingSymbol: chosen.trading_symbol ?? chosen.name ?? chosen.instrument_key,
    underlyingKey,
    strikePrice: Number(chosen.strike_price),
    optionType,
    expiry: expiryDate,
    lotSize: Number(chosen.lot_size),
    exchange: chosen.exchange ?? "",
    segment: chosen.segment,
  };
}
