const MAX_OPTION_CHAIN_STREAM_KEYS = 2000;

function expiryTime(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  return Date.parse(String(value ?? ""));
}

/** Build the complete active NSE F&O option universe; callers choose a bounded live subscription. */
export function buildNseOptionUniverse(master, { now = Date.now() } = {}) {
  if (!Array.isArray(master)) throw new TypeError("Instrument master must be an array.");
  return master.filter((item) => {
    const expiry = expiryTime(item?.expiry);
    return item?.segment === "NSE_FO"
      && ["CE", "PE"].includes(String(item?.instrument_type ?? "").toUpperCase())
      && typeof item?.instrument_key === "string" && item.instrument_key
      && typeof item?.underlying_key === "string" && item.underlying_key
      && Number.isFinite(expiry) && expiry > now
      && Number.isFinite(Number(item?.strike_price)) && Number(item.strike_price) > 0;
  }).map((item) => ({
    instrumentKey: item.instrument_key,
    underlyingKey: item.underlying_key,
    tradingSymbol: item.trading_symbol ?? item.name ?? item.instrument_key,
    expiry: new Date(expiryTime(item.expiry)).toISOString().slice(0, 10),
    strike: Number(item.strike_price),
    optionType: String(item.instrument_type).toUpperCase(),
    lotSize: Number(item.lot_size) || null,
  })).sort((a, b) => a.underlyingKey.localeCompare(b.underlyingKey)
    || a.expiry.localeCompare(b.expiry) || a.strike - b.strike
    || a.optionType.localeCompare(b.optionType));
}

/** Upstox option_chain feed has a combined subscription ceiling; reject rather than silently truncate. */
export function validateOptionChainSubscription(keys) {
  if (!Array.isArray(keys) || keys.length === 0) throw new TypeError("Select at least one option contract.");
  const unique = [...new Set(keys)];
  if (unique.length !== keys.length) throw new TypeError("Duplicate option instrument keys are not allowed.");
  if (unique.length > MAX_OPTION_CHAIN_STREAM_KEYS) {
    throw new RangeError(`Option-chain live subscription exceeds the ${MAX_OPTION_CHAIN_STREAM_KEYS}-instrument combined limit.`);
  }
  if (unique.some((key) => typeof key !== "string" || !key.startsWith("NSE_FO|"))) {
    throw new TypeError("Only NSE F&O option instrument keys are accepted.");
  }
  return unique;
}

export { MAX_OPTION_CHAIN_STREAM_KEYS };
