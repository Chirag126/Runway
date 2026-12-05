# Building and deploying Runway

Part 1 deploys the whole system from scratch on Hedera testnet + Sepolia. Part 2 describes how the project was built.

Every script is **idempotent**: IDs are saved to `packages/config/deployments/<network>.json` after each step, and a
re-run checks the chain and skips what already exists. Every script that sends transactions has `--dry-run`.

## Part 1. Deploy from scratch

### 0. Prerequisites

| Need | Notes |
|---|---|
| Node 22 LTS, pnpm (corepack), Git, Foundry | `forge` on PATH |
| Hedera testnet accounts (ECDSA) | operator/deployer, 3 board members, agent, gateway signer, 2 seller receivers |
| Sepolia | a Safe owned by the board, `runwayagent.eth` (or your name) registered on ENSv2, Sepolia ETH for 2 board EOAs and the agent |
| LLM key (optional) | NVIDIA (`nvapi-…`), Gemini or Anthropic. Without one the agent runs its deterministic baseline |

```powershell
corepack enable
pnpm install
Copy-Item .env.example .env     # fill it in; never commit it
pnpm build
pnpm test; pnpm contracts:test
pnpm verify:network             # every external dependency, read-only
```

### 1. Hedera foundation

```powershell
pnpm hedera:setup --dry-run; pnpm hedera:setup    # 2-of-3 treasury, token association, 3 HCS topics
pnpm hedera:hcs-test                               # agent writes to HCS, read back from the mirror node
pnpm hedera:spike                                  # optional: HIP-1215 self-scheduling + swap spike
```

### 2. Market and guards

```powershell
pnpm dex:seed --dry-run; pnpm dex:seed --usdc 20   # WHBAR/stable pool at the oracle price (rtUSD if no testnet USDC)
pnpm dex:quote                                     # router quote == reserve maths
pnpm dex:align                                     # any time the pool drifts from the oracle (testnet has no arbitrage)
pnpm guards:deploy                                 # OracleGuard, SwapGuard, BoardSwap, board allowance + probe
```

### 3. ENS (Sepolia ENSv2)

```powershell
pnpm ens:setup --dry-run; pnpm ens:setup     # resolver, subregistry, policy records, agent per-key roles (one Safe batch)
pnpm ens:identity                            # ENSIP-28 consents, signer match, simulated mismatch -> HCS
pnpm ens:check                               # verify
```

### 4. Crisis plan

```powershell
pnpm plan:draft            # agent drafts candidates, stress-tests, publishes plan.draft* to ENS
pnpm plan:approve          # board Safe writes plan.approved-hash after re-checking the draft and stress report
cd contracts; forge build; cd ..
pnpm plan:deploy           # deploys RunwayPlan, registers it, funds gas; refuses a hash the board did not approve
pnpm plan go               # board-signed schedules: allowance + activatePlan; arms the first check
pnpm plan status           # chain state, gas, heartbeat, watchdog verdict
```

### 5. Live ENS, identity and wallets

```powershell
pnpm ens:live --web-url https://<your-web>.onrender.com --check   # RunwayOffchainResolver + live.<name>
pnpm agent:id --web-url https://<your-web>.onrender.com           # HCS-14 UAID, ERC-8004 register, ENSIP-25 link
cd contracts; forge build; cd ..
pnpm wallet:setup                                                 # DcaVault, RunwayUsers, users.<name>; exports ABIs
```

### 6. Services on Render (free tier)

`render.yaml` defines three web services: `runway-web`, `runway-agent`, `runway-seller`. Create them from the
blueprint, then set each service's secrets in the Render dashboard. **Each service gets only its own key:**

| Service | Secrets |
|---|---|
| `runway-web` | `GATEWAY_SIGNER_PRIVATE_KEY`, public config, `AGENT_HEALTH_URL` |
| `runway-agent` | `AGENT_ID`, `AGENT_PRIVATE_KEY`, `LLM_PROVIDER`, `LLM_API_KEY`, `DATA_SELLER_URL`, `DATA_SELLER_B_URL`, `DATA_NEWS_URL` |
| `runway-seller` | `SELLER_ID`, `SELLER_B_ID` (receivers only; no keys needed to receive) |

Board keys are **never** put on Render. Pushing to `main` redeploys all three.

### 7. Mainnet (not done)

Mainnet requires `RUNWAY_ALLOW_MAINNET=yes`, a mainnet Chainlink feed address (`HBAR_USD_FEED_ADDRESS`), real USDC,
tiny caps, the pause switch armed, and ENSv2 to be live on mainnet. The UI shows an UNAUDITED banner.

## Part 2. How it was built

The project was built in phases, each a pull request, each with a "done when" check proven on testnet before the
next started. Decisions and their reasons are in [docs/NOTES.md](docs/NOTES.md); proofs in
[docs/EVIDENCE.md](docs/EVIDENCE.md).

| Phase | What | Proof |
|---|---|---|
| 1 | Monorepo, per-role config, secret-scan hook, network verification | `pnpm verify:network` |
| 2 | 2-of-3 treasury, token association, HCS topics | HashScan |
| 3 | Core: canonical JSON, single hash function, policy/plan schemas, runway maths, rule evaluator + shared test vectors | TS + Solidity run the same vectors |
| 4 | **Spike**: can a contract re-schedule itself and swap inside the scheduled call? | PASS on testnet ([SPIKE-HIP1215](docs/SPIKE-HIP1215.md)) |
| 5 | SaucerSwap adapter: quotes, impact, splitting, guarded swap, pool seeding | router quote == reserve maths |
| 6 | OracleGuard, SwapGuard, BoardSwap | allowance probe rc 22 |
| 7 | RunwayPlan + PlanFactory | Foundry tests (70 across all contracts today) |
| 8 | Plan activation by hash, arming, watchdog, break test | break test passed |
| 9 | ENSv2 name tree, Safe ownership, per-key agent roles | denied write reverts |
| 10 | ENSIP-24/25/26/28/31 helpers, board consents, signer match | mismatch logged to HCS |
| 11 | Web app on Render | live |
| 12 | Agent skeleton: stateless rebuild from HCS, idempotency keys, gated heartbeat | `pnpm agent:audit` |
| 13 | Decision engine: LLM structured output + baseline + validator + downgrade ladder | engine tests |
| 14 | Execution: allowance path, board-scheduled path | swaps on HCS |
| 15 | x402 data purchases with budget and value-of-information gate | purchase receipts |
| 16–17 | Planner + stress simulator, board approval via ENS, deploy gate | `plan:approve` / `plan:deploy` |
| 18 | CCIP-Read `live.<name>` | `pnpm ens:live --check` |
| 19 | Treasury profile `/n/[ensName]` (runway recomputed from the chains) | matches CCIP value; correct with the agent down |
| 20 | Competing sellers, news, HCS-14 + ERC-8004 + ENSIP-25; Runway for your wallet (`/me`, DCA, subnames) | on-chain |
| 21 | Decision log `/log` and data market view | live |
| 22 | Runway Protect SDK for third-party agents | example client |
| — | Demo fixes: watchdog re-arm, NVIDIA model fallback, gas estimation, staged outage demo, news seller fix | outage sale on HashScan |

Engineering rules we kept throughout: verify an API in its docs before using it; never invent IDs; secrets only in
`.env` and Render; every transaction-sending script has a dry run; every external fact is written down in
EVIDENCE.md with its source.
