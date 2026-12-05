// Pure parts of the Runway Protect SDK (no network; unit-tested).
type Address = `0x${string}`;

export interface PlanStatus {
  active: boolean;
  paused: boolean;
  agent: Address;
  lastHeartbeat: number;
  heartbeatTimeoutSec: number;
  heartbeatAgeSec: number;
  /** FALLBACK rules may fire: the agent has been silent past the timeout */
  fallbackArmed: boolean;
  nextCheckAt: number;
  checksFunded: number;
}

/** Pure: status from raw reads at `nowSec`. */
export function planStatus(r: { active: boolean; paused: boolean; agent: Address; lastHeartbeat: bigint; heartbeatTimeoutSec: bigint; nextCheckAt: bigint; checksFunded: bigint }, nowSec: number): PlanStatus {
  const last = Number(r.lastHeartbeat);
  const timeout = Number(r.heartbeatTimeoutSec);
  const age = last > 0 ? Math.max(0, nowSec - last) : Number.POSITIVE_INFINITY;
  return {
    active: r.active,
    paused: r.paused,
    agent: r.agent,
    lastHeartbeat: last,
    heartbeatTimeoutSec: timeout,
    heartbeatAgeSec: Number.isFinite(age) ? age : -1,
    fallbackArmed: r.active && !r.paused && (last === 0 || age > timeout),
    nextCheckAt: Number(r.nextCheckAt),
    checksFunded: Number(r.checksFunded),
  };
}

/** One line for logs and ENS: "protected · heartbeat 12m ago (timeout 60m) · next check in 8m · 41 checks funded". */
export function statusLine(s: PlanStatus, nowSec: number): string {
  if (!s.active) return "plan not active";
  if (s.paused) return "plan paused";
  const mins = (x: number) => (x < 0 ? "never" : `${Math.round(x / 60)}m`);
  const hb = s.heartbeatAgeSec < 0 ? "no heartbeat yet" : `heartbeat ${mins(s.heartbeatAgeSec)} ago`;
  const next = s.nextCheckAt > nowSec ? `next check in ${mins(s.nextCheckAt - nowSec)}` : "check due";
  return `${s.fallbackArmed ? "agent silent: fallback armed" : "protected"} · ${hb} (timeout ${mins(s.heartbeatTimeoutSec)}) · ${next} · ${s.checksFunded} checks funded`;
}

/** Heartbeat schedule: half the timeout, at least 60 s, at most 1 h; after a failure retry sooner (30 s .. half). */
export function nextDelaySec(timeoutSec: number, failures: number): number {
  const half = Math.min(3600, Math.max(60, Math.floor(timeoutSec / 2)));
  if (failures <= 0) return half;
  return Math.max(30, Math.min(half, 30 * 2 ** (failures - 1)));
}

