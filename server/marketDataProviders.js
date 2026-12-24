/**
 * Broker-neutral quote-provider orchestration.
 *
 * Each adapter receives a normalized instrument descriptor and returns either a
 * quote with instrumentKey/lastPrice/receivedAt/source, or null when it cannot
 * serve the instrument. Add a provider here without changing the websocket or
 * strategy consumers.
 */
export async function resolveQuoteFromProviders(instrument, providers, preferredOrder = []) {
  const configured = preferredOrder.length
    ? [...preferredOrder, ...Object.keys(providers).filter((name) => !preferredOrder.includes(name))]
    : Object.keys(providers);

  for (const name of configured) {
    const adapter = providers[name];
    if (typeof adapter !== "function") continue;
    try {
      const quote = await adapter(instrument);
      if (!quote || typeof quote !== "object") continue;
      const instrumentKey = instrument?.instrument_key || instrument?.instrumentKey;
      const lastPrice = Number(quote.lastPrice);
      if (!instrumentKey || !Number.isFinite(lastPrice) || lastPrice <= 0) continue;
      return {
        ...quote,
        instrumentKey,
        lastPrice,
        receivedAt: Number.isFinite(Number(quote.receivedAt)) ? Number(quote.receivedAt) : Date.now(),
        source: quote.source || name,
        provider: quote.provider || name,
      };
    } catch {
      // A provider outage should not prevent trying the next configured adapter.
    }
  }
  return null;
}
