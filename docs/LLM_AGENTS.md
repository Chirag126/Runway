# How Runway's agents decide

Runway uses an LLM where judgement helps (choosing an action, proposing plan shapes) and deterministic code
everywhere money moves. The LLM can propose; it can never widen a limit, see a key, or act without the validator.

## 1. The agents in the system

| Agent | Where | Role |
|---|---|---|
| **Runway treasury agent** | `apps/agent` (`runway-agent` on Render), account `0.0.11713608` | Observes, buys data, decides, executes within limits, heartbeats the plans, reports to ENS and HCS |
| **Planner** | `apps/agent/src/planner` (`pnpm plan:draft`, and `POST /plan` for wallets) | Proposes crisis plans (LLM + grid), stress-tests them, publishes the best draft to ENS for board approval |
| **Data sellers** | `apps/seller` (`runway-seller`) | Two competing volatility sellers (A, B) and a news seller, paid over x402 |
| **Client agents (Runway Protect)** | `packages/protect`, `scripts/protect-example.ts` | Any third-party agent can have its own RunwayPlan and heartbeat it with `protect()`; if it goes silent, its plan's fallback rules run on Hedera |
| **The plan contract** | `RunwayPlan` on Hedera | Not an LLM, but the last line of defence: deterministic rules, self-scheduled, runs when every agent is down |

## 2. One tick (every 60 s) and one decision (every hour)

```
observe ──► buy data (x402) ──► decide (LLM + baseline ► validator ► ladder) ──► execute / schedule / hold
   │                                                                               │
   └── heartbeat (or withhold) ◄── health gates                     HCS record + ENS report ◄┘
```

**Observe** (`io.ts`): ENS policy and `policy-hash`; ENSIP-28 board binding vs the treasury key; treasury balances
(mirror node); Chainlink HBAR/USD and the SaucerSwap pool through the price guard; the plan's state (active, paused,
last heartbeat, next check, checks funded); the agent's own balance.

**Health gates → heartbeat** (`gating.ts`). The agent sends the plan heartbeat only if all of these hold: policy
verified, board signers match, plan active and unpaused, plan heartbeat-timeout equals the ENS policy, treasury
readable, agent funded (≥ 0.5 HBAR), agent key present. Otherwise it **withholds** the heartbeat and logs why
(`heartbeat-withheld`). The agent fails closed: if it is confused, the deterministic plan takes over.

**Watchdog.** If the plan's self-scheduling chain is more than 10 minutes overdue and funded, the agent calls the
permissionless `check()` to restart it (`plan-rearmed` on HCS).

## 3. Buying data (x402)

- Products: `hbar-volatility` (sellers A and B compete), `hbar-news` (GDELT headline digest).
- Gates: ENS `data-budget` per month, ≤ ¼ of it per purchase, value of information ≥ 10× price.
- Seller choice: explore each seller twice, then the best score per USD. Scores come from the agent's own HCS
  receipts (usable data, injection attempts, disagreement with the other sellers, settle latency) and are published
  to ENS `buy.sellers`.
- Isolation: responses are reduced to numbers; free text is dropped; instruction-like text is flagged and penalised.
  The LLM only ever sees numbers.
- Effect: fresh signals make the stress scenario harsher: −30% by default, negative news adds 10 or 20 points,
  high volatility can raise it further (capped at −90%). That can turn a hold into a de-risk.

Every step writes HCS: `purchase-intent` before paying (so a restart never pays twice), then `purchase-receipt` or
`purchase-skipped` with the reason.

## 4. The decision engine

`apps/agent/src/engine/engine.ts`, pure and integer-only apart from the LLM call.

**Context given to the LLM** (`proposal.ts`): numbers only, as decimal strings: runway now and under stress, target,
burn, reserve and upcoming payments, guarded price, holdings, policy limits, purchased signals. No keys, no
addresses.

**LLM output** (structured JSON, schema-enforced): `action` (`hold` | `derisk` | `rebuy`), `amount_usdc`,
`max_slippage_bps`, `venue`, `note`.

**Deterministic baseline** (also the LLM-down path):
1. no usable price → hold;
2. USDC below the protected amount (min reserve + payments due in 30 days) → sell HBAR for the shortfall;
3. runway under the stress scenario below target → sell enough HBAR for the stressed runway to reach the target;
4. otherwise hold.

Sizes are clamped to `max-trade`, to the HBAR above the gas reserve, and to what the pool absorbs within
`max-slippage`.

**Validator** re-checks every proposal against ENS and the chain. Rejection codes: `PRICE_INVALID`, `AMOUNT_ZERO`,
`OVER_CAP`, `PROTOCOL`, `SLIPPAGE_PARAM`, `INSUFFICIENT`, `GAS_RESERVE`, `RESERVE_BREACH`, `RUNWAY_RISK`,
`NO_LIQUIDITY`, `SLIPPAGE`.

**Downgrade ladder.** The first valid proposal of [LLM, baseline] wins; otherwise hold. Malformed or truncated LLM
output is recorded as rejected and the baseline acts.

**Status.** `execute` if within `auto-approve-limit`; `needs-approval` if above it but within `max-trade`; else hold.

## 5. Execution (`exec.ts`)

| Status | Path |
|---|---|
| `execute` | `SwapGuard.swapFromAllowance`: spends the board's capped HBAR allowance; output only to the treasury |
| `needs-approval` (or allowance exhausted) | A native Hedera **schedule** of `BoardSwap.swapHbarForUsdc`, payer = treasury; runs when 2 of 3 board members sign; `minOut` from the oracle at execution time. Only one open board schedule at a time |
| refused | Signer mismatch, no path for the action, or over every cap (`swap-refused`) |

## 6. The planner

`apps/agent/src/planner`. A candidate is a handful of human-scale numbers (drop %, tranche %, count, interval,
fallback drop, stop gap, budget %). `compile()` turns it into a full `runway.plan/1` document relative to the
current guarded price. **Limits never come from the LLM**: the per-sale size is the smaller of ENS `max-trade` and
what the pool absorbs within `max-slippage`.

Candidates come from the LLM (structured output) **and** a deterministic grid, so planning works with the LLM off.

**Stress test** (`stress.ts`, `sim.ts`). Every candidate is replayed through the **same evaluator the contract
runs** (shared test vectors with Solidity), check by check, with a constant-product pool model for slippage:

| Scenario | Shape |
|---|---|
| gap-30 | −30% gap and hold |
| bleed-50 | slow −50% over 14 days |
| v-40 | −40% in 6 h, then V-shaped recovery |
| chop-10 | ±10% sideways chop |
| dead-35 | −35% with the agent dead (only FALLBACK rules may act) |
| oracle-gap | crash with a 6-hour oracle gap |
| historical | worst real 14-day HBAR drawdown of the past year (CoinGecko, when available) |

A plan passes only if it respects the policy (heartbeat timeout, slippage, max-trade, budget), no tranche fails
against the oracle `minOut`, it sells in every crash without doing worse than its allowed slippage, and the fallback
rule sells when the agent is silent. Passing plans are ranked; the best draft goes to ENS (`plan.draft-hash`,
`plan.draft`, `plan.stress`, `plan.diff`) for the board to approve.

**For wallets** (`/me`): `POST /plan` runs the same planner for one wallet. The user can let the AI propose, or set
the numbers themselves; either way the plan is stress-tested before it can be deployed.

## 7. LLM providers

| Provider | File | Structured output |
|---|---|---|
| NVIDIA API Catalog (default on Render, keys `nvapi-…`) | `engine/nvidia.ts` | OpenAI `response_format: json_schema`, falling back to top-level `guided_json`; `<think>` blocks and code fences are unwrapped; a retired model (HTTP 404/410) switches once to the first available model from a preference list |
| Google Gemini | `engine/gemini.ts` | `responseFormat` JSON schema (fallback: `responseSchema`) |
| Anthropic | `engine/llm.ts` | `output_config.format` JSON schema |

`LLM_PROVIDER` selects one; the key is detected by prefix. With no key, the agent runs on the baseline and grid.

## 8. Failure modes and what happens

| Failure | Result |
|---|---|
| LLM down, slow, truncated or malformed | Recorded as rejected on HCS; baseline decides |
| Price invalid (stale feed, pool off-band, unconfirmed jump) | Hold; plan checks report `ORACLE_INVALID`; no trade anywhere |
| Data seller down or answers garbage | `purchase-skipped` with the reason; decision uses defaults |
| Policy or board binding changed without approval | No trades, heartbeat withheld, `signer-mismatch` on HCS |
| Agent crashes and restarts | State rebuilt from its own HCS log; idempotency keys prevent double payments or swaps |
| **Agent offline** | Heartbeat goes stale → plan FALLBACK rules arm → Hedera runs them (shown in the demo) |
| Plan chain stalls (gas) | Agent watchdog or anyone calls `check()`; `pnpm plan fund` tops up |

## 9. Where to see it

- `/log`: every decision with its stress result and LLM outcome, purchases, swaps, DCA, heartbeats.
- `/n/runwayagent.eth`: runway recomputed from the chains, hash check, shock response, executions, data market.
- `https://runway-agent-h20s.onrender.com/health`: the agent's current status and last decision.
- ENS: `report.*`, `buy.*`, `plan.*` on `runwayagent.eth`.
