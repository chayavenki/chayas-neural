# Guarded live index-options trading

## Current safety state

Live execution is intentionally unavailable. `server/liveTradingPolicy.js` contains a source-level `SERVER_WORKER_IMPLEMENTED = false` lock, so environment variables cannot declare the missing worker ready. Keep all live-trading environment flags false.

The current branch is an execution-safety foundation, not an autonomous trading implementation. It does not yet own the five-index strategy loop, durable position lifecycle, or restart recovery.

## Implemented in this branch

- Per-session authorization remains bound to the authenticated Chayas UID and session expiry.
- Broker order requests require a caller-supplied stable `requestId`.
- A Firestore order-intent document is created before any broker submission. A duplicate request ID with the same payload returns the saved state; a different payload returns a conflict.
- Orders use the Upstox V3 HFT endpoint only. The old V2 endpoint fallback has been removed.
- An ambiguous network/broker outcome is persisted as `UNKNOWN`; it is never automatically resubmitted.
- Guarded order payloads are intraday MARKET orders with Upstox market protection and slicing enabled.
- The order route restricts contracts to NSE/BSE option segments and one lot.
- Broker submission is reported as `submitted`, not as a fill. Average fill price is not fabricated.
- The live policy requires independently verified India-session realized plus unrealized P&L; broker open-position P&L alone is not accepted as a daily loss ledger.
- Upstox quote timestamps are normalized from either epoch seconds/milliseconds or date strings before freshness checks.

## Still required before live readiness can ever be enabled

1. Port the five-index strategy evaluation to a durable server worker. The worker must own its market data, model inputs, strategy gates, contract selection, and order decisions; browser tabs must not be required.
2. Persist worker leases, heartbeat, per-session authorization, strategy-cycle idempotency, open positions, pending exits, and state transitions. Recover these safely after restarts and prevent concurrent workers.
3. Implement a complete position lifecycle: reconcile entry fills, calculate stops/targets from actual average fill, monitor fresh option quotes, submit exits idempotently, and reconcile exit fills.
4. Reconcile Upstox order book and positions after every submission and on worker restart. A `SUBMITTING` or `UNKNOWN` intent must be reconciled before any subsequent order can be placed.
5. Implement a verified India-session P&L ledger containing realized and unrealized P&L, fees/charges as appropriate, and broker reconciliation. Until that is available, the policy rejects live orders.
6. Fetch authenticated fresh option quotes, funds/margin, positions, and instrument metadata at execution time; pass these into `evaluateLiveOrder`. Do not use public/Yahoo quotes for execution authorization.
7. Revoke new-entry authorization on session expiry, logout, token revocation, stale worker ownership, stale market data, market close, or any broker reconciliation fault. Define and test safe exit handling separately.
8. Add integration tests with mocked Upstox and Firestore covering crashes before/after submit, duplicate request IDs, unknown outcomes, partial fills, rejected orders, stale quotes, insufficient margin, P&L breaches, and worker failover.
9. Run `npm test`, `npm run lint`, and `npm run build` in CI and validate the deployment's fixed egress IP and applicable Upstox/exchange compliance requirements.

Do not set `LIVE_TRADING_SERVER_WORKER_READY=true` or `LIVE_TRADING_AUTOMATION_ENABLED=true` until every item above is implemented, reviewed, and tested. No real broker orders should be placed during development or migration.
