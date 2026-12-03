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
- Still to confirm on a re-run of `pnpm hedera:spike`: the second tick and the swap inside a scheduled call.
