# Runway on Hedera

Runway's promise is that the crisis plan runs **even if Runway is down**. Hedera makes that possible: contracts that
schedule themselves, native threshold keys and scheduled transactions, account allowances, a consensus log, and x402
payments in HBAR. This page lists each feature, how we use it, and where to verify it.

All IDs: [`packages/config/deployments/testnet.json`](../packages/config/deployments/testnet.json).

## 1. The treasury

| Item | Value |
|---|---|
| Account | `0.0.11718021`, a **2-of-3 threshold key** (board members `0.0.11713546`, `0.0.11714807`, `0.0.11713550`) |
| Assets | HBAR, and rtUSD `0.0.11728533` (testnet stand-in for USDC: Circle's testnet faucet had no USDC for us, disclosed) |
| Agent | `0.0.11713608` (ECDSA, EVM `0xF9c1…7b71`). It never holds treasury keys |

Nothing the agent does can move more than the board allowed: small swaps spend a capped allowance, large ones need two
board signatures, and the crisis plan can only spend its approved budget.

## 2. RunwayPlan: a self-scheduling crisis plan (HIP-1215)

`contracts/src/plan/RunwayPlan.sol`. Main plan v3: `0.0.11729685`. Registry: `PlanFactory 0.0.11723568`.

**How a check works**

1. `check()` is public, but it can never run early or twice (it compares against `nextCheckAt`).
2. It books the **next** check first, through the schedule service system contract `0x16b` (`scheduleCall`,
   HIP-1215). It probes capacity at the wanted second, then +1, +2, +4 … +64 s, and on failure emits
   `ScheduleFailed` instead of reverting, so a bad check never kills the chain.
3. It reads a guarded price (section 4).
4. It evaluates each rule with the **same evaluator** as `packages/core` (shared test vectors in
   `packages/core/test-vectors/evaluator.json`, run by both the TypeScript and Foundry tests).
5. If a rule says `EXECUTE`, it sells one tranche on SaucerSwap V1 and the output goes to the treasury.
6. It emits `CheckRan(checkNo, priceValid, oracleReason, priceE8, dexPriceE8, ruleCodes[])`, plus `Executed`,
   `CheckScheduled` or `LowBalance` events.

**Rules**

| Field | Meaning |
|---|---|
| `mode` | `ALWAYS` (fires in any crash) or `FALLBACK` (fires only when the agent's heartbeat is older than `heartbeatTimeoutSec`) |
| `triggerBelowE8` / `stopAboveE8` | Start selling below the trigger; stop once the price recovers above the stop |
| `trancheBps`, `tranches`, `intervalSec` | Size of each sale, how many, minimum spacing |
| Plan limits | `maxPerExecutionTinybar`, `dailyCapTinybar`, `maxSlippageBps`, `budgetTinybar` |

Reason codes per rule: `ORACLE_INVALID, PAUSED, DONE, HEARTBEAT_FRESH, NOT_TRIGGERED, STOPPED_ABOVE, INTERVAL,
BUDGET_EMPTY, CAP_REACHED, NO_BALANCE, SKIPPED_ONE_PER_CHECK, EXECUTE`.

**Cadence.** The interval adapts to how close the price is to a trigger (slower when far, faster when close)
through `checkIntervalsSec`.

**Activation by hash.** Only the treasury (2-of-3) can call `activatePlan(hash)`, and the hash must equal the one the
board approved in ENS (`plan.approved-hash`). Flow: `pnpm plan:draft` (agent drafts + stress-tests) →
`pnpm plan:approve` (board Safe) → `pnpm plan:deploy` (refuses a mismatched hash) → `pnpm plan go` (board-signed
schedules grant the allowance and activate, then the first check is armed).

**Funding.** `ALLOWANCE` (the plan spends a capped HBAR allowance from the treasury via HIP-906; HBAR stays in the
treasury until a sale) or `ESCROW` (the budget is deposited in the plan). The plan's own HBAR pays for its checks.

**Heartbeat.** The agent calls `heartbeat()` once per heartbeat period, only when its health gates pass. While it is fresh, FALLBACK rules report `HEARTBEAT_FRESH`.
When it goes stale, they arm. This is enforced by the contract, not by the agent.

**Watchdog.** If a chain stalls (for example gas ran low, as happened once on testnet), anyone can call `check()` to
restart it. The agent re-arms a plan that is more than 10 min overdue (at most once per 30 min, logged as
`plan-rearmed` on HCS). The board can also run `pnpm plan arm`.

### Proven on testnet

| Proof | Where |
|---|---|
| Swap inside a self-scheduled call (spike) | [docs/SPIKE-HIP1215.md](SPIKE-HIP1215.md) |
| Main plan: 26+ self-booked checks | [HashScan 0.0.11729685](https://hashscan.io/testnet/contract/0.0.11729685) |
| **Outage: FALLBACK sold with the agent suspended** | Demo plan `0.0.11744001`, check #6 (`rules: NOT_TRIGGERED, EXECUTE`, sold 0.3 HBAR): [transaction 1796471815.064913198](https://hashscan.io/testnet/transaction/1796471815.064913198) |
| Break test (plan keeps running after the agent stops) | `pnpm plan break-test` (Phase 8) |

Decode any plan's events: `pnpm plan:events --plan <address>` (the contracts are not verified on HashScan, so
HashScan shows raw logs).

## 3. Swaps with limits and human approval

| Contract | ID | Path |
|---|---|---|
| `SwapGuard` | `0.0.11728562` | **Allowance path.** Decisions within the ENS `auto-approve-limit` and the per-swap cap: the agent calls `swapFromAllowance`. The board granted a capped HBAR allowance (HIP-906); output can only go to the treasury; router and path are allow-listed |
| `BoardSwap` | `0.0.11728563` | **Scheduled path.** Above the limit (or allowance exhausted): the agent creates a **native Hedera schedule** (HIP-423) of `swapHbarForUsdc` with the treasury as payer. It runs only once 2 of 3 board members sign. `minOut` is computed from the oracle **at execution time**, since approvals can take hours |
| Refused | | Board signer mismatch vs ENS, over every cap, or no path for the action |

The agent creates **at most one open board schedule at a time** (no stacking while the board has not signed).

## 4. Price guard (Chainlink + SaucerSwap)

`OracleGuardLib` / `OracleGuard 0.0.11728561`. A price is usable only if:

1. the Chainlink HBAR/USD feed answers, is positive, not in the future and fresh (`maxAgeSec`);
2. the SaucerSwap V1 pool price is within `dexBandBps` (300 bps on testnet) of the feed;
3. it moved at most `maxMoveBps` from the last accepted price, **or** the move was confirmed by `recoveryReads`
   consecutive fresh, in-band reads from distinct feed rounds.

On any failure nothing trades. The demo shows this live: the guard rejected a price (`DEX_BAND`) and the dashboard
showed "no usable price" instead of guessing. The same logic runs in TypeScript (`packages/core/src/price.ts`) for
the agent, the gateway and the web app.

## 5. Hedera Consensus Service: the audit trail is also the memory

| Topic | ID | Records |
|---|---|---|
| decisions | `0.0.11718228` | `decision`, `purchase-intent/receipt/skipped`, `swap-intent/executed/scheduled/refused`, `dca-*` |
| plans | `0.0.11718230` | `heartbeat-sent/withheld`, `plan-deployed/activated/superseded/executed`, `plan-rearmed` |
| governance | `0.0.11718232` | `signer-mismatch` (board binding in ENS no longer matches the treasury key) |

- Every envelope is `runway.hcs/1` with an **idempotency key**: an intent is written *before* a payment or swap,
  so a crash or restart never pays or swaps twice.
- The agent is **stateless**: on start it replays its own topics to rebuild price history, seller receipts, the data
  budget spent and open board schedules.
- Each `decision` record carries the guarded price, runway, stress result and the LLM outcome (accepted / rejected
  and why), and fits in one HCS chunk.
- `/log` in the web app reads the topics through the mirror node and links every record to its transaction.

## 6. x402: the agent pays for its own data

- Products: `hbar-volatility` from two **competing sellers** (A: 0.1 HBAR, B: 0.06 HBAR on the same service) and
  `hbar-news` (GDELT headline digest, numbers only).
- Payment: `@x402/hedera` exact scheme in HBAR, Blocky402 testnet facilitator.
- Gates before paying: monthly data budget from ENS (`data-budget`), at most ¼ of it per purchase, and a
  value-of-information test (the exposure the data can re-stress must be ≥ 10× the price).
- Seller choice: every seller with fewer than 2 purchases is explored first; after that the best score per USD
  wins. Score (0–100) from the agent's own HCS receipts: usable-extraction rate, minus instruction-like text
  (injection), minus disagreement with the other sellers' median, minus settle latency. Published in ENS
  (`buy.sellers`).
- Isolation: seller responses are reduced to **numbers only**; free text is dropped and instruction-like text is
  flagged as injection (and lowers the seller's score), so a seller cannot steer the LLM.

## 7. Wallets: personal plans and smart DCA

- **Personal crash plan** (`/me`): the same `RunwayPlan`, deployed from the user's wallet (MetaMask or HashPack),
  registered in `PlanFactory`, heartbeated by Runway's agent (or by the user's own agent with Runway Protect).
- **DcaVault** `0.0.11733638`: one shared contract. Users set their own caps and grant it an allowance; the agent
  may execute buys sized by price and volatility, only within those caps and through its own oracle guard
  (`0.0.11733637`).
- Note: MetaMask refuses a dapp transaction to the user's own address carrying data, which is how HIP-906
  `hbarApprove` works. `/me` therefore defaults to escrow funding; allowance funding needs HashPack.

## 8. Agent identity

- **HCS-14 UAID**: `uaid:aid:…` computed from the agent's canonical profile (`packages/core/src/identity.ts`), native
  id `hedera:testnet:0.0.11713608`.
- **ERC-8004** agent `#11634` on Sepolia, registration file served at `/api/agent/registration.json`.
- Linked from ENS with ENSIP-25 (see [ENSv2.md](ENSv2.md)).

## 9. Costs observed on testnet

| Action | Cost |
|---|---|
| Scheduled plan check (5M gas limit) | ~2.6–3.4 HBAR each (Hedera bills at least 80% of the limit) |
| Personal plan deploy from `/me` | estimated gas + 25%, checked against the balance before signing |
| x402 purchase | 0.05–0.1 HBAR |

## 10. Scripts

| Command | What it does |
|---|---|
| `pnpm hedera:setup` | Treasury (2-of-3), token association, HCS topics |
| `pnpm hedera:spike` | HIP-1215 self-scheduling + swap spike |
| `pnpm dex:seed` / `dex:quote` / `dex:swap` / `dex:align` | Pool seeding, quotes, guarded swap, re-align the pool to the oracle |
| `pnpm guards:deploy` | OracleGuard, SwapGuard, BoardSwap, board allowance |
| `pnpm plan:deploy` / `plan:approve` / `plan …` | Plan deploy, approval, and lifecycle (`status, arm, go, watch, watchdog, pause, unpause, fund, retire, break-test`) |
| `pnpm plan:events --plan <addr>` | Decoded plan events |
| `pnpm agent:audit` | Read the agent's HCS log back and check for duplicate idempotency keys |
