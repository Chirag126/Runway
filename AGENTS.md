# AGENTS.md

Instructions for anyone working on this repository: people and AI coding agents alike. For how Runway's own
agents make decisions, see [docs/LLM_AGENTS.md](docs/LLM_AGENTS.md).

## Hard rules

1. **Secrets.** Private keys and API keys live only in `.env` (git-ignored) and in Render's environment settings.
   Never print, log, commit or paste them. The pre-commit hook (`scripts/secret-scan.mjs`) blocks keys and `.env`
   files; do not bypass it.
2. **One key per service.** `runway-agent` gets only the agent key, `runway-web` only the gateway signer key,
   `runway-seller` only receiver IDs. Board keys are used only by local scripts and wallets, never on Render.
   Enforced in `packages/config/src/env.ts`.
3. **No invented APIs or IDs.** Check a library, contract or endpoint in its documentation (or the deployed ABI)
   before using it. Record every external fact with its source in [docs/EVIDENCE.md](docs/EVIDENCE.md).
4. **Testnet by default.** Mainnet requires `RUNWAY_ALLOW_MAINNET=yes`. Contracts are unaudited.
5. **Dry run first.** Every script that sends a transaction supports `--dry-run`. Scripts must stay idempotent and
   save what they create to `packages/config/deployments/<network>.json`.
6. **The LLM never gets authority.** LLM output is parsed strictly and re-validated against the ENS policy. Never
   let it set limits, addresses or keys, and never pass seller text to it (numbers only).
7. **Contract and evaluator stay identical.** `packages/core/src/evaluator.ts` and `contracts/src/plan/PlanEvaluator.sol`
   must pass the same vectors (`packages/core/test-vectors/evaluator.json`). Change both or neither.

## Layout

```
apps/web        Next.js app, CCIP-Read gateway, API routes
apps/agent      treasury agent: tick loop, engine, planner, wallet services
apps/seller     example x402 data seller
packages/core   hashing, schemas, runway maths, evaluator, price guard (shared by agent, gateway, web)
packages/hedera mirror, HCS, SDK helpers
packages/ens    ENSv2, CCIP-Read, ENSIP helpers
packages/dex    SaucerSwap adapter
packages/config constants, env loading, deployments/<network>.json
packages/protect heartbeat SDK for client agents
contracts       Foundry (Hedera EVM: cancun)
scripts         setup, deploy, lifecycle, verification
docs            HEDERA, ENSv2, LLM_AGENTS, EVIDENCE, NOTES, SPIKE-HIP1215
```

## Commands

| Task | Command |
|---|---|
| Install | `corepack enable; pnpm install` |
| Build all | `pnpm build` |
| Type check | `pnpm typecheck` |
| Tests (TypeScript) | `pnpm test` |
| Tests (one package) | `pnpm --filter @runway/agent test` |
| Tests (contracts) | `pnpm contracts:test` |
| Web dev server | `pnpm --filter @runway/web dev` |
| Agent locally | `pnpm --filter @runway/agent start` |
| Seller locally | `pnpm seller` |
| External checks | `pnpm verify:network` |

## Conventions

- TypeScript, ESM, strict. Money is integers only: tinybar for HBAR, `usd6` for USD, `e8` for prices. No floats in
  anything that moves funds.
- Hashes come from the single hash function over canonical JSON (`packages/core/src/hash.ts`).
- HCS records use the `runway.hcs/1` envelope with an idempotency key; write the intent before the action.
- Every new HCS record type is added to `packages/hedera` and to the web log filters (`apps/web/lib/log.ts`).
- Gas on Hedera: estimate and pad (Hedera bills at least 80% of the gas limit); use fixed limits only for precompile
  calls the relay under-estimates.
- User-facing text: plain, short, specific. Disclose testnet stand-ins (rtUSD, the seeded pool).

## Workflow

- One branch and pull request per change, small and reviewable; `main` deploys to Render automatically.
- Before opening a PR: `pnpm build`, `pnpm test`, and `pnpm contracts:test` if contracts changed.
- After a deploy, check `https://runway-agent-h20s.onrender.com/health` and the web app; `pnpm plan status` for the
  plan chain.
- When a decision is non-obvious, add a short entry to [docs/NOTES.md](docs/NOTES.md).
