// Pure display helpers (unit-tested).
export function fmtHbar(tinybar: bigint, digits = 2): string {
  const whole = Number(tinybar) / 1e8;
  return `${whole.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} HBAR`;
}

export function fmtUsd6(usd6: bigint, digits = 2): string {
  return `$${(Number(usd6) / 1e6).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function fmtMonths(milli: bigint): string {
  return `${(Number(milli) / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })} months`;
}

export function short(hexOrId: string, head = 6, tail = 4): string {
  return hexOrId.length <= head + tail + 2 ? hexOrId : `${hexOrId.slice(0, head)}…${hexOrId.slice(-tail)}`;
}

/** "3m ago", "2h ago", "in 4m" relative to `now` (seconds). */
export function ago(sec: number, now: number): string {
  const d = now - sec;
  const a = Math.abs(d);
  const unit = a < 60 ? `${a}s` : a < 3600 ? `${Math.floor(a / 60)}m` : a < 86400 ? `${Math.floor(a / 3600)}h` : `${Math.floor(a / 86400)}d`;
  return d >= 0 ? `${unit} ago` : `in ${unit}`;
}

export type Freshness = "fresh" | "stale" | "never";
/** The agent is "fresh" while its last signal is within the policy's heartbeat-timeout. */
export function freshness(lastSec: number | null, timeoutSec: number, now: number): Freshness {
  if (!lastSec) return "never";
  return now - lastSec <= timeoutSec ? "fresh" : "stale";
}
