// Heartbeat = "Runway is alive AND acting within policy". The agent only sends one when every check passes;
// otherwise it withholds it, and after heartbeat-timeout the plan's FALLBACK rules arm on Hedera by themselves.
import type { Policy } from "@runway/core";
import { bucketOf, bucketStart, heartbeatPeriodSec } from "./keys.js";

export interface Observation {
  nowSec: number;
  /** `policy` (the parsed records) feeds the decision engine. */
  policy: { ok: true; hash: string; heartbeatTimeoutSec: number; policy?: Policy } | { ok: false; reason: string };
  board: { ok: boolean; reason: string } | null;
  plan: {
    id: string;
    active: boolean;
    paused: boolean;
    heartbeatTimeoutSec: number;
    lastHeartbeat: number;
    /** EVM address of the plan contract (for the permissionless check() re-arm) */
    address?: string;
    /** RunwayPlan.nextCheckAt (unix s); undefined when not read */
    nextCheckAt?: number;
    /** RunwayPlan.checksFunded(); undefined when not read */
    checksFunded?: number;
  } | null;
  treasuryReadable: boolean;
  /** Agent's HBAR balance (tinybar) for paying heartbeats; null if unknown. */
  agentTinybar: bigint | null;
  canWrite: boolean;
}

export type HeartbeatDecision =
  | { send: true; bucket: number; periodSec: number }
  | { send: false; reasons: string[]; alreadySent?: boolean; bucket: number | null; periodSec: number | null };

export const MIN_AGENT_TINYBAR = 50_000_000n; // 0.5 HBAR: enough for a handful of heartbeats

export function decideHeartbeat(o: Observation): HeartbeatDecision {
  const reasons: string[] = [];
  if (!o.policy.ok) reasons.push(`policy-unverified: ${o.policy.reason}`);
  if (!o.board) reasons.push("board-unknown: board binding not readable");
  else if (!o.board.ok) reasons.push(`signer-mismatch: ${o.board.reason}`);
  if (!o.plan) reasons.push("no-plan: no RunwayPlan deployed");
  else {
    if (!o.plan.active) reasons.push("plan-inactive");
    if (o.plan.paused) reasons.push("plan-paused");
    if (o.policy.ok && o.plan.heartbeatTimeoutSec !== o.policy.heartbeatTimeoutSec) {
      reasons.push(`plan-policy-mismatch: plan heartbeat-timeout ${o.plan.heartbeatTimeoutSec}s, ENS policy ${o.policy.heartbeatTimeoutSec}s`);
    }
  }
  if (!o.treasuryReadable) reasons.push("treasury-unreadable");
  if (o.agentTinybar !== null && o.agentTinybar < MIN_AGENT_TINYBAR) reasons.push("agent-unfunded: below 0.5 HBAR");
  if (!o.canWrite) reasons.push("read-only: no agent key configured");

  const timeout = o.policy.ok ? o.policy.heartbeatTimeoutSec : null;
  const periodSec = timeout ? heartbeatPeriodSec(timeout) : null;
  const bucket = periodSec ? bucketOf(o.nowSec, periodSec) : null;
  if (reasons.length) return { send: false, reasons, bucket, periodSec };
  // Already sent this bucket (by us or a previous instance): the contract is the source of truth.
  if (o.plan!.lastHeartbeat >= bucketStart(bucket!, periodSec!)) {
    return { send: false, reasons: [], alreadySent: true, bucket, periodSec };
  }
  return { send: true, bucket: bucket!, periodSec: periodSec! };
}

/** Deterministic one-line status for the ENS report (no timestamps, so unchanged state = no ENS write). */
export function statusLine(d: HeartbeatDecision, plan: Observation["plan"]): string {
  const planPart = plan ? `plan ${plan.id} ${plan.paused ? "paused" : plan.active ? "active" : "inactive"}` : "no plan";
  if (d.send || d.alreadySent) return `ok: healthy, heartbeating; ${planPart}`;
  return `withheld: ${d.reasons.map((r) => r.split(":")[0]).join(", ")}; ${planPart}`;
}

/** Seconds past nextCheckAt before the agent re-arms a stalled self-scheduling chain. */
export const REARM_GRACE_SEC = 600;

/**
 * Re-arm decision for a self-scheduling RunwayPlan. check() is permissionless and a no-op when early,
 * so the agent calls it only when the chain is overdue (no schedule fired), the plan is live and funded.
 */
export function rearmDue(plan: { active: boolean; paused: boolean; nextCheckAt?: number; checksFunded?: number } | null, nowSec: number, graceSec = REARM_GRACE_SEC): { due: boolean; reason: string } {
  if (!plan || plan.nextCheckAt === undefined) return { due: false, reason: "no plan state" };
  if (!plan.active || plan.paused) return { due: false, reason: plan.paused ? "paused" : "inactive" };
  const late = nowSec - plan.nextCheckAt;
  if (late <= graceSec) return { due: false, reason: late <= 0 ? `next check in ${-late}s` : `due ${late}s ago, within grace` };
  if (plan.checksFunded !== undefined && plan.checksFunded < 1) return { due: false, reason: "gas balance below one check: fund the plan" };
  return { due: true, reason: `chain stalled: check due ${late}s ago` };
}
