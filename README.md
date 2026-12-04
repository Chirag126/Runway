# Runway

**Treasury agents fail when the market crashes. Runway plans for the crash before it happens, commits the plan in
ENS, and lets the Hedera network execute it — even if Runway itself goes offline.**

Built for ETHGlobal Agentic Markets (Dec 3–6, 2026), targeting Hedera "Smartest DeFi Agent" and ENS "Best Integration
of AI Agents with ENSv2". This README grows phase by phase. Contracts are unaudited.

## Status

| Phase | What | State |
|---|---|---|
| 1 | Monorepo, config, secret scan, network verification | done |
| 2 | Treasury (2-of-3 threshold key), USDC association, HCS audit topics | done |
| 3 | Core: canonical JSON, the single hash function, policy/plan schemas, runway maths, rule evaluator + vectors | done |
| 4 | HIP-1215 spike: contract self-schedules and swaps on SaucerSwap inside the scheduled call | **PASS on testnet** |
| 5 | SaucerSwap pool seeding and DEX adapter (quotes, impact, splitting, guarded swap) | code done; seeding waits for testnet USDC |
| 6 | OracleGuard (freshness, DEX band, 3-read jump confirmation) and SwapGuard (allowance spend, allowlists, treasury-only output) | done (allowance: direct) |
| 7 | RunwayPlan (self-scheduling crisis plan: ALWAYS/FALLBACK rules, heartbeat, treasury-only activation by hash) and PlanFactory registry | done (v1 deployed, 49 forge tests) |
| 8 | Activate and run a plan: board-signed scheduled allowance + activatePlan, arm, self-fired checks, watchdog re-arm, break test | done (break test passed on testnet) |
| 9 | ENS name tree on Sepolia ENSv2: name owned by the board Safe, PermissionedResolver, subnames, policy records, per-key agent role | done (role test passed on Sepolia) |
| 10 | `packages/ens`: policy verify, ENSIP-24 data, ENSIP-28 board consents (chain 296) + signer match vs the treasury threshold key, ENSIP-26 agent records, ENSIP-31 payment preference | done (passed on Sepolia + Hedera testnet) |
| 11 | Web foundation: Next.js, Tailwind, shadcn-style UI, Reown + HashPack connect, ENS + mirror data layer; runway-web live on Render | done (live: https://runway-web-mdff.onrender.com) |
| 12 | Agent skeleton: stateless rebuild, idempotency keys, HCS logger, ENS report, gated heartbeat; runway-agent live + pinger | in review (live: https://runway-agent-h20s.onrender.com/health) |

## Setup (Windows PowerShell)

Requirements: Node 22 LTS, pnpm via corepack, Git, Foundry.

```powershell
cd C:\dev\Runway
corepack enable
pnpm install            # also installs the secret-scan pre-commit hook
Copy-Item .env.example .env   # then fill in .env (never commit it)
pnpm build
pnpm test
pnpm verify:network     # read-only checks of every external dependency
pnpm hedera:setup --dry-run      # preview treasury + topic creation
pnpm hedera:setup                # create them (idempotent, resumable)
pnpm hedera:hcs-test             # agent writes to HCS, read back from the mirror node
pnpm dex:seed --dry-run          # pool creation fee, amounts, balances
pnpm dex:seed --usdc 20          # seed WHBAR/USDC on SaucerSwap V1 at the oracle price
pnpm dex:quote                   # router quote must equal reserve maths
pnpm dex:swap --hbar 1           # guarded swap, output to the treasury
pnpm contracts:test              # Foundry tests (spike, OracleGuard, SwapGuard)
pnpm guards:deploy               # deploy guards, board allowance, on-chain allowance probe
```

## Repository layout

```
apps/        web, agent, example-seller, example-client   (from later phases)
contracts/   Foundry project for Hedera contracts
packages/    config (constants, env loader, deployments/<network>.json), hedera (mirror, keys, HCS, SDK wrappers),
             core (canonical JSON + hash, policy, plan, runway maths, rule evaluator, test-vectors/)
scripts/     verify-network, secret-scan, setup and deploy scripts
docs/        EVIDENCE.md (sources and proofs), NOTES.md (decisions)
```

## Security

- Secrets live only in `.env` (git-ignored) and in Render's environment settings.
- Each service loads only its own keys (`packages/config/src/env.ts`).
- A pre-commit hook blocks commits that contain keys or `.env` files.

## What was set up before the event

Accounts, wallets, test funds, the Sepolia Safe, the `runwayagent.eth` Sepolia registration and service accounts were
created at the start of the event, before any code. All code in this repository was written during the event.
