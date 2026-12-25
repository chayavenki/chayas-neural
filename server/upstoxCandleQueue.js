const MIN_REQUEST_INTERVAL_MS = 500;
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 30_000;

const state = globalThis.__chayasUpstoxCandleQueue ?? {
  tail: Promise.resolve(),
  lastStartedAt: 0,
};
globalThis.__chayasUpstoxCandleQueue = state;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Serializes every candle-history request made by this server process.
 * A 429 holds the queue while Retry-After/backoff is observed, preventing
 * other requests from immediately repeating the same rate-limit burst.
 */
export function runUpstoxCandleRequest(request) {
  const result = state.tail.then(async () => {
    for (let attempt = 0; ; attempt += 1) {
      const spacing = Math.max(0, state.lastStartedAt + MIN_REQUEST_INTERVAL_MS - Date.now());
      if (spacing > 0) await sleep(spacing);
      state.lastStartedAt = Date.now();

      try {
        return await request();
      } catch (error) {
        if (Number(error?.status) !== 429 || attempt >= MAX_RETRIES) throw error;
        const retryAfter = Number(error?.retryAfterMs);
        const fallbackDelay = 1_000 * (2 ** attempt);
        const delay = Math.min(
          MAX_RETRY_DELAY_MS,
          Math.max(500, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : fallbackDelay),
        );
        await sleep(delay);
      }
    }
  });

  state.tail = result.catch(() => undefined);
  return result;
}
