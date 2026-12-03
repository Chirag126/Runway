# Implementation notes

Short, dated notes on decisions made while building. Newest first.

## Phase 2 — treasury and HCS (2026-12-04)

- **`@runway/hedera`:** the root export is SDK-free (mirror client, protobuf `Key` decoder, HCS envelope, treasury
  checks), so the web app can import it later without bundling the SDK. SDK wrappers live at `@runway/hedera/sdk`
  (`@hiero-ledger/sdk`).
- **Treasury key from the mirror node:** the setup script reads each board account's ECDSA public key from the mirror
  node and builds a 2-of-3 `KeyList`. No board key is needed to create the account. It refuses to run if a board
  account's EVM alias doesn't match `BOARDn_EVM`.
- **Two board signatures** are needed for the USDC association and for the topics' admin key. The script uses any two
  of `BOARD1..3_PRIVATE_KEY` from the local `.env` (scripts role only, never on Render) and checks each against the
  mirror key before signing.
- **Topics:** submit key = agent (only Runway can write the audit trail); admin key = board 2-of-3 (only the board can
  rotate the agent's key or delete a topic). Memos `runway.<name> (<network>)`.
- **HCS format:** `runway.hcs/1` envelope (network, topic, type, idempotency id, UTC ts, agent, policyHash, planHash,
  payload). Each type is only allowed on its topic. Messages are capped at 1024 bytes (one chunk), so readers never
  reassemble. Large content goes to ENS and HCS carries its hash. `selftest` is a labelled connectivity type.
- **Deployments file:** public IDs go to `packages/config/deployments/<network>.json` after every step. Re-runs skip
  existing items after checking them on the mirror node, and never create a second treasury silently.
- **Key comparison without the SDK:** the mirror returns complex keys as protobuf hex. `keys.ts` decodes them
  (tested byte for byte), and `checkTreasury` compares threshold and members order-insensitively.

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
