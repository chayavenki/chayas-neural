# Guarded Upstox live index-options trading

## Current implementation

The repository now contains a server-owned, opt-in live-options pipeline. It is more than a browser-only strategy prototype, but it is **not approved or enabled for real execution**.

- `server/liveTradingWorker.js`: Firestore account leases, heartbeat renewal, fencing tokens, exclusive claims, graceful shutdown, and bounded account concurrency.
- `server/liveSessionReconciliationWorker.js`: verifies session expiry, encrypted Upstox token expiry, and broker-user identity; revokes invalid account authorization; reconciles durable order intents against broker order/trade snapshots.
- `server/liveOrderReconciliation.js` and `server/liveOrderReconciliationService.js`: validate order identity/side/quantity, reconcile actual trade-book fills and weighted average prices, preserve partial fills, and keep unknown or inconsistent states blocked.
- `server/livePositionReconciliation.js` and `server/livePositionStore.js`: apply broker-confirmed entry/exit fills to explicitly mapped bot-owned positions using immutable idempotent events and lease-fenced Firestore transactions. Partial exits, weighted entry prices, stop/target recalculation, cancellation, and closure are represented durably.
- `server/liveIndexMarketData.js`, `server/liveIndexModelState.js`, and `server/liveIndexStrategyEngine.js`: fetch authenticated Upstox data for NIFTY, SENSEX, BANKNIFTY, MIDCPNIFTY and FINNIFTY; persist per-index online neural/logistic models; prepare historical strategy combinations; and require model, historical, and momentum agreement.
- `server/liveIndexStrategyRuntime.js`: refreshes broker positions, orders, trades, funds and segment charges; verifies session P&L; resolves nearest-expiry option contracts; applies final option qualification; and persists an auditable strategy cycle. It calls the guarded execution module only when its separate execution flag is enabled and the account has live-entry authorization.
- `server/liveIndexExitRuntime.js`: monitors durable bot-owned positions using fresh authenticated option quotes and submits risk-reducing exits only with separate exit authorization.
- `server/liveOrderWorkerExecution.js`: persists deterministic entry/exit intents before broker submission, validates the risk policy, verifies the registered Upstox IP against configured egress, and never automatically retries an ambiguous submission.
- `server/upstoxLiveBroker.js`: Upstox V3 market quotes, funds and HFT order placement, plus order/position/trade and charges reads. Missing/malformed broker position or order snapshots fail closed.
- The server starts the background worker only when at least one explicit worker-cycle flag is enabled. The worker performs exit monitoring before entry evaluation.

## Broker accounting and position rules

- The daily session ledger uses broker-reported realized and unrealized position P&L, the official daily trade book, order-book filled-quantity cross-checks, and Upstox charges totals for each represented segment.
- Every trade ID must be unique and linked to an order; every order's filled quantity must reconcile to its trade-book executions. Missing data, unsupported segments, invalid charges, and mismatched P&L keep entry authorization blocked.
- The durable position ledger is bot-owned only. Account-level broker positions are used for exposure/risk checks, not adopted as bot-owned positions.
- A submitted order is not a fill. Position quantities and P&L change only after trade-book executions are reconciled.
- Ambiguous network outcomes remain `UNKNOWN` and are looked up by the unique broker tag; they are never blindly resubmitted.
- A definite Upstox SELL rejection releases the exit reservation with a durable cancellation event so the protective exit cycle can evaluate again. An ambiguous SELL remains reserved pending reconciliation.

## Controls that intentionally remain disabled

All of these must remain false until deployment and independent verification are complete:

```env
LIVE_TRADING_ENABLED=false
LIVE_TRADING_AUTOMATION_ENABLED=false
LIVE_TRADING_SERVER_WORKER_READY=false
UPSTOX_STATIC_IP_VERIFIED=false
LIVE_TRADING_RECONCILIATION_WORKER_ENABLED=false
LIVE_TRADING_STRATEGY_CYCLE_ENABLED=false
LIVE_TRADING_EXIT_CYCLE_ENABLED=false
LIVE_TRADING_ORDER_EXECUTION_ENABLED=false
```

The source-level `SERVER_WORKER_IMPLEMENTED = false` lock has been removed. The worker readiness gate remains explicit: `LIVE_TRADING_SERVER_WORKER_READY` must be set to `true` only after deployment and independent validation. Removing the source lock does not mark the worker ready, change any environment defaults, bypass strategy qualification, or authorize live orders.

## Remaining before real orders can be authorized

1. Deploy the worker to a controlled environment with a genuinely fixed outbound IP. Verify that the configured egress IP, registered Upstox IP and broker-reported IP response all agree.
2. Obtain and verify applicable Upstox/exchange algo-trading approval and any required tagging/rate-limit requirements for this deployment. Do not assume source code or an environment variable constitutes approval.
3. Verify the exact live API response shapes and account semantics against the connected Upstox account, including positions, order status/quantity fields, trade-book coverage, charges by segment, and static-IP masking behavior.
4. Run the full `npm test`, `npm run lint`, and `npm run build` suite in CI; fix all failures. Run staging integration tests with mocked Upstox and Firestore for process crashes before/after submit, token revocation, worker failover, stale fencing, duplicate intents, ambiguous broker outcomes, partial fills, rejected/cancelled exits, and session loss.
5. Exercise the full server worker in a non-production/sandbox environment with order execution disabled first, then perform a separately approved controlled broker validation. Verify restart recovery and operator alerts before considering any real-money enablement.
6. Only after documented review and explicit deployment approval should the production readiness and execution environment flags be changed. Do not turn on entry automation merely because strategy candidates are being produced.

## Operational safety

No code merge authorizes deployment or live broker activity. Do not deploy, enable real order execution, or place real orders without a separate explicit approval. Never claim an order is filled until Upstox trade-book evidence has been reconciled and persisted.
