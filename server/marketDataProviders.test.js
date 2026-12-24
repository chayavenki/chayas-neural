import test from "node:test";
import assert from "node:assert/strict";
import { resolveQuoteFromProviders } from "./marketDataProviders.js";

test("uses the first provider that returns a valid normalized quote", async () => {
  const quote = await resolveQuoteFromProviders(
    { instrument_key: "NSE_INDEX|Nifty 50" },
    {
      primary: async () => null,
      secondary: async () => ({ lastPrice: "22450.5", source: "secondary feed" }),
    },
    ["primary", "secondary"],
  );
  assert.equal(quote.instrumentKey, "NSE_INDEX|Nifty 50");
  assert.equal(quote.lastPrice, 22450.5);
  assert.equal(quote.provider, "secondary");
  assert.equal(quote.source, "secondary feed");
  assert.ok(Number.isFinite(quote.receivedAt));
});

test("continues after a provider throws", async () => {
  const quote = await resolveQuoteFromProviders(
    { instrumentKey: "NSE_EQ|INFY" },
    {
      unavailable: async () => { throw new Error("provider offline"); },
      backup: async () => ({ lastPrice: 1500 }),
    },
    ["unavailable", "backup"],
  );
  assert.equal(quote.provider, "backup");
  assert.equal(quote.instrumentKey, "NSE_EQ|INFY");
});

test("rejects invalid quotes and returns null when no adapter can serve", async () => {
  const quote = await resolveQuoteFromProviders(
    { instrument_key: "NSE_EQ|BAD" },
    { invalid: async () => ({ lastPrice: "not-a-price" }) },
  );
  assert.equal(quote, null);
});
