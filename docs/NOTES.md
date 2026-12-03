# Implementation notes

Short, dated notes on decisions made while building. Newest first.

## Phase 1 — monorepo, config, verify (2026-12-03)

- **Monorepo:** pnpm workspaces (`apps/*`, `packages/*`, `scripts`), TypeScript strict on a shared
  `tsconfig.base.json`. Tests use Node's built-in `node:test` runner through `tsx`, so there's no test framework
  dependency.
- **Config:** `@runway/config` holds per-network public constants (`networks.ts`, zod-validated at import) and a
  role-based env loader (`env.ts`). Each service calls `loadConfig(role)` and receives only its own variables. For
  example, the agent role never sees the operator or gateway key. Errors name variables and never print values.
  Mainnet needs `NETWORK=mainnet` plus `RUNWAY_ALLOW_MAINNET=yes`.
- **IDs:** every on-chain ID lives in `networks.ts` or an env override (`HBAR_USD_FEED_ADDRESS`, `USDC_TOKEN_ID`),
  never in application code.
- **Secret scan:** `scripts/secret-scan.mjs` is dependency-free and runs as the git pre-commit hook
  (`core.hooksPath=.githooks`, set by `pnpm install`). It blocks `.env*` (except `.env.example`), key files, DER and
  hex private keys next to key-like names, and API keys. Matched values are never printed.
- **Verify:** `pnpm verify:network` makes read-only checks against Hashio, the mirror node, Chainlink, SaucerSwap,
  USDC, the board accounts (ECDSA type and EVM alias match), Blocky402, ENSv2 on Sepolia, the board Safe and npm.
  Contract calls use hand-encoded, unit-tested selectors. ENS reads use viem.
- **Finding:** ENSv2 is live on Sepolia but **not yet live on mainnet** (ENS deployments page). This affects the
  mainnet bonus. Decide before any mainnet ENS work.
- **Useful for Phase 4:** Hedera's HSS tutorial "part2-rebalancing" (capacity-aware self-scheduling rebalancer)
  is the closest official reference for HIP-1215 recursion.
