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
- `pnpm plan:deploy`: v1 `0.0.11723569` (`0x66459bd9…01fd70`), v2 `0.0.11723712` (`0x6d3b031c…b51d4`), v3
  `0.0.11729685` (`0x81e37420…00f9f7`); plan files in `packages/config/deployments/plans/`; see section 11.

## 7. Phase 8 proofs

- `pnpm plan go`: board-signed allowance + `activatePlan` schedules executed as the treasury, then the first
  self-fired check. The v3 plan has since booked 26+ checks on its own ([HashScan](https://hashscan.io/testnet/contract/0.0.11729685)).
- `pnpm plan break-test`: passed on testnet (pause, broken chain, unpause, watchdog re-arm, restored self-fired
  check). `pnpm plan status` shows the live chain state at any time.

## 8. Phase 9 proofs (Sepolia)

| Proof | Value |
|---|---|
| `runwayagent.eth` transferred to the board Safe `0x6E915b09aFD407B6670e1eeE626e90e18eB09bc2` | [0xcb8f0a93…ef518d](https://sepolia.etherscan.io/tx/0xcb8f0a9395fc5149a8d0ccca23b1ed18896e4a9ec77b6561f0ddd6d52eef518d) |
| PermissionedResolver `0x4C0fC82ca625FcC79aeE314A26BCD399214aC956` + subregistry `0xF89F0f9dC2252fEF462BfA86f2001F850dB732DC` | deploy [0xd8a5f717…9fc62d](https://sepolia.etherscan.io/tx/0xd8a5f7170357f3b68c6983f3482d4c9bd671b78192ca408dca01a687529fc62d) |
| Safe batch #0 (6 calls: records, roles) | [0x3f4b09d4…cc009d4](https://sepolia.etherscan.io/tx/0x3f4b09d4b8535d886b303619893c1f334a1c3a3775deed2d61680cee82c009d4) |
| Agent role test: wrote `report.status` | [0x01fe31fa…bb56e4e](https://sepolia.etherscan.io/tx/0x01fe31fa05392344c66d1697971e336799821cb712f2c5f7abdbb5ab4bb56e4e) |
| Agent role test: `max-trade` denied | reverts `EACUnauthorizedAccountRoles` (simulated, recorded in deployments) |

## 9. Phase 10 proofs (Sepolia + Hedera testnet)

| Proof | Value |
|---|---|
| ENSIP-28 identity records + 3 consents (Safe batch #1) | [0xed36c3ba…6f342](https://sepolia.etherscan.io/tx/0xed36c3bafa6c994c22fc5e52d85736c6530c27307df52e4afabac86c5f16f342); binding verified 2026-12-04T06:12:19Z; consents expire at unix 1811916723 |
| Signer match vs the 2-of-3 treasury key | OK (dashboard: "3 of 3 consents verified · signers match") |
| Simulated mismatch refused and logged | HCS governance `0.0.11718232`, sequence 1, tx `0.0.11713608@1796364732.456420909` |

## 10. Verify runs

Run `pnpm verify:network` twice and paste `.verify/testnet-latest.md` below each time.

<!-- paste verify run 1 here -->

<!-- paste verify run 2 here -->

## 11. Proofs from Phases 11–22 and the demo

### Hedera testnet deployments

| Item | ID / address | Creation tx |
|---|---|---|
| Treasury 2-of-3 | `0.0.11718021` | `0.0.11044318@1796326938.945508817` |
| HCS topics | decisions `0.0.11718228` · plans `0.0.11718230` · governance `0.0.11718232` | `0.0.11044318@1796327714.114929813` · `…715.145452167` · `…714.723920888` |
| rtUSD (USDC stand-in) | `0.0.11728533` | `0.0.11044318@1796387946.817728065` |
| WHBAR/rtUSD SaucerSwap V1 pool | `0xae2becebd0a6287c03b7ba36694ddecfbc13e6d0` | `0x944b69b5…51e697`, seeded at $0.04881162 |
| OracleGuard / SwapGuard / BoardSwap | `0.0.11728561` / `0.0.11728562` / `0.0.11728563` | `0x00cd6bfd…adfa5c` / `0xbe6568e9…ecf4d4` / `0x2e1addb5…aecd71` |
| Board HBAR allowance probe (HIP-906, direct) | rc 22 / 22 | `0x7ab9063d…cbd0` |
| PlanFactory | `0.0.11723568` | `0xe52c4435…df9509` |
| RunwayPlan v1 / v2 / v3 | `0.0.11723569` / `0.0.11723712` / **`0.0.11729685`** | v3 `0x81e37420…00f9f7`, registered `0x2e193aa4…0245f`, plan hash `0x095020bd…1e707e` |
| DcaVault + its OracleGuard | `0.0.11733638` + `0.0.11733637` | `0x7f92da5b…5db6` / `0x83ad6777…f14c` |

### ENS and identity (Sepolia)

| Item | Value |
|---|---|
| RunwayOffchainResolver for `live.runwayagent.eth` (CCIP-Read) | `0x0f44e9c83277b98cb5cb4c64d7c9b28b540135f5`, [deploy](https://sepolia.etherscan.io/tx/0xfcd25dbb7a24688c63d617621628990f838154a88ce20d0d6e6eb270bc875836), gateway signer `0xf794C51Ad9A51aD999Ef0dB1F3dba1109F32a8fD` |
| `pnpm ens:live --check` | resolves `runway`, `runway.stressed`, `runway.target`, `runway.inputs`, `runway.asof`, `runway.status`, `runway.updated` through the Universal Resolver with the signature verified (shown in the demo video) |
| RunwayUsers + `users.runwayagent.eth` | `0xbae06c7a631857395be34811319fbdc6ec38afa4`, registry `0xd206711B3AD2e9C0a9Da7299D1d9E5ff0667bf70`, [Safe tx](https://sepolia.etherscan.io/tx/0x07f844529b468a7658bd2f8c6d9d65a854a9376d37a5d290ed8f7173fe5b61ca) |
| ERC-8004 agent #11634 | registry `0x8004A818BFB912233c491871b3d84c89A494BD9e`, [tx](https://sepolia.etherscan.io/tx/0x362478e9d9e48e838a61ef75bc9202169012e0a8b6b68316abc23e0a5892e204) |
| ENSIP-25 link on `runwayagent.eth` | `agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][11634]` = 1, [tx](https://sepolia.etherscan.io/tx/0x1a1c63d933e8eeb24098cda0d6aac8feb51cc39fb4a96784c1175d272703c97b) |

### Agent activity (HCS)

| Proof | Where |
|---|---|
| Decisions with stress result and LLM outcome | topic `0.0.11718228`, type `decision` (Log → decisions) |
| x402 purchases (receipts, skips with reasons) | topic `0.0.11718228`, types `purchase-intent`, `purchase-receipt`, `purchase-skipped` |
| Swaps executed and board-scheduled | topic `0.0.11718228`, types `swap-executed`, `swap-scheduled` (with schedule IDs) |
| Heartbeats | topic `0.0.11718230`, type `heartbeat-sent` |
| No duplicate records | `pnpm agent:audit` |

### The outage, on-chain (demo)

The agent (`runway-agent`) was suspended on Render. The staged demo plan `0.0.11744001`
(`0x0d37e2a18a60b85bf40356727545186cbb9d94a0`, FALLBACK trigger set 2% above the reference price, testnet only,
labelled "STAGED OUTAGE DEMO" in its summary) kept running on Hedera's schedule service:

| Check | Result |
|---|---|
| Deployed 10:40:57Z, escrow funded 6 HBAR, `PlanActivated` 10:41:49Z (hash `0x22fe837f…37312c`) | plan live |
| #1–#4, 10:42:01Z → 11:26:57Z, agent heartbeating | `rules: NOT_TRIGGERED, HEARTBEAT_FRESH` (fallback blocked by the contract) |
| Agent suspended on Render | heartbeat goes stale after the 3600 s timeout |
| #5, 11:41:56Z | `rules: NOT_TRIGGERED, EXECUTE` → sold 0.3000 HBAR for 0.0134 rtUSD (tranche 1) |
| #6, 11:56:55Z | `rules: NOT_TRIGGERED, EXECUTE` → **sold 0.3000 HBAR for 0.0134 rtUSD** (tranche 2) |
| #7, 12:11:53Z | `rules: NOT_TRIGGERED, DONE` (both tranches used) |
| #8, 12:26:51Z | `ScheduleFailed: gas balance below one check` (the demo plan was funded for ~8 checks) |
| Tranche 2 transaction | [HashScan 1796471815.064913198](https://hashscan.io/testnet/transaction/1796471815.064913198), EVM hash `0x95edae9dda06e8018ce70e466e937338baf073835fb0fd22daa6110190ddf693` |
| Decoded | `pnpm plan:events --plan 0x0d37e2a18a60b85bf40356727545186cbb9d94a0 --limit 40` |

Meanwhile `/n/runwayagent.eth` and `live.runwayagent.eth` kept answering from chain data ("agent unreachable"), and
the price guard rejected an off-band pool price (`DEX_BAND`) instead of trading on it.

