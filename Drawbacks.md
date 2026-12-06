# Drawbacks and risks

What can disrupt Runway, what it looks like when it happens, and what protects the treasury anyway. Many of these
are not hypothetical: they happened while we built and demoed Runway on testnet, and the "seen" column says when.

The rule that runs through all of them: **when something outside Runway fails, it stops acting rather than guess.**
The deterministic plan on Hedera is the backstop. The price for that safety is that a disruption usually means
"Runway does nothing for a while", which in a slow-moving crash can still cost money.

## 1. The LLM can retire, change or fail

Runway's agent uses a hosted LLM (NVIDIA API Catalog by default; Gemini and Anthropic as alternatives) to propose
the hourly action and to draft crisis plans.

| Risk | What happens | Seen | Mitigation | What is left |
|---|---|---|---|---|
| **Model retired** | The API answers HTTP 404/410 for the configured model | Yes: `meta/llama-3.3-70b-instruct` was retired mid-build (HTTP 410) | The client lists `/v1/models` once and switches to the first available model from a preference list | If every preferred model is gone, the agent runs on its deterministic baseline until the list is updated |
| **Model behaviour changes** | A new or updated model answers differently: longer, other format, different judgement | Yes: a reasoning model spent its whole budget "thinking" and every answer was cut off (`finish_reason length`) | Strict JSON schema, `<think>`/code-fence unwrapping, token floor raised to 4096, every answer re-validated against ENS | Decision *quality* can shift silently between model versions; outcomes are visible on HCS (accepted / rejected and why) but nobody is alerted |
| **Slow or down** | Timeouts, 5xx | Yes: "LLM call timed out" on the live agent | Recorded as rejected; the baseline decides; planning falls back to the deterministic grid | Less nuanced decisions while it lasts |
| **Wrong answer** | Hallucinated size, wrong action | Possible | The validator rejects anything over the ENS caps, below reserves or worse for runway; the LLM never sets limits or addresses | A wrong but *valid* choice (e.g. holding when de-risking would have been better) is not caught |
| **Prompt injection** | Paid data tries to steer the model | Possible | Seller data is reduced to numbers; instruction-like text is flagged and lowers the seller's score | — |
| **API key revoked or expired** | 401/403 | No | Same as "down": baseline mode | Someone must replace the key in Render |

**Bottom line:** losing the LLM degrades judgement, never safety. The crisis plan on Hedera does not use an LLM at all.

## 2. API rate limits and third-party services

Runway depends on public, mostly free endpoints. Each has limits we do not control.

| Service | Used for | If rate-limited or down | Mitigation |
|---|---|---|---|
| NVIDIA / Gemini / Anthropic API | LLM proposals and plan drafts | Requests rejected | One decision per hour by default; baseline on failure |
| Hedera mirror node | Balances, HCS replay, plan state, logs, `/log`, `/users` | Reads fail; the agent cannot verify the treasury | Agent **withholds its heartbeat** (`treasury-unreadable`), so the plan takes over; web pages cache 20–60 s. Note: the mirror also *rejects* some query shapes (a topic filter without a timestamp returned HTTP 400 and silently hid wallet plans until we fixed it) |
| Hashio JSON-RPC relay | Contract reads and writes on Hedera | Transactions and reads fail | Retries on the next tick; scheduled plan checks do not use the relay at all |
| Public Sepolia RPC | ENS reads, CCIP-Read checks, `/users` names | ENS policy unreadable | Agent refuses to act and withholds its heartbeat (`policy-unverified`); a dedicated RPC URL can be configured |
| CCIP-Read gateway (`runway-web`) | `live.runwayagent.eth` | ENS clients get a revert or timeout | Values are recomputable from chain data; gateway keeps the last good agent status for 10 min |
| Blocky402 facilitator (x402) | Settling data payments | Purchase fails (`PAYMENT_FAILED` / `SELLER_DOWN`) | Intent logged first, no double payment; decision uses defaults |
| Data sellers, GDELT, CoinGecko | Volatility, news, history | No fresh signal | Stress test uses the default −30% shock; seller scores drop; news "no articles" is a valid zero-risk answer |
| Render free tier | Hosting all three services | Services sleep after ~15 min; cold start 30–50 s; monthly free-hour cap | Plan execution does not depend on Render; keep-alive or a paid tier for production |

**Bottom line:** any of these can pause the *agent*. None can pause the *plan*, which runs on Hedera's schedule
service and reads only the on-chain oracle and pool.

## 3. Gas and funding problems

Everything on-chain costs fees, and several different balances must stay topped up. This is the most common way
Runway can be disrupted in practice.

| Balance | What it pays for | When it runs out | Seen | Mitigation |
|---|---|---|---|---|
| **Plan gas balance** (HBAR held by each RunwayPlan) | Every scheduled check (~2.6–3.4 HBAR each with a 5M gas limit; Hedera bills at least 80% of the limit) | The plan emits `ScheduleFailed: gas balance below one check` and **stops booking checks**: no checks means no crash sales | Yes: the treasury plan stalled once; the demo plan stopped after ~8 checks; a wallet plan stalled after 3 | `LowBalance` events, a "stalled" badge, the agent watchdog re-arms once funded, `pnpm plan fund`, the `/me` checks-funded counter |
| **Agent account** (HBAR) | Heartbeats, HCS records, x402 purchases, swaps, DCA, re-arming | Agent withholds its heartbeat (`agent-unfunded` below 0.5 HBAR): the plan takes over | No | Health endpoint and HCS show the reason; top up `0.0.11713608` |
| **Agent Sepolia ETH** | ENS report and data-market writes | `report.*` / `buy.*` stop updating | No | Reports are informational; decisions continue |
| **Board signers** (HBAR + Sepolia ETH) | Signing schedules, Safe transactions | Large swaps wait; policy or plan changes cannot be made | No | Small moves within the auto-approve limit continue |
| **Treasury allowance** (HIP-906) | Agent swaps and allowance-funded plans | Swaps refused ("allowance exhausted") | Yes: the agent kept proposing board schedules | The agent now opens one board schedule at a time; the board re-grants |
| **Plan budget** | Total HBAR a plan may sell | `BUDGET_EMPTY`: the plan stops selling even if the crash continues | By design | Budget is a board decision; a new plan version can raise it |
| **User wallet** | Deploy fees, check gas, the protected amount | Deployment fails; a funded plan can still stall later | Yes: a 9M-gas deploy needed 17.8 HBAR (fixed with gas estimation) | `/me` estimates gas and checks the balance before signing |

**Bottom line:** an unfunded plan is a silent failure. It looks "active" but no longer checks the price. Watch
`checksFunded`, the stalled badge and `LowBalance` events, and keep at least ~10 checks funded.

## 4. On-chain conditions that disrupt execution

| Condition | Effect | Seen | Mitigation |
|---|---|---|---|
| **Pool drifts from the oracle** (> 3%) | Price guard rejects every price (`DEX_BAND`): no agent swaps, every plan check reports `ORACLE_INVALID`, no crash sales | Yes: 11.4% on testnet, where there is no arbitrage | `pnpm dex:align` on testnet; on mainnet, deep pools and arbitrage keep the band. Safer to stop than to sell into a manipulated pool, but it means **no protection while the gap lasts** |
| **Stale or frozen oracle** | `ORACLE_INVALID`; no trades | No | Freshness check (`maxAgeSec`); the stress test includes a 6-hour oracle gap |
| **Real crash that is too fast** | Checks run on an interval; between checks the price can move a lot | — | Faster cadence near the trigger (`checkIntervalsSec`), per-sale and daily caps; tranches mean partial protection, not a perfect exit |
| **Thin liquidity** | Sales capped by slippage; large positions take many checks | — | Planner sizes tranches to what the pool absorbs within `max-slippage` |
| **Schedule service capacity** | The wanted second is full | Not observed | Probes +1 … +64 s, then `ScheduleFailed` instead of reverting; anyone can call `check()` |
| **Hedera network upgrades or outages** | Schedules and transactions delayed | No | Nothing Runway can do; checks resume after |
| **ENS policy edited incorrectly** | Hash mismatch: the agent refuses to act | Tested deliberately | The plan already on Hedera keeps running |
| **Price recovers, then crashes again** | A rule re-arms only after the price goes back above its stop | By design | Budget and tranches bound total selling |

## 5. Design limits to be aware of

- **Fail-closed means inaction.** In most failures Runway does nothing rather than something wrong. That protects
  against bad trades but not against a slow bleed during a long outage of a dependency.
- **The fallback is only as good as the approved plan.** If the board approved weak triggers or a small budget, the
  plan will execute exactly that.
- **Testnet stand-ins.** rtUSD and our own seeded pool behave differently from real USDC and deep markets.
- **Unaudited contracts.** Bugs in `RunwayPlan`, the guards or `DcaVault` could lose funds. Testnet only.
- **Centralised pieces.** The CCIP-Read gateway signer, Render hosting and the data sellers are single operators.

## Quick health checklist

| Check | How |
|---|---|
| Plan has checks funded and is not stalled | `pnpm plan status`, home page plan card, `/users` |
| Agent is healthy and funded | https://runway-agent-h20s.onrender.com/health |
| Price guard accepts the price | Home page "HBAR price (guarded)" card says usable |
| LLM answers are accepted | `/log` → decisions: `llm: … accepted` |
| Wallet plans are being heartbeated | `pnpm plan:events --plan <address>` shows `Heartbeat` events |
