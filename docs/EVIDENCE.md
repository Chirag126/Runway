# Evidence

Every external fact Runway relies on, where it came from, and its live status. On-chain proof links
(HashScan, HCS, ENS) are added phase by phase.

Status: **PASS** verified · **WARN** works with the listed fallback · **FAIL** blocks · **TODO** proven in a later phase.

## 1. Sources checked on 2026-12-03 (Phase 1)

| Item | Value used | Source | Status |
|---|---|---|---|
| Hedera JSON-RPC (Hashio) | `https://testnet.hashio.io/api` · `https://mainnet.hashio.io/api` | project brief, live check in `pnpm verify:network` | see verify run |
| Mirror node | `https://testnet.mirrornode.hedera.com` · `https://mainnet.mirrornode.hedera.com` | project brief, live check | see verify run |
| Hedera JS SDK | `@hiero-ledger/sdk` (replaces `@hashgraph/sdk`) | docs.hedera.com glossary and quickstart ("publishes as `@hiero-ledger/sdk`, which replaces the earlier `@hashgraph/sdk`") | PASS (docs) |
| HIP-551 atomic batch | live since services v0.66; JS SDK v2.64.0+; inner txs may include at most one contract call, and it must be last | docs.hedera.com release notes (services v0.66) and transaction properties page | PASS (docs); live probe in verify |
| Hedera EVM version | Cancun opcodes and Pectra precompiles supported; EIP-7702 not supported | docs.hedera.com/evm/development/deploying FAQ | PASS (docs) → `evm_version = "cancun"` |
| HIP-1215 self-scheduling + swap | Schedule Service `0x16b`; `scheduleCall` 0x6f5bfde8, `hasScheduleCapacity` 0xdfb4a999, `deleteSchedule(address)` 0x72d42394; live on testnet since services v0.68 | docs.hedera.com schedule-service page and release notes | Phase 4 spike: see docs/SPIKE-HIP1215.md |
| Chainlink HBAR/USD (testnet) | `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a` | Hedera `hedera-example-chainlink-price-feeds` repo (brief) | live check in verify (freshness) |
| Chainlink HBAR/USD (mainnet) | not set: `HBAR_USD_FEED_ADDRESS` | Chainlink feed page (network = Hedera), to be read before mainnet | TODO before mainnet |
| USDC | testnet `0.0.429274` · mainnet `0.0.456858` | brief; live decimals check in verify | see verify run |
| x402 packages | `@x402/core`, `@x402/hedera` (`createClientHederaSigner`, `ExactHederaScheme` at `@x402/hedera/exact/{client,server}`); network id `hedera:testnet` | docs.hedera.com/solutions/ai/x402 (pay-with-x402, merchant-integration) | PASS (docs); npm check in verify |
| x402 facilitator | Blocky402 testnet `https://api.testnet.blocky402.com` · mainnet `https://api.blocky402.com`; x402.org testnet only | brief; docs.hedera.com x402 facilitators page | live `/supported` check in verify |

### SaucerSwap contract IDs

Source: docs.saucerswap.finance/developers/contracts (fetched 2026-12-03). Mainnet IDs match the brief's reference IDs.

| Contract | Testnet | Mainnet |
|---|---|---|
| WHBAR (contract) | 0.0.15057 | 0.0.1456985 |
| WHBAR token | 0.0.15058 | 0.0.1456986 |
| WhbarHelper | 0.0.5286055 | 0.0.5808826 |
| V1 factory | 0.0.9959 | 0.0.1062784 |
| V1 RouterV3 | 0.0.19264 | 0.0.3045981 |
| V2 factory | 0.0.1197038 | 0.0.3946833 |
| V2 SwapRouter | 0.0.1414040 | 0.0.3949434 |
| V2 QuoterV2 | 0.0.1390002 | 0.0.3949424 |
| V2 position manager | 0.0.1308184 | 0.0.4053945 |

SaucerSwap's mainnet REST base URL in config (`https://api.saucerswap.finance`) is unverified and not on any
critical path: on-chain quotes are the source of truth.

### ENSv2 contracts

Source: docs.ens.domains/learn/deployments (fetched 2026-12-03).

| Contract | Sepolia | Mainnet |
|---|---|---|
| UniversalResolver proxy (upgradable) | 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe | 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe |
| UniversalResolverV2 | 0x24e1d8e068620b647ca097f961a61055f4f42d72 | 0x06fdd07f007adac667177b46ab2eb9a75132cfd5 |
| RootRegistry | 0xb458d6a3a77919449d03e7a6903c26827c1ec43f | 0x2553c09be6447beffdb86fa622ad41fb8f77a91e |
| ETHRegistry | 0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4 | 0xf60aba43e1f7f3dab1186ff03b561401c9df85e2 |
| ETHRegistrar | 0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3 | 0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81 |
| PermissionedResolverImpl | 0x115eb53f0c60696633855f90b138178fb40b2b2c | 0x565b0f456a04ac9b48758190e90030623cff57c5 |
| VerifiableFactory | 0xda70306c98e97ece36f997a21368e53298572991 | 0x77510ba162dfea3d8989e3f0928a691b345730d2 |

**Important:** the same page states that the **mainnet ENSv2 contracts are deployed but not yet live**; mainnet
resolution and registration still go through ENSv1. Sepolia ENSv2 is live. Config: `ensv2Live` is `true` on Sepolia,
`false` on mainnet. The ENSv2 role functions (per-key `ROLE_SET_TEXT`) are taken from the deployed resolver's ABI in
Phase 9, not assumed.

## 2. Fallbacks if a check is not green

| Check | Fallback |
|---|---|
| Chainlink feed stale on testnet | looser `maxAgeSec` on testnet via config (disclosed); oracle guard returns no-action |
| No WHBAR/USDC pool on SaucerSwap testnet | seed our own pool at the oracle price (Phase 5, disclosed) |
| HIP-551 not usable for allowance + swap | agent pulls within its cap, then swaps (disclosed) |
| HIP-1215 swap inside scheduled call fails | V1 router; then check/execute split into two scheduled calls |
| Blocky402 missing `hedera:testnet` | x402.org facilitator (testnet only) |
| ENSv2 not live on mainnet | mainnet name uses ENSv1 resolution until ENSv2 launches |

## 3. Phase 2 proofs (testnet)

Filled from `packages/config/deployments/testnet.json` and the script output.

| Item | ID | HashScan |
|---|---|---|
| Treasury (2-of-3 threshold key) | | |
| USDC association tx | | |
| Topic runway.decisions | | |
| Topic runway.plans | | |
| Topic runway.governance | | |
| HCS round-trip message | | |

## 4. Phase 5 proofs (testnet)

| Item | Value | Link |
|---|---|---|
| Seeded WHBAR/USDC V1 pair | | |
| Seed tx / price vs oracle | | |
| Live quote test (router == reserve maths) | | |
| Manual swap HBAR -> USDC paid to the treasury | | |

## 5. Phase 6 proofs (testnet)

| Item | Value | Link |
|---|---|---|
| OracleGuard | | |
| SwapGuard | | |
| Board HBAR allowance treasury -> SwapGuard | | |
| Allowance probe (outcome: direct / agent-pull-fallback, response codes) | | |

## 6. Phase 7 proofs

- `forge test` — `PlanEvaluatorVectorsTest` (all shared vectors), `RunwayPlanTest` (activation rights, early/double
  no-op, crash execution to the treasury, FALLBACK after heartbeat timeout, failed-swap rollback, stale oracle,
  pause, adaptive interval, low gas, escrow, retire, registry).
- `pnpm plan:deploy` output: plan hash, contract IDs, on-chain field diff = empty, non-treasury activation reverts
  (fill in after the run).

## 7. Phase 8 proofs

- `pnpm plan go`: allowance schedule, activatePlan schedule (executed as the treasury: SUCCESS), arm tx, the
  first self-fired check (schedule id + executed timestamp). Fill in after the run.
- `pnpm plan break-test`: pause schedule, broken-chain evidence, unpause schedule, watchdog re-arm tx, restored
  self-fired check. Fill in after the run.

## 8. Phase 9 proofs (Sepolia)

- `pnpm ens:setup`: transfer tx (if any), resolver + UserRegistry proxy deploy txs, ONE Safe batch tx, agent
  `report.status` write tx, the denied calls' error names, and Universal Resolver read-back with `policy-hash`
  verified. Fill in after the run (Etherscan links are printed).

## 9. Phase 10 proofs (Sepolia + Hedera testnet)

- `pnpm ens:identity`: the Safe tx writing the identity records, the 3 consents VERIFIED (ecrecover against the
  Hedera board accounts), signer match OK vs the 2-of-3 treasury key, the simulated mismatch REFUSED and logged
  to HCS governance (sequence + HashScan link), and the identity records resolving. Fill in after the run.

## 10. Verify runs

Run `pnpm verify:network` twice and paste `.verify/testnet-latest.md` below each time.

<!-- paste verify run 1 here -->

<!-- paste verify run 2 here -->
