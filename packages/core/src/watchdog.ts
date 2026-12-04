// Watchdog for a RunwayPlan's self-scheduling chain. Pure: the caller reads the contract (and optionally
// the mirror) and acts on the decision. Used by `pnpm plan watchdog` now and by the agent (Phase 12).
// check() is public and a no-op when early or double, so a mistaken re-arm costs gas but cannot run a
// check twice; the decision still avoids needless calls.

export interface PlanChainState {
  active: boolean;
  paused: boolean;
  /** RunwayPlan.nextCheckAt (unix seconds): the scheduled second of the pending check. */
  nextCheckAt: number;
  /** RunwayPlan.pendingSchedule as a Hedera schedule, with its mirror status if known. */
  pending: { id: string; executed: boolean | null; deleted: boolean | null } | null;
  gasBalanceTinybar: bigint;
  estCheckCostTinybar: bigint;
}

export type WatchdogAction = "none" | "rearm" | "fund";

export interface WatchdogDecision {
  action: WatchdogAction;
  reason: string;
}

/** Re-arm only once a check is overdue by more than `graceSec` (scheduled calls can land a few seconds late). */
export function watchdogDecision(s: PlanChainState, nowSec: number, graceSec = 60): WatchdogDecision {
  if (!s.active) return { action: "none", reason: "plan is not active (not activated, or retired)" };
  if (s.paused) return { action: "none", reason: "plan is paused by the board" };
  if (s.gasBalanceTinybar < s.estCheckCostTinybar) {
    return { action: "fund", reason: `gas balance ${s.gasBalanceTinybar} tinybar is below one check (${s.estCheckCostTinybar})` };
  }
  const due = nowSec - s.nextCheckAt;
  // A schedule that may still fire (pending, or not yet visible on the mirror) gets the grace period.
  const live = !!s.pending && s.pending.executed !== true && s.pending.deleted !== true;
  if (due <= 0) {
    if (live) return { action: "none", reason: `healthy: schedule ${s.pending!.id} fires in ${-due}s` };
    return { action: "none", reason: `no live schedule, but the next check is not due for ${-due}s (re-arm then)` };
  }
  if (live && due <= graceSec) return { action: "none", reason: `check due ${due}s ago; waiting up to ${graceSec}s for schedule ${s.pending!.id} to fire` };
  const why = !s.pending
    ? "no pending schedule"
    : s.pending.deleted
      ? `schedule ${s.pending.id} was deleted`
      : s.pending.executed
        ? `schedule ${s.pending.id} executed without scheduling a successor`
        : `schedule ${s.pending.id} has not fired`;
  return { action: "rearm", reason: `chain not running: check due ${due}s ago (${why})` };
}

/** Hedera long-zero EVM address (0x000...<num>) -> "0.0.<num>"; null for the zero address or a non-long-zero address. */
export function longZeroToId(addr: string): string | null {
  const h = addr.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(h) || /^0{40}$/.test(h)) return null;
  if (!h.startsWith("000000000000000000000000")) return null; // shard/realm 0 only
  return `0.0.${BigInt(`0x${h}`).toString()}`;
}
