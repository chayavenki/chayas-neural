# Guarded live index-options trading

## Current safety state

Live execution is intentionally unavailable. `server/liveTradingPolicy.js` contains a source-level `SERVER_WORKER_IMPLEMENTED = false` lock, so environment variables cannot declare the missing worker ready. Keep all live-trading environment flags false.

The current branch is an execution-safety foundation, not an autonomous trading implementation. It does not yet own the five-index strategy loop, durable position lifecycle, or restart recovery.

## Implemented in this branch

- Added a Firestore-transaction-based worker lease foundation with per-account ownership, fencing tokens, heartbeat renewal, lease-loss assertions, graceful stop, and India-session date calculation. It is deliberately not started by the server until a real server-side strategy callback is implemented.
- Added a fail-closed P&L reconciliation function requiring same-session ledger data, unique fill IDs, exact matches against the official Upstox daily trade-book API, broker realized P&L agreement, and broker unrealized P&L; it includes charges in the net result.
- Added a validated Upstox daily trade-book adapter (`GET /v2/order/trades/get-trades-for-day`), normalizing fill quantity and price and rejecting incomplete, duplicate, or orphaned fills during reconciliation. The trade-book endpoint returns individual partial executions, not a calculated realized-P&L/charges ledger.
- The live order route now obtains the option quote, funds, positions, and order book from the authenticated Upstox adapter immediately before the risk gate. Client-provided prices are not used for authorization.
- Updated funds retrieval to the documented Upstox V3 `/v3/user/get-funds-and-margin` endpoint. The adapter requires `available_to_trade.total` and maps that broker-reported aggregate into the risk policy's normalized available-margin field; it does not estimate margin from unavailable balances. Added a fail-closed malformed-response test.
- The order route invokes `evaluateLiveOrder` and uses the adapter's V3 placement method; definite broker 4xx rejections are distinguished from ambiguous outcomes.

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

## Additional durable position-lifecycle foundation

- Added a deterministic position-event reducer for actual entry/exit fills, weighted average entry price, partial exits, realized P&L from broker fill prices, idempotent event IDs, and strict over-exit/late-entry rejection.
- Added a Firestore transaction writer that checks the current worker lease owner, fencing token, and lease expiry before applying a position event. It writes the position snapshot and immutable event record atomically and returns duplicate events without applying them twice.
- Added tests for weighted-average partial entries, duplicate event idempotency, partial exit accounting, closure, and invalid transitions.
- This is a persistence primitive, not yet wired to the Upstox order reconciler or worker. The app must not claim a position is filled until broker trade-book evidence is reconciled and persisted through this writer.

- Added the documented Upstox trade-charges endpoint adapter (GET /v2/trade/profit-loss/charges) and session aggregation across every segment represented in the day's broker trade book. The session ledger now uses broker position realised/unrealised values, verifies every trade-book ID against the order book, and requires a complete charge total for each traded segment before calculating net P&L. The live order route refreshes this data from Upstox and persists the verified daily snapshot; missing/unsupported segments or charges keep the P&L gate closed.

- Added a leased reconciliation service that joins saved order intents to broker order/trade snapshots, persists each actual fill into the explicitly mapped bot-owned position under the current fencing token, and advances the durable intent state. It leaves missing broker evidence UNKNOWN, refuses to attach fills without a bot position mapping, and makes repeated reconciliation idempotent. This service is not yet invoked by a started worker because the server-side strategy worker and secure account-session discovery are still incomplete.

- Added an opt-in background reconciliation-only worker. It scans both entry-authorized and exit-only sessions, validates the encrypted Upstox token against the session-bound broker user through the authenticated profile endpoint, revokes stale/mismatched authorization, and reconciles saved broker orders under a fenced worker lease. It never creates new orders. The worker is disabled by default with LIVE_TRADING_RECONCILIATION_WORKER_ENABLED=false and still requires deployment configuration to run.

- Added a server-owned five-index market-data collector for NIFTY, SENSEX, BANKNIFTY, MIDCPNIFTY and FINNIFTY. It batch-fetches authenticated Upstox V3 index quotes and obtains historical plus current intraday 5-minute candles and completed daily candles. It rejects malformed/incomplete bars, excludes unfinished candles, checks quote age, and reports WAITING_DATA instead of falling back to browser/public quotes. The collector is a data-pipeline primitive and is not yet connected to a strategy or order decision.

- Ported the deterministic online neural/logistic tick learner to a server-side module with the same four price/volatility features, five-second label horizon, warm-up threshold, and persisted weights/history. It can resume per-index model state after process restarts and ignores stale/out-of-order ticks. The worker does not yet instantiate/persist these models or combine their predictions with the five-index strategy.

- Added a server-side five-index strategy evaluator that prepares the same 24 historical EMA/breakout/risk-reward combinations, then requires three-way agreement between the warmed neural/logistic tick models, historical strategy bias, and completed-candle momentum before returning BUY_CE/BUY_PE. It holds on stale quotes, untrained/conflicting models, missing historical setups, or an un-crossed trigger. The live option plan is capped by lots, capital, risk budget, and order value. This pure decision engine is not yet connected to option contract selection, the final ICT/OI execution gates, or the live worker.

- Connected the server index signal to the existing strict server option-qualification gates. A candidate must now also pass fresh underlying/option quotes, increasing provider OI and volume, completed-candle ICT/SMC structure, completed daily trend, neural/logistic agreement, and bounded risk inputs. This qualification stage still needs live contract resolution and the final evaluateLiveOrder check in the worker.

- Added a contract resolver for the five index underlyings that filters the Upstox instrument master to active NSE/BSE FO CE/PE contracts, selects the nearest expiry first, then the closest strike to the live index spot, and validates lot size and contract identity. It returns no contract for malformed, expired, wrong-segment or wrong-underlying rows. The resolver is not yet called by the worker.

- Added a pure five-index strategy-cycle orchestrator that runs all five server signals, resolves each nearest-expiry ATM option, sizes a bounded one-lot plan, applies the final ICT/OI/daily/model qualification, and ranks qualified candidates by confidence under the open-position cap. It blocks the cycle unless broker P&L is verified and available margin is valid. It returns candidate data only; it does not submit orders and is not yet invoked by the background worker.

- Added a per-UID, per-index model-state writer that restores each server neural/logistic model, observes only fresh quote ticks, and persists updated weights/history inside a Firestore transaction that verifies the current worker owner and fencing token. It detects concurrent state changes and refuses stale writes. The model now persists the last observed quote timestamp/price so the same provider tick is not counted again after a process restart.

- Added an opt-in five-index strategy runtime behind LIVE_TRADING_STRATEGY_CYCLE_ENABLED=false. For entry-authorized sessions it fetches authenticated five-index data (with 60-second candle caching), updates fenced per-account tick models, refreshes broker positions/orders/trades/funds/segment charges, verifies session P&L, checks bot-owned open positions, resolves option contracts/quotes, and persists an auditable candidate cycle plus P&L snapshot. The worker is rate-bounded to two concurrent accounts and a five-second cycle interval. This runtime only evaluates/persists candidates; it does not call evaluateLiveOrder or place orders.

- Added a guarded worker-side Upstox V3 order executor behind LIVE_TRADING_ORDER_EXECUTION_ENABLED=false. It revalidates live policy, persists deterministic bot-owned intents before broker submission, uses unique broker tags for ambiguous recovery, and never retries uncertain submissions. The hard SERVER_WORKER_IMPLEMENTED lock remains false.

- Strengthened session P&L reconciliation to require every broker order's `filled_quantity` to equal the sum of its unique trade-book executions, rejecting missing fields, duplicate order IDs, orphan fills and quantity mismatches. The strategy runtime also blocks new candidates while any broker order remains non-terminal, including manual/unknown open orders, in addition to checking bot-owned positions and unresolved bot BUY intents.

- Entry fill reconciliation now carries the trusted option contract and original risk plan into the durable position. The position reducer recomputes stop and target from the actual weighted average fill price on each partial entry, and rejects attempts to change the contract or original risk plan. A server exit evaluator triggers only on fresh matching Upstox option quotes crossing those persisted levels; exit submission/worker scheduling remains a separate remaining task.

- Added a separate exit-only worker cycle. It scans durable bot-owned OPEN positions, fetches fresh authenticated option quotes and Upstox long positions, evaluates persisted stop/target levels, and—when order execution is enabled—atomically reserves the position as EXIT_PENDING with a SELL intent before submitting the V3 market order. Exit monitoring runs before any new-entry strategy cycle and is available to exit-only authorized sessions. The live policy now allows risk-reducing SELL exits when the daily P&L feed is unavailable, but still requires fresh quote, market session, static-IP/readiness, and verified broker long quantity. Exit cycle and order execution flags remain false by default.

- Protective exit execution uses a separate `liveExitEnabled` account authorization and runs before entry candidate evaluation. It atomically writes `EXIT_REQUESTED` plus a durable SELL intent, marks the position EXIT_PENDING, and relies on the same broker-tag/fill reconciliation path for partial fills, cancellation, and closure. SELL risk checks still require a fresh matching option quote and broker-confirmed long quantity; daily P&L verification is required for new BUY entries but not for a risk-reducing SELL close.

- Worker order submission now calls Upstox `GET /v2/user/ip` immediately before creating/submitting an order and requires the broker-reported primary IP to match the configured egress/registered IP. It also supports Upstox's documented masked-IP response format by matching the visible prefix while requiring the full registered and egress values to match in deployment configuration.

## Still required before live readiness can ever be enabled

1. Port the five-index strategy evaluation to a durable server worker and wire it into the lease runner. The current browser loop in `src/App.tsx` remains the only complete five-index strategy implementation; the new server worker is a lease/execution foundation, not yet an autonomous strategy engine. The worker must own its market data, model inputs, strategy gates, contract selection, and order decisions; browser tabs must not be required.
2. Persist worker leases, heartbeat, per-session authorization, strategy-cycle idempotency, open positions, pending exits, and state transitions. Recover these safely after restarts and prevent concurrent workers.
3. Implement a complete position lifecycle: reconcile entry fills, calculate stops/targets from actual average fill, monitor fresh option quotes, submit exits idempotently, and reconcile exit fills.
4. Reconcile Upstox order book and positions after every submission and on worker restart. A `SUBMITTING` or `UNKNOWN` intent must be reconciled before any subsequent order can be placed.
5. Persist and continuously maintain the India-session P&L ledger from actual broker fills, including exchange/broker fees, taxes and charges. The official trade book is now fetched and validated, but it does not itself provide a complete realized-P&L/charges ledger. A production accounting writer that correctly matches lots across opening/closing trades, handles partial fills and intraday charges, and reconciles positions is still missing; until then the policy rejects live orders.
6. Fetch authenticated fresh option quotes, funds/margin, positions, and instrument metadata at execution time; pass these into `evaluateLiveOrder`. Do not use public/Yahoo quotes for execution authorization.
7. Revoke new-entry authorization on session expiry, logout, token revocation, stale worker ownership, stale market data, market close, or any broker reconciliation fault. Define and test safe exit handling separately.
8. Add integration tests with mocked Upstox and Firestore covering worker lease races/fencing, crashes before/after submit, duplicate request IDs, unknown outcomes, partial fills, rejected orders, stale quotes, insufficient margin, P&L breaches, and worker failover. Current tests cover policy, adapter, and basic P&L reconciliation only.
9. Run `npm test`, `npm run lint`, and `npm run build` in CI and validate the deployment's fixed egress IP and applicable Upstox/exchange compliance requirements.

Do not set `LIVE_TRADING_SERVER_WORKER_READY=true` or `LIVE_TRADING_AUTOMATION_ENABLED=true` until every item above is implemented, reviewed, and tested. No real broker orders should be placed during development or migration.
