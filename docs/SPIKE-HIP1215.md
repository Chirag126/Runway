# Phase 4 spike: HIP-1215 self-scheduling with a SaucerSwap swap

**Question:** can a contract on Hedera re-schedule itself through the Schedule Service system contract (`0x16b`,
HIP-1215) and perform a SaucerSwap swap inside the scheduled call, with no off-chain keeper? `RunwayPlan` (Phase 7)
depends on it: it is what lets the crisis plan run while the agent is offline.

## What the network says (sources)
- HIP-1215 entry points (`scheduleCall` 0x6f5bfde8, `scheduleCallWithPayer`, `executeCallOnPayerSignature`,
  `deleteSchedule`, `hasScheduleCapacity` 0xdfb4a999) shipped in services v0.68; docs.hedera.com,
  schedule-service page and release notes.
- Recurring self-scheduling must use `scheduleCall` / `scheduleCallWithPayer`. `executeCallOnPayerSignature` is
  rejected after a scheduled recursion (`NO_SCHEDULING_ALLOWED_AFTER_SCHEDULED_RECURSION`); Hedera tutorial
  "HSS + EVM part 2".
- `SUCCESS` response code = 22.
- SaucerSwap V1: `swapExactETHForTokens(amountOutMin, path, to, deadline)` payable, HBAR in tinybar, WHBAR token in
  the path; docs.saucerswap.finance.

## What the spike does (`contracts/src/spike/HssSwapSpike.sol`)
Same order `RunwayPlan.check()` will use:
1. `tick()` is public but reverts before `nextTickAt` (1 s tolerance): it can't run early or twice.
2. It schedules the next tick **first**. It probes capacity at the desired second, then +1, +2, +4 … +64 s, checks
   the response code is 22 and the schedule address is non-zero, and emits `ScheduleFailed` instead of reverting.
3. Then it swaps (V1 router, WHBAR → token, `minOut` = router quote − slippage) inside **try/catch**, so a failed swap
   never breaks the chain.
4. It records `msg.sender` and the actual vs expected execution second of each scheduled call (input for Phase 7).

`pnpm hedera:spike` finds a SaucerSwap V1 pool with WHBAR liquidity (or uses `--token`), quotes it, deploys the
spike funded with 25 HBAR, starts 2 ticks 20 s apart with a 1 HBAR swap on tick 2, and watches the mirror node. It
writes `.verify/hip1215-spike.md` with schedule IDs, execution times, gas used and HashScan links.

## Decision tree
| Result | Phase 7 design |
|---|---|
| Two ticks executed and swap OK | **RunwayPlan = single self-scheduling `check()`** that swaps in the same call (V1 router). |
| Ticks OK, swap fails inside the scheduled call | Retry with V2 SwapRouter. If it still fails, **check/execute split**: `check()` decides and schedules a separate `execute()` call. |
| Scheduling fails (rc != 22) | Read the response code. Try `scheduleCallWithPayer` (contract as payer). If that fails, the outage-proof path is not available; escalate before Phase 7. |

## Result (testnet, 2026-12-04)

| Step | Result |
|---|---|
| `start()` → `hasScheduleCapacity` | `true`, 1,200 gas |
| `start()` → `scheduleCall` with 1M tx gas | `INSUFFICIENT_GAS` (consumed 846,305): creating a schedule is paid in gas |
| `start()` → `scheduleCall` with 6M tx gas | SUCCESS, **1,410,518 gas**, schedule 0.0.11718885 |
| Network executes the schedule at its second | **Yes**: scheduled tx `0.0.7314364@1796331287.896266698` (scheduled: true) called `tick()` on 0.0.11718884 |
| `tick()` result | `CONTRACT_REVERT_EXECUTED`, 25,735 gas, error `TooEarly(1796331310, 1796331312)` |

**Root cause:** inside the scheduled execution, `block.timestamp` was **2 s before** the scheduled second. On Hedera,
`block.timestamp` is the ~2 s block's timestamp, not the exact consensus time. A 1 s tolerance was too tight.

**Decision:**
- HIP-1215 self-scheduling works from a contract; the network executes the call at the chosen second and the contract
  pays.
- RunwayPlan uses a single self-scheduling `check()` with a **5 s timing tolerance** (fixed in the spike, Phase 6
  PR) and a tx/scheduled gas budget sized above the measured **1.41M gas per `scheduleCall`** (unused gas is
  refunded).

## Final result: PASS (testnet, 2026-12-04, contract 0.0.11719390)

| Item | Value | Link |
|---|---|---|
| Schedule for tick 1 | 0.0.11719392: created by the contract, executed at its second | https://hashscan.io/testnet/schedule/0.0.11719392 |
| Tick 1 executed | block ts 1796333879 vs scheduled 1796333881 (2 s early, within tolerance); gas 1,483,080 (includes scheduling tick 2) | https://hashscan.io/testnet/transaction/0x30a10ab41521dff7e080448afac44bc23e8147594f92207bee4debe647bd77ca |
| Schedule for tick 2 | 0.0.11719397: created **inside a scheduled execution** (recursion works) | https://hashscan.io/testnet/schedule/0.0.11719397 |
| Tick 2 executed + **SaucerSwap swap inside the scheduled call** | 1 HBAR → 910,388,605,351 units of 0.0.10890595, minOut 864,869,175,083; gas 881,486 | https://hashscan.io/testnet/transaction/0xae5d495e1cf5b847c76e0e0e7794de1e9aec5bdef66e30729298c0838615b3d0 |
| Contract balance | 25 → 19.93294648 HBAR (1 HBAR swapped, ~4.07 HBAR gas for two scheduled executions) | https://hashscan.io/testnet/contract/0.0.11719390 |

**Facts for RunwayPlan (Phase 7):**
1. **Single self-scheduling `check()` that swaps in the same call works** (V1 router). No check/execute split needed.
2. **`msg.sender` of a scheduled execution is the contract itself**: both ticks show sender = 0x0D4F…ed84 (the spike).
   `check()` can stay public (anyone may restart a broken chain), with the `nextCheckAt` guard.
3. **Timing:** `block.timestamp` was 1–2 s before the scheduled second; a 5 s tolerance works.
4. **Cost model:** gas price ≈ 0.00000169 HBAR/gas (HashScan). One `scheduleCall` ≈ 1.41M gas ≈ 2.4 HBAR; a check
   that schedules the next one ≈ 1.48M gas ≈ 2.5 HBAR (~$0.12 at $0.05/HBAR); a check with a swap and no further
   scheduling ≈ 0.88M gas. "Days of checks left" = contract HBAR / (≈2.5 HBAR × checks per day). Hours-long
   production intervals keep this small; the demo uses short intervals briefly.
5. Scheduled gas limit 5M is ample (max used 1.48M; unused gas is refunded).
