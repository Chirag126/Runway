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
