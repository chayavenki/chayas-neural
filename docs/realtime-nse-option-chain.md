# Real-time NSE F&O option-chain streaming

The authenticated application WebSocket at `/ws` accepts:

```json
{"type":"subscribe_option_chain"}
```

The server resolves the current application session and that user's Upstox access token. It does not accept tokens, spot prices, instrument keys, or contract lists from the browser for this operation.

The server:
- Reads the current Upstox instrument master and selects active NSE F&O CE/PE contracts.
- Fetches underlying LTP quotes from Upstox in batches of at most 500 keys.
- Selects the nearest expiry and ATM plus one strike on either side for each underlying with a valid live spot quote.
- Requires a complete CE and PE pair at each selected strike.
- Subscribes in V3 `full` mode for LTP, depth, volume, OI and option Greeks.
- Enforces the 1,500-key combined Full-feed cap across all tabs belonging to the same user. It fails closed instead of truncating subscriptions.
- Sends an `option_chain_subscribed` acknowledgement containing coverage counts, expiry dates, and selected instrument keys. Market ticks continue through the existing `feed` message.
- Reports the number of underlyings skipped because no valid spot quote or complete option pair was available.

Example acknowledgement:

```json
{
  "type": "option_chain_subscribed",
  "policy": "ATM",
  "mode": "full",
  "underlyingCount": 180,
  "contractCount": 1080,
  "skippedUnderlyingCount": 0,
  "strikesEachSide": 1,
  "tradingEnabled": false
}
```

The acknowledgement example is illustrative; actual counts depend on the current instrument master, market data and account subscription capacity.

This feature is market-data-only. It does not call order, modify-order, cancel-order, or broker execution APIs, and it does not change live-trading configuration. Each user's stream remains isolated by the authenticated application UID and Upstox token.
