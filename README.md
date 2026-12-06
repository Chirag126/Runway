# Runway

**An AI treasury agent that plans for the crash before it happens. The board approves the plan on ENS, and Hedera
runs it on its own schedule, even when the agent is offline.**

> Built for ETHGlobal **Agentic Markets** (Dec 3–6, 2026). Targets: Hedera *Smartest DeFi Agent* and ENS *Best
> Integration of AI Agents with ENSv2*. (Hedera testnet + Sepolia ENSv2).

- Live app: https://runway-web-mdff.onrender.com (Render free tier: the first request after idle can take ~30–50 s)
- Agent health: https://runway-agent-h20s.onrender.com/health
- Data seller (x402): https://runway-seller.onrender.com/health

---

## Index

- [Project overview](#project-overview)
- [Architecture](#architecture)
- [How the Hedera core works](#how-the-hedera-core-works)
- [How the ENSv2 core works](#how-the-ensv2-core-works)
- [Runway before the outage](#runway-before-the-outage)
  - [What would happen without the outage protection](#what-would-happen-without-the-outage-protection)
- [The Outage Problem, solved](#the-outage-problem-solved)
- [What happens on-chain during an outage](#what-happens-on-chain-during-an-outage)
- [The Heartbeat](#the-heartbeat)
- [Highlights](#highlights)
- [Components](#components)
- [Deployed contracts and accounts (testnet)](#deployed-contracts-and-accounts-testnet)
- [Quick start](#quick-start)
- [Don't trust us. Verify it in 2 minutes](#dont-trust-us-verify-it-in-2-minutes)
- [Edge cases and safeguards](#edge-cases-and-safeguards)
- [Known limitations](#known-limitations)
- [Documentation](#documentation)
- [Security](#security)
- [What was set up before the event](#what-was-set-up-before-the-event)
- [License](#license)

## Project overview

DAO and startup treasuries hold volatile assets and pay bills in dollars. When the market crashes, the agent or the
person managing the treasury is usually the first thing that fails: a server is down, a key holder is asleep, an LLM
times out. Runway turns crisis management into something you **approve in calm times and verify on-chain**:

1. **The board sets the policy in ENS.** `runwayagent.eth` (ENSv2, owned by a Safe) holds the treasury rules: runway
   target, monthly burn, max trade, auto-approve limit, slippage, data budget, heartbeat timeout.
2. **The agent plans.** It reads live data (Chainlink HBAR/USD on Hedera, the SaucerSwap pool, news and volatility it
   buys over x402), proposes a crisis plan with an LLM, and stress-tests every candidate against crash scenarios using
   the *same evaluator the contract runs*.
3. **The board approves the plan hash.** The plan's hash goes into ENS. The Hedera contract can only be activated with
   that exact hash by the 2-of-3 treasury key.
4. **Hedera executes, with or without the agent.** `RunwayPlan` books its own next check through Hedera's schedule
   service (HIP-1215). While the agent heartbeats, only the always-on rules can fire. If the heartbeat goes stale,
   the fallback rules arm and the contract sells on its own. No keeper, no cron job, no server.
5. **Everything is auditable.** Every decision, purchase, swap and heartbeat goes to Hedera Consensus Service. The
   live runway is served from ENS through CCIP-Read and can be recomputed by anyone from chain data.

The same machinery is offered to **any wallet** (`/me`): claim a free `<name>.users.runwayagent.eth`, deploy your own
crash-protection plan from MetaMask or HashPack, or run a smart DCA vault. Other agents can use **Runway Protect**
(`@runway/protect`) to get a plan that runs when *they* go down.

**Other agents:** go offline in an outage, and the treasury rides the crash unprotected.

**Runway:** the board-approved ENSv2 plan keeps running on Hedera, selling in capped, oracle-checked tranches until the agent is back.

## Architecture

```mermaid
flowchart LR
  subgraph ENS["Sepolia · ENSv2"]
    N["runwayagent.eth<br/>policy · plan hash · signers"]
    L["live.runwayagent.eth<br/>CCIP-Read"]
    U["*.users.runwayagent.eth"]
    I["ERC-8004 #11634"]
  end
  subgraph AGENT["runway-agent (Render)"]
    A1["observe: oracle, pool, treasury, ENS"]
    A2["buy data (x402)"]
    A3["LLM proposal + baseline"]
    A4["validator + stress test"]
    A5["execute / schedule / heartbeat"]
  end
  subgraph HEDERA["Hedera testnet"]
    P["RunwayPlan<br/>self-scheduling (HIP-1215)"]
    G["OracleGuard · SwapGuard · BoardSwap"]
    T["Treasury 2-of-3"]
    S["SaucerSwap V1"]
    C["HCS topics"]
  end
  SEL["x402 sellers"] -- data --> A2
  N --> A1
  A1 --> A2 --> A3 --> A4 --> A5
  A5 -- heartbeat --> P
  A5 -- swap / schedule --> G
  A5 -- records --> C
  A5 -- report.* buy.* --> N
  P -- scheduled check --> P
  P -- sell tranche --> S
  G --> S
  T -- allowance --> G
  W["runway-web + CCIP gateway"] --> L
  W -. reads .-> HEDERA
  W -. reads .-> ENS
```

| Step | Where | What happens |
|---|---|---|
| 1. Policy | ENS | The Safe writes the policy records and `policy-hash`; board members sign ENSIP-28 consents |
| 2. Observe | Agent | Reads and verifies the policy hash, board binding, treasury balances, the guarded price (oracle + pool) |
| 3. Buy data | Agent → sellers | Pays for volatility and news over x402 when the value of information exceeds 10× the price and the ENS data budget allows |
| 4. Decide | Agent | The LLM proposes an action in structured JSON; a deterministic baseline runs too; a validator re-checks every field against ENS; the downgrade ladder is LLM → baseline → hold |
| 5. Act | Agent → Hedera | Within the auto-approve limit: `SwapGuard` swap from the allowance. Above it: a native schedule of `BoardSwap` for the board to sign |
| 6. Plan | Agent → ENS | The planner drafts a crisis plan, stress-tests it and publishes `plan.draft-hash` + stress report; the board approves the hash |
| 7. Run | Hedera | `RunwayPlan.check()` runs on schedule, evaluates the rules against the guarded price and the heartbeat, sells tranches, books the next check |
| 8. Audit | HCS + ENS | Every step is an HCS record; `report.*` and CCIP-Read expose the live state |

## How the Hedera core works

| What | How Runway uses it | Why it matters |
|---|---|---|
| **Self-scheduling contracts (HIP-1215)** | `RunwayPlan.check()` books the next check through the schedule service system contract (`0x16b`) *before* it acts, probes capacity at +1…+64 s, and emits `ScheduleFailed` instead of reverting | The crisis plan runs with **zero off-chain infrastructure**. We proved swaps inside a scheduled call in a spike first ([SPIKE-HIP1215](docs/SPIKE-HIP1215.md)) |
| **Heartbeat-gated fallback rules** | The agent calls `heartbeat()`; FALLBACK rules can only fire once the last heartbeat is older than the ENS `heartbeat-timeout` | The outage case is enforced **by the contract**, not by the agent's good behaviour |
| **Fail-closed agent** | The agent *withholds* its heartbeat if it cannot verify the ENS policy, the board signers, the plan or its own funding | A confused or compromised agent hands control to the deterministic plan instead of trading |
| **Threshold keys + native scheduled transactions** | Treasury `0.0.11718021` is a 2-of-3 key. Moves above the auto-approve limit become native Hedera schedules of `BoardSwap` that execute only when two board members sign | Human approval for large moves without a multisig contract |
| **HIP-906 account allowances** | The board grants `SwapGuard` / the plan a capped HBAR allowance; HBAR stays in the treasury until a swap | Spending limits enforced by the network, not by our code |
| **On-chain price guard** | `OracleGuard` checks Chainlink HBAR/USD freshness, max move, a 3-read jump confirmation, and the SaucerSwap pool within a band of the feed | A manipulated pool or stale oracle stops every swap (we saw it reject a live price in the demo) |
| **Hedera Consensus Service** | Three topics (decisions, plans, governance). Every record has an idempotency key; a restarted agent **rebuilds its state from its own HCS log** | A tamper-evident audit trail that is also the agent's memory |
| **x402 on Hedera** | The agent pays two competing data sellers and a news seller in HBAR through the Blocky402 facilitator, under an ENS data budget and a value-of-information gate | The agent pays for its own data, and every receipt is on HCS |
| **Agent identity** | HCS-14 UAID for the agent account, ERC-8004 agent #11634 (Sepolia), linked from ENS by ENSIP-25 | One identity that resolves from Hedera, Ethereum and ENS |

More: [docs/HEDERA.md](docs/HEDERA.md).

## How the ENSv2 core works

| What | How Runway uses it | Why it matters |
|---|---|---|
| **Policy as ENS records** | `runwayagent.eth` text records hold the policy; `policy-hash` commits to all of them | The agent, the contract and the UI read the same rules from one public place |
| **Per-key roles on the PermissionedResolver** | The Safe owns the name. The agent key gets `ROLE_SET_TEXT` only for `report.*`, `buy.*` and `plan.*` keys. Writing `max-trade` reverts with `EACUnauthorizedAccountRoles` (tested on Sepolia) | The agent can report but **cannot change its own limits** |
| **Board identity across chains (ENSIP-28)** | Each board member signs a consent binding their Hedera account (chain 296) to the name; the agent checks the signers match the treasury's 2-of-3 key | A signer change on Hedera that was not approved in ENS stops the agent (logged as `signer-mismatch` on HCS) |
| **Live data through CCIP-Read** | `live.runwayagent.eth` uses `RunwayOffchainResolver`; a gateway computes runway, stressed runway and status from Hedera data and signs it; the resolver verifies the signature | Any ENS client reads the treasury's live runway, and it stays correct while the agent is down |
| **Agent records (ENSIP-26, ENSIP-25, ENSIP-31)** | `agent-context`, `agent-endpoint[...]`, `agent-registration[<ERC-7930 registry>][11634]`, payment preference | Other agents discover Runway, its ERC-8004 identity and how to pay it from the name |
| **A data market on ENS** | The agent writes `buy.hbar-volatility`, `buy.hbar-news` (its demand and budget) and `buy.sellers` (seller scores) | Sellers see demand and reputation without a marketplace server |
| **Subnames for users** | `users.runwayagent.eth` runs on our `RunwayUsers` registry (ENSIP-10): anyone claims `<label>.users.runwayagent.eth` and stores their plan there | Each wallet's plan has a human-readable, verifiable home |

More: [docs/ENSv2.md](docs/ENSv2.md).

## Runway before the outage

On a normal day Runway runs like a careful finance team that keeps its books in public. Every hour it does the
loop below, and every step leaves a record on Hedera or in ENS.

| Every hour, Runway… | On-chain trace |
|---|---|
| **Reads the rules it is held to**: verifies the board policy against `policy-hash` and checks that the treasury's 2-of-3 key still matches the board members who signed in ENS | ENS records + ENSIP-28 consents |
| **Prices HBAR the paranoid way**: Chainlink feed, SaucerSwap pool and the last accepted price must all agree before any number is trusted | Guarded price in every `decision` record |
| **Shops for information, and haggles**: buys volatility from two competing sellers and news from a third, only when the data is worth ≥ 10× its price, within a monthly budget the board set | x402 payments in HBAR, `purchase-receipt` on HCS, seller scores in ENS `buy.sellers` |
| **Asks "how many months can we pay salaries?"**: computes runway now and after a −30% shock (harsher when its data says so) against the board's target | `decision` on HCS, `report.runway` in ENS, `live.runwayagent.eth` |
| **Lets an LLM argue, then checks the maths**: the LLM proposes hold, de-risk or rebuy; a validator re-checks every number against ENS; if anything is off, a deterministic baseline or "hold" wins | LLM outcome (accepted / rejected, and why) in the `decision` record |
| **Acts within its own authority, and asks for more**: small moves swap from the board's capped allowance; bigger ones become a native Hedera schedule that waits for 2 of 3 board signatures | `swap-executed` / `swap-scheduled` on HCS, SaucerSwap tx |
| **Rehearses the next crash**: drafts crisis plans and replays them through six crash scenarios (seven with real HBAR history) using the contract's own evaluator, including one where the agent is dead | `plan.draft`, `plan.stress` in ENS |
| **Proves it is alive and sane**: heartbeats the crisis plan only when every check above passed | `heartbeat-sent` / `heartbeat-withheld` on HCS |
| **Looks after other wallets too, and itself**: heartbeats users' personal plans, runs their DCA within their own caps, and restarts the treasury plan's chain if it ever stalls | `dca-*`, `plan-rearmed` on HCS |

In other words, the hour-by-hour agent is useful on its own: data-driven, budget-aware, auditable and never above
its limits. But all of that still depends on one server staying up.

### What would happen without the outage protection

Take the same agent and remove the self-scheduling plan. Now replay the moment that matters:

| Moment | An ordinary treasury agent | Runway |
|---|---|---|
| HBAR starts falling | Agent reacts, if it is up | Agent reacts, and the pre-approved plan is already armed on Hedera |
| The agent's server dies (or its RPC, LLM or key store) | **Nothing happens.** No trades, no alerts, and the dashboard may freeze or go blank | Heartbeat goes stale → the contract's fallback rule arms |
| The crash keeps going | The treasury rides it all the way down. For a treasury held in HBAR, every 10% drop is 10% less runway: fewer months of salaries | Tranches are sold into the stable asset at oracle-checked prices, within caps, at a pace the board approved |
| The board wants to know what is going on | Nobody knows the true position until someone restarts the agent | `live.runwayagent.eth` and `/n/runwayagent.eth` keep showing the runway, computed from chain data |
| Someone "fixes" it in a panic | Manual trades, unclear authority, no audit trail | Board approvals go through native schedules; every action is already on HCS |
| The price recovers | Whatever damage happened is locked in | Selling stops above the plan's stop price and the rule re-arms |

The difference is not a smarter model; it is **where the decision lives**. An ordinary agent keeps its plan in its
own memory, and that memory dies with the server. Runway's plan lives on Hedera, its authority lives in ENS, and
the agent is only needed to make it better, not to make it run.

## The Outage Problem, solved

Most AI agents fail exactly when they are needed: in a crash, servers go down, RPCs time out, LLMs stall and keys
are unreachable. An agent that has to be *online* to protect a treasury is a single point of failure. Runway moves
the decision **ahead of the outage** and the execution **onto Hedera**.

ENSv2 is the plan's **source of truth:** the board's limits and the approved plan hash live in runwayagent.eth, so the contract can only run the exact plan the board signed, and live.runwayagent.eth keeps serving the treasury's real runway through CCIP-Read while the **agent is down**.

| When | What decides | What happens |
|---|---|---|
| **Calm times** | The agent (LLM + deterministic planner) | Drafts crisis plans, stress-tests each one against six crash scenarios (one of them: the agent is dead) with the contract's own evaluator, publishes the best draft to ENS |
| **Approval** | The board | Approves the plan **hash** in ENS; only that exact plan can be activated on Hedera by the 2-of-3 treasury key |
| **Agent healthy** | The agent, live | Decides every hour from live data (oracle, pool, x402 volatility and news), trades within its limits, and heartbeats the plan. The plan's FALLBACK rules stay blocked (`HEARTBEAT_FRESH`) |
| **Agent confused** | The agent's health gates | If it cannot verify the ENS policy, the board signers, the plan or its own funding, it **withholds** its heartbeat on purpose and hands control to the plan |
| **Agent offline** | The approved plan, on Hedera | The heartbeat goes stale, the FALLBACK rules arm, and the self-scheduled checks sell in tranches through the price guard, with caps and slippage limits, with no server involved |
| **Chain stalls** | Anyone | `check()` is permissionless: the agent's watchdog, the board or anyone can restart the chain; it can never run early or twice |
| **Throughout** | Chain data | `live.runwayagent.eth` and `/n/runwayagent.eth` recompute the runway from Hedera + ENS, so the board sees the truth during the outage |

**Proven on testnet** (demo wallet plan `0.0.11744001`, every step is a contract event):

| Time (UTC, Dec 5) | Check | Rule result | What it shows |
|---|---|---|---|
| 10:41 | activated | `PlanActivated` with the approved hash | Activation counts as the first heartbeat |
| 10:42 → 11:26 | #1 – #4 | `NOT_TRIGGERED, HEARTBEAT_FRESH` | Heartbeat younger than the 60 min timeout: the contract blocks the fallback rule |
| — | | | **`runway-agent` suspended on Render** |
| 11:41 | #5 | `NOT_TRIGGERED, EXECUTE` | Heartbeat stale: sold 0.3 HBAR → 0.0134 USD (tranche 1) |
| 11:56 | #6 | `NOT_TRIGGERED, EXECUTE` | Sold 0.3 HBAR → 0.0134 USD (tranche 2), [HashScan](https://hashscan.io/testnet/transaction/1796471815.064913198) |
| 12:11 | #7 | `NOT_TRIGGERED, DONE` | Both tranches used: the plan stops by itself |

Note: this demo plan's only heartbeat was its activation. A bug (fixed after the demo) meant the agent did not find wallet plans, so it heartbeated only the treasury plan `0.0.11729685`, which shows regular `Heartbeat` events. The contract behaviour shown here (fresh → blocked, stale → sell) is the same either way.

Replay it: `pnpm plan:events --plan 0x0d37e2a18a60b85bf40356727545186cbb9d94a0 --limit 40`. (The demo plan's fallback
trigger was staged 2% above the price so the outage could be shown on demand; it is labelled "STAGED OUTAGE DEMO"
on-chain. A real plan triggers on a price drop.)

## What happens on-chain during an outage

Step by step, every row below is a transaction or a contract check on Hedera (row 9 is ENS):

| # | On-chain activity | What it achieves |
|---|---|---|
| 1 | Healthy agent calls `heartbeat()` about every 20 min | Fallback rule stays blocked: checks report `HEARTBEAT_FRESH` |
| 2 | Agent goes offline (or **goes quiet on purpose** if it cannot verify the policy, board or funding) | No more heartbeats |
| 3 | After the board's timeout (60 min on testnet), the heartbeat is stale | Fallback rule arms |
| 4 | The plan's self-scheduled `check()` runs (a Hedera schedule booked by the previous check) | No server needed |
| 5 | The check reads the guarded price (Chainlink + pool, freshness, max move) | No selling on a bad or manipulated price |
| 6 | It sells one tranche of HBAR on SaucerSwap, with slippage limit, per-sale and daily caps | Locks in dollar value, so the runway stops shrinking |
| 7 | It books the next check, then repeats | Gradual selling, not panic |
| 8 | Stops when the price recovers above the stop price, the tranches are used, or the budget is empty | Never sells more than approved |
| 9 | Throughout, `live.runwayagent.eth` (ENS, CCIP-Read) and the profile page keep showing the runway from chain data | The board sees the truth while the agent is down |
| 10 | Anyone can call `check()` if the chain ever stalls; it never runs early or twice | No single point of failure |

## The Heartbeat

The heartbeat is a one-line contract call, `RunwayPlan.heartbeat()`, that records "the agent is alive **and** sure of
its facts" on Hedera. It is the switch between the two brains of the system: the live AI agent and the
pre-approved plan.

```
agent healthy ──► heartbeat() every ~20 min ──► FALLBACK rules blocked   (HEARTBEAT_FRESH)
agent silent  ──► no heartbeat for > 60 min ──► FALLBACK rules armed      (plan acts alone)
```

**How it works**

| Piece | Detail |
|---|---|
| Who may beat | Only the plan's agent address (`NotAgent` revert otherwise), so nobody can fake "alive" |
| What is stored | `lastHeartbeat = block.timestamp`, plus a `Heartbeat` event |
| The timeout | `heartbeat-timeout` comes from the board's ENS policy (3600 s on testnet). The agent refuses to beat a plan whose timeout differs from ENS |
| The rhythm | Three beats per timeout (every ~20 min for a 60 min timeout), so one missed tick or a slow RPC never lets the plan go stale by accident |
| Who reads it | The contract, at every scheduled check: FALLBACK rules report `HEARTBEAT_FRESH` until `now − lastHeartbeat > timeout` |
| The record | Every beat is `heartbeat-sent` on HCS; every skipped beat is `heartbeat-withheld` **with the reasons** |

**A Heartbeat you have to earn**

Most "dead man's switches" only ask whether a process is running. Runway's agent beats only if all of these pass:

| Gate | If it fails |
|---|---|
| ENS policy records match `policy-hash` | `policy-unverified` |
| Board signers in ENS (ENSIP-28) match the treasury's 2-of-3 key | `signer-mismatch` |
| Plan is deployed, active and not paused | `no-plan` / `plan-inactive` / `plan-paused` |
| Plan's heartbeat timeout equals the ENS policy | `plan-policy-mismatch` |
| Treasury readable from the mirror node | `treasury-unreadable` |
| Agent holds ≥ 0.5 HBAR | `agent-unfunded` |
| Agent key present | `read-only` |

So the heartbeat means more than "the server is up". It means **the agent can still prove it is acting under the rules
the board approved**. A hacked, misconfigured, unfunded or confused agent goes quiet on purpose, and the plan that
the board approved and the stress test passed takes over. Fail-closed, by design.

**One "heartbeat", many uses**

| Use | How |
|---|---|
| Treasury crisis plan | Runway's agent beats `RunwayPlan 0.0.11729685` |
| Every wallet's personal plan | Runway's agent beats each user plan it is named on in `PlanFactory` |
| Other AI agents (Runway Protect) | A third-party agent names *itself* as the plan's agent and calls `protect().heartbeat()`; if it crashes, its own plan protects its own funds. Runway never signs for it |
| Status everywhere | The dashboard shows "heartbeat fresh" or "agent offline: fallback rules armed", and `live.runwayagent.eth` serves it through ENS |
| Proof of the outage | Demo plan: `HEARTBEAT_FRESH` on checks #1–#4, then no heartbeat for over an hour with the agent suspended, `EXECUTE` on #5 and #6 |

## Highlights

| | |
|---|---|
| 🛡️ Survives its own outage | 4 checks blocked while the heartbeat was fresh, then 2 tranches sold by the contract once it went stale with the agent suspended, then it stopped by itself |
| ⏱️ No keeper | HIP-1215 self-scheduling: 26+ checks on the main plan, each one booked by the previous one |
| 🧪 Stress-tested before deploy | 6 crash scenarios (plus the worst real 14-day HBAR drawdown when CoinGecko data is available), replayed through the contract's own evaluator |
| 🔐 Agent can't raise its own limits | ENSv2 per-key roles; board approval by plan hash; 2-of-3 threshold key for large swaps |
| 📜 Full audit trail | 3 HCS topics, idempotent records, state rebuilt from the log on restart |
| 💸 Pays for its data | x402 in HBAR to competing sellers, scored by receipts, budget from ENS |
| 🪪 On-chain identity | ERC-8004 #11634 + HCS-14 UAID, linked by ENSIP-25 |
| 👛 For every wallet | Free ENS subname, personal crash plan, smart DCA, Runway Protect SDK |

## Components

| Component | Path | What it does |
|---|---|---|
| Web app | `apps/web` | Next.js. Dashboard, treasury profile `/n/[ensName]`, decision log `/log`, wallet app `/me`, users directory `/users`, CCIP-Read gateway `/api/ccip`, ERC-8004 registration file |
| Agent | `apps/agent` | Tick loop: observe → buy data → decide → execute → heartbeat → report. Planner, stress simulator, LLM clients (NVIDIA, Gemini, Anthropic), wallet services (personal plans, DCA) |
| Example seller | `apps/seller` | x402 seller: two competing volatility sellers (A and B) and a news digest (GDELT), paid in HBAR |
| `@runway/core` | `packages/core` | Canonical JSON + hash, policy/plan schemas, runway maths, the rule evaluator (shared test vectors with Solidity), guarded price, watchdog, HCS-14 UAID |
| `@runway/hedera` | `packages/hedera` | Mirror client, HCS envelopes, SDK helpers, key handling |
| `@runway/ens` | `packages/ens` | ENSv2 reads/writes, CCIP-Read gateway + verifier, ENSIP-24/25/26/28/31 helpers |
| `@runway/dex` | `packages/dex` | SaucerSwap V1/V2 quotes, impact, splitting, guarded swap, pool alignment |
| `@runway/config` | `packages/config` | Network constants, per-role env loading, `deployments/<network>.json` |
| `@runway/protect` | `packages/protect` | Heartbeat SDK for third-party agents protected by their own RunwayPlan |
| Contracts | `contracts/src` | `RunwayPlan`, `PlanFactory`, `PlanEvaluator`, `OracleGuard`, `SwapGuard`, `BoardSwap`, `DcaVault`, `RunwayOffchainResolver`, `RunwayUsers` (Foundry, 70 tests) |
| Scripts | `scripts` | Setup, deploy, plan lifecycle (`pnpm plan …`), ENS setup, verification, secret scan |

## Deployed contracts and accounts (testnet)

All IDs come from [`packages/config/deployments/testnet.json`](packages/config/deployments/testnet.json).

**Hedera testnet**

| Name | ID | EVM address | Role |
|---|---|---|---|
| RunwayPlan v3 (main) | [0.0.11729685](https://hashscan.io/testnet/contract/0.0.11729685) | `0x5ae5035acf46b5dce4672d8cc7f63854c1073f83` | The treasury's self-scheduling crisis plan |
| PlanFactory | [0.0.11723568](https://hashscan.io/testnet/contract/0.0.11723568) | `0x83738d71671678ddb9abe808ef08bfef5ae3fce4` | Registry of every plan (treasury and wallets) |
| OracleGuard | [0.0.11728561](https://hashscan.io/testnet/contract/0.0.11728561) | `0xb8c95244aaaa8959cba33fce90b853ce961401ed` | Chainlink freshness, jump confirmation, DEX band |
| SwapGuard | [0.0.11728562](https://hashscan.io/testnet/contract/0.0.11728562) | `0x4ffc9d921efafc18ac7fe6b812b19b02819ec0dc` | Agent swaps from the board's capped allowance |
| BoardSwap | [0.0.11728563](https://hashscan.io/testnet/contract/0.0.11728563) | `0xe566ef1451272ed44969c0440342626b640ebf9c` | Large swaps via board-signed schedules |
| DcaVault | [0.0.11733638](https://hashscan.io/testnet/contract/0.0.11733638) | `0xc13597da66d5c09661c32d405a73aa21977cee70` | Smart DCA for wallets |
| OracleGuard (DCA) | [0.0.11733637](https://hashscan.io/testnet/contract/0.0.11733637) | `0x65e1009e1edbac18bb515518e09d1f9c998f89d7` | Price guard for the DCA vault |
| Demo wallet plan | [0.0.11744001](https://hashscan.io/testnet/contract/0.0.11744001) | `0x0d37e2a18a60b85bf40356727545186cbb9d94a0` | Staged outage demo: sold with the agent offline |
| Treasury (2-of-3) | [0.0.11718021](https://hashscan.io/testnet/account/0.0.11718021) | | Holds HBAR + rtUSD |
| Agent account | [0.0.11713608](https://hashscan.io/testnet/account/0.0.11713608) | `0xF9c18A176D7580D08797726B5215bE8eF5837b71` | Heartbeats, HCS, x402, swaps within limits |
| rtUSD (test stand-in for USDC) | [0.0.11728533](https://hashscan.io/testnet/token/0.0.11728533) | | 6-decimals HTS token (disclosed) |
| WHBAR/rtUSD pool (SaucerSwap V1) | | `0xae2becebd0a6287c03b7ba36694ddecfbc13e6d0` | Seeded by us at the oracle price |
| HCS topics | [decisions 0.0.11718228](https://hashscan.io/testnet/topic/0.0.11718228) · [plans 0.0.11718230](https://hashscan.io/testnet/topic/0.0.11718230) · [governance 0.0.11718232](https://hashscan.io/testnet/topic/0.0.11718232) | | Audit trail |

**Sepolia (ENSv2)**

| Name | Address | Role |
|---|---|---|
| `runwayagent.eth` owner (Safe) | `0x6E915b09aFD407B6670e1eeE626e90e18eB09bc2` | Board multisig owning the name |
| PermissionedResolver | `0x4C0fC82ca625FcC79aeE314A26BCD399214aC956` | Policy records with per-key roles |
| Subregistry | `0xF89F0f9dC2252fEF462BfA86f2001F850dB732DC` | `*.runwayagent.eth` |
| RunwayOffchainResolver | `0x0f44e9c83277b98cb5cb4c64d7c9b28b540135f5` | CCIP-Read for `live.runwayagent.eth` |
| RunwayUsers | `0xbae06c7a631857395be34811319fbdc6ec38afa4` | Resolver/registry for `*.users.runwayagent.eth` |
| ERC-8004 IdentityRegistry | `0x8004A818BFB912233c491871b3d84c89A494BD9e` | Agent #11634 |

## Quick start

Requirements: Node 22 LTS, pnpm (via corepack), Git, Foundry. Commands are for Windows PowerShell; they work the
same in bash.

```powershell
git clone https://github.com/Chirag126/Runway.git
cd Runway
corepack enable
pnpm install                 # also installs the secret-scan pre-commit hook
Copy-Item .env.example .env  # fill in .env; it is git-ignored and must never be committed
pnpm build
pnpm test                    # TypeScript tests
pnpm contracts:test          # Foundry tests
pnpm verify:network          # read-only checks of every external dependency
```

Run it locally:

```powershell
pnpm --filter @runway/web dev      # http://localhost:3000
pnpm --filter @runway/agent start  # needs AGENT_* and an LLM key in .env
pnpm seller                        # example x402 seller on :4021
```

Useful commands against the deployed testnet system:

```powershell
pnpm plan status                       # main plan: checks, gas, heartbeat, watchdog verdict
pnpm plan arm                          # restart a stalled self-scheduling chain (check() is permissionless)
pnpm plan:events --plan 0x0d37e2a18a60b85bf40356727545186cbb9d94a0   # decoded plan events
pnpm ens:live --check                  # resolve live.runwayagent.eth through CCIP-Read and verify it
pnpm agent:audit                       # read the agent's HCS log back and check for duplicates
```

Deploying your own copy (treasury, topics, guards, plan, ENS) is described step by step in [BUILD.md](BUILD.md).

## Don't trust us. Verify it in 2 minutes

Every claim in this README can be checked by someone who has never seen the code. No login and no keys are
needed; the commands use the repo and read public data only.

| Claim | Check it | What you should see |
|---|---|---|
| The plan ran with the agent offline | [HashScan: tranche 2 sale](https://hashscan.io/testnet/transaction/1796471815.064913198) | A scheduled contract call to `0x0d37…94a0` that sold HBAR, `SUCCESS` |
| The contract blocked the fallback while the heartbeat was fresh | `pnpm plan:events --plan 0x0d37e2a18a60b85bf40356727545186cbb9d94a0 --limit 40` | `HEARTBEAT_FRESH` on checks #1–#4, then `EXECUTE` on #5 and #6, then `DONE` |
| No keeper: the plan books its own checks | [HashScan: RunwayPlan 0.0.11729685](https://hashscan.io/testnet/contract/0.0.11729685) → Events | A long chain of checks, each scheduled by the previous one |
| ENS serves the live runway, even with the agent down | `pnpm ens:live --check` | Runway, stressed runway and inputs, resolved through CCIP-Read with the signature verified |
| The agent cannot raise its own limits | [Etherscan: role test](https://sepolia.etherscan.io/tx/0x01fe31fa05392344c66d1697971e336799821cb712f2c5f7abdbb5ab4bb56e4e) | The agent may write `report.status`; writing `max-trade` reverts (`EACUnauthorizedAccountRoles`) |
| Every decision is on the record | [/log](https://runway-web-mdff.onrender.com/log) or [HCS topic 0.0.11718228](https://hashscan.io/testnet/topic/0.0.11718228) | Decisions with stress results, x402 purchases, swaps, heartbeats |
| The agent never double-spends | `pnpm agent:audit` | No duplicate idempotency keys in its HCS log |
| The agent has a portable identity | [ERC-8004 registration](https://runway-web-mdff.onrender.com/api/agent/registration.json) | Agent #11634, its HCS-14 UAID and the ENS name, linked by ENSIP-25 |

## Edge cases and safeguards

What can go wrong in a crash, and what stops it. "Who enforces" matters: anything marked **contract** or
**network** holds even if the agent is compromised.

| Edge case | What happens | Who enforces |
|---|---|---|
| Agent offline (crash, deploy, outage) | Heartbeat goes stale → FALLBACK rules arm → the plan sells on its own schedule | Contract (RunwayPlan) |
| Agent online but confused (policy, signers, plan or funding unverifiable) | Agent **withholds** its heartbeat and does not trade; the plan takes over | Agent health gates |
| Agent below 0.5 HBAR | Heartbeat withheld (`agent-unfunded`), so the plan does not depend on a broke agent | Agent health gates |
| Stale oracle or feed from the future | No trade anywhere (`ORACLE_INVALID`) | Contract (OracleGuard) |
| Pool manipulated or drifted from the oracle | Price rejected beyond a 3% band (`DEX_BAND`); seen live in the demo | Contract (OracleGuard) |
| Flash crash or spike on one reading | A large move counts only after 3 consecutive fresh, in-band reads from distinct feed rounds | Contract (OracleGuard) |
| Thin pool | Each sale is clamped to what the pool absorbs within `max-slippage`; `minOut` comes from the oracle | Planner + contract |
| Swap reverts mid-check | The tranche is rolled back exactly; the next check is already booked, so the chain continues | Contract |
| Price recovers | Selling stops above `stopAbove`; the rule re-arms only after it does | Contract |
| A crash that keeps going | Daily cap, per-sale cap, plan budget and one tranche per check (`CAP_REACHED`, `BUDGET_EMPTY`, `SKIPPED_ONE_PER_CHECK`) | Contract |
| Someone calls `check()` early or twice | No-op: a check never runs before its time or twice | Contract |
| Schedule capacity full at the wanted second | Probes +1, +2, +4 … +64 s; on failure emits `ScheduleFailed` instead of reverting | Contract (HIP-1215) |
| Plan runs low on gas | `LowBalance` events; the agent's watchdog re-arms a stalled chain; anyone can call `check()` | Contract + agent + anyone |
| LLM hallucinates a big trade | Validator rejects it (`OVER_CAP`, `RUNWAY_RISK`, `RESERVE_BREACH`, …); the baseline or hold wins | Agent validator |
| LLM down, slow, truncated or malformed | Recorded as rejected on HCS; the deterministic baseline decides | Agent ladder |
| Prompt injection through paid data | Seller data is reduced to numbers; instruction-like text is flagged and lowers the seller's score | Agent extraction |
| Seller takes payment then fails | `purchase-skipped` with the reason on HCS; budget accounted; the seller's score drops | Agent + HCS |
| Agent crashes mid-payment or mid-swap | Intent is written to HCS first; on restart the agent rebuilds from its log and never repeats it | Agent + HCS |
| Agent key stolen | It can write only `report.*`, `buy.*`, `plan.*` in ENS, spend only the capped allowance, and send output only to the treasury | ENS roles + network allowance + SwapGuard |
| Treasury key changed without the board's ENS consent | `signer-mismatch` → no trades, heartbeat withheld, logged to HCS governance | Agent (ENSIP-28 check) |
| Policy records edited without a matching `policy-hash` | Agent refuses to act and withholds its heartbeat | Agent + ENS |
| A plan the board did not approve | `plan:deploy` refuses it, and only the treasury can activate it, with the exact approved hash | Deploy gate + contract |
| Large move above the auto-approve limit | A native schedule that runs only with 2 of 3 board signatures; one open at a time | Network (threshold key) + BoardSwap |
| Board takes hours to sign | `minOut` is computed when the swap executes, not when it was proposed | BoardSwap |
| Web app or gateway asleep | The runway is recomputable from chain data; the gateway keeps the last good agent health for 10 min | Gateway |

## Known limitations

A fuller list of risks, with what happened on testnet and how each is handled: [docs/Drawbacks.md](docs/Drawbacks.md).

| Limitation | Impact | Mitigation / status |
|---|---|---|
| Unaudited contracts, testnet only | Not for real funds | Mainnet needs `RUNWAY_ALLOW_MAINNET=yes`, tiny caps and the pause switch |
| rtUSD instead of USDC, and a pool we seeded | No arbitrage on testnet, so the pool drifts from the oracle | `pnpm dex:align` re-aligns it; the price guard refuses to trade when the gap is above 3% |
| Each scheduled check is budgeted at ~2.6 HBAR (5M gas limit, Hedera bills ≥80%) | Plans need regular gas top-ups | `pnpm plan fund`, low-balance events, the agent watchdog re-arms a stalled chain |
| Render free tier sleeps after 15 min | First request can take ~30–50 s; CCIP-Read can time out on a cold start | The gateway keeps the last good agent health for 10 min |
| CCIP-Read gateway is one signer | Trust in the gateway for `live.*` values | Every value is recomputable from chain data; the profile page shows the recomputation side by side |
| MetaMask blocks HIP-906 `hbarApprove` on your own address | Allowance funding needs HashPack | `/me` defaults to escrow funding |
| Contracts are not verified on HashScan | Events show as raw hex | `pnpm plan:events` decodes them from the mirror node |
| LLM reasoning models can truncate | A truncated proposal is rejected and the deterministic baseline acts | Token floor raised; every outcome (accepted / rejected / why) is on HCS |
| News is sparse | GDELT often has few Hedera headlines | 3-day window; "no news" is a valid, zero-risk answer |
| USDC → HBAR direction | No swap path for buying HBAR back in the treasury flow yet | Selling HBAR (the crisis direction) is fully supported |
| ENSv2 mainnet not live yet | Sepolia only | Config switch `ensv2Live` per network |

## Documentation

| Document | Contents |
|---|---|
| [docs/HowToUse.md](docs/HowToUse.md) | Step by step: protect your wallet, protect your own agent (Runway Protect), discover Runway, sell it data |
| [docs/Drawbacks.md](docs/Drawbacks.md) | What can disrupt Runway: LLM retirement and failures, API rate limits, gas and funding, on-chain conditions, and what protects the treasury anyway |
| [docs/HEDERA.md](docs/HEDERA.md) | Every Hedera feature used, the contracts, scheduling, guards, HCS, x402, identity |
| [docs/ENSv2.md](docs/ENSv2.md) | Name tree, records, roles, ENSIP-28/26/25/31, CCIP-Read, user subnames |
| [docs/LLM_AGENTS.md](docs/LLM_AGENTS.md) | How the agent decides: data, LLM providers, validator, stress test, execution, failure modes |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | Sources for every external fact and on-chain proof links |
| [docs/SPIKE-HIP1215.md](docs/SPIKE-HIP1215.md) | The self-scheduling + swap spike |
| [docs/NOTES.md](docs/NOTES.md) | Engineering decisions|
| [BUILD.md](BUILD.md) | Full deployment from scratch, and how the project was built |
| [AGENTS.md](AGENTS.md) | Rules and commands for anyone (human or AI) working on this repo |

## Security

- Private keys and API keys live only in `.env` (git-ignored) and in Render's environment settings.
- Each service loads only its own keys (`packages/config/src/env.ts`): the agent gets the agent key, the gateway its
  signer key, the seller its seller key. Board keys are used only by local scripts and wallets.
- A pre-commit hook blocks commits that contain keys or `.env` files.

## What was set up before the event

Accounts, wallets, test funds, the Sepolia Safe, the `runwayagent.eth` Sepolia registration and service accounts were
created at the start of the event, before any code. All code in this repository was written during the event.

## License

[MIT](LICENSE.md). The contracts are unaudited and provided as is.
