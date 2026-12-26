export const MAX_FULL_FEED_KEYS = 1500;

function expiryTimestamp(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  const raw = String(value ?? "").trim();
  const match = /^(\d{4}-\d{2}-\d{2})$/.exec(raw);
  return Date.parse(match ? `${match[1]}T15:30:59+05:30` : raw);
}

/**
 * Selects ATM and one adjacent strike on either side for the nearest expiry
 * of every NSE F&O underlying with a valid server-observed spot quote.
 * Throws instead of silently truncating when the provider's Full-feed cap is exceeded.
 */
export function buildAtmOptionChainSubscriptions(master, spotByUnderlying, {
  now = Date.now(),
  strikesEachSide = 1,
  maxKeys = MAX_FULL_FEED_KEYS,
} = {}) {
  if (!Array.isArray(master) || !(spotByUnderlying instanceof Map)) {
    throw new TypeError("Instrument master and server-side underlying spot map are required.");
  }
  if (!Number.isSafeInteger(strikesEachSide) || strikesEachSide < 0 || strikesEachSide > 5) {
    throw new RangeError("strikesEachSide must be an integer from 0 to 5.");
  }
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > MAX_FULL_FEED_KEYS) {
    throw new RangeError(`maxKeys must be between 1 and ${MAX_FULL_FEED_KEYS} for the Upstox Full feed.`);
  }

  const byUnderlying = new Map();
  for (const item of master) {
    const type = String(item?.instrument_type ?? "").toUpperCase();
    const expiry = expiryTimestamp(item?.expiry);
    const strike = Number(item?.strike_price);
    if (item?.segment !== "NSE_FO" || !["CE", "PE"].includes(type)
      || typeof item?.instrument_key !== "string" || !item.instrument_key
      || typeof item?.underlying_key !== "string" || !item.underlying_key
      || !Number.isFinite(expiry) || expiry <= now
      || !Number.isFinite(strike) || strike <= 0) continue;
    if (!byUnderlying.has(item.underlying_key)) byUnderlying.set(item.underlying_key, []);
    byUnderlying.get(item.underlying_key).push({ item, expiry, strike, type });
  }

  const instrumentKeys = [];
  const expiries = new Set();
  let underlyingCount = 0;
  let skippedUnderlyingCount = 0;
  for (const [underlyingKey, contracts] of byUnderlying) {
    const spot = Number(spotByUnderlying.get(underlyingKey));
    if (!Number.isFinite(spot) || spot <= 0) {
      skippedUnderlyingCount += 1;
      continue;
    }
    const nearestExpiry = Math.min(...contracts.map((contract) => contract.expiry));
    const expiryContracts = contracts.filter((contract) => contract.expiry === nearestExpiry);
    const strikes = [...new Set(expiryContracts.map((contract) => contract.strike))].sort((a, b) => a - b);
    if (!strikes.length) {
      skippedUnderlyingCount += 1;
      continue;
    }
    let atmIndex = 0;
    for (let i = 1; i < strikes.length; i += 1) {
      if (Math.abs(strikes[i] - spot) < Math.abs(strikes[atmIndex] - spot)) atmIndex = i;
    }
    const selectedStrikes = new Set(strikes.slice(
      Math.max(0, atmIndex - strikesEachSide),
      Math.min(strikes.length, atmIndex + strikesEachSide + 1),
    ));
    const selected = expiryContracts.filter((contract) => selectedStrikes.has(contract.strike));
    const completeStrikes = [...selectedStrikes].filter((strike) => {
      const types = new Set(selected.filter((contract) => contract.strike === strike).map((contract) => contract.type));
      return types.has("CE") && types.has("PE");
    });
    if (completeStrikes.length === 0) {
      skippedUnderlyingCount += 1;
      continue;
    }
    const keys = selected
      .filter((contract) => completeStrikes.includes(contract.strike))
      .map((contract) => contract.item.instrument_key);
    if (instrumentKeys.length + keys.length > maxKeys) {
      throw new RangeError(`ATM option chain requires more than the ${maxKeys}-instrument Upstox Full-feed combined limit; reduce the strike window or narrow the underlying set.`);
    }
    instrumentKeys.push(...keys);
    expiries.add(new Date(nearestExpiry).toISOString().slice(0, 10));
    underlyingCount += 1;
  }

  return {
    instrumentKeys: [...new Set(instrumentKeys)],
    underlyingCount,
    skippedUnderlyingCount,
    expiries: [...expiries].sort(),
    strikesEachSide,
    mode: "full",
  };
}
