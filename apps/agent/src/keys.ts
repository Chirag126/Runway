// Deterministic idempotency keys. The same logical action always gets the same key, so a restarted agent
// recognises work a previous instance already did (from the chain or its HCS log) and never repeats it.
// Keys double as HCS envelope ids (8..80 chars).

/** Heartbeat cadence: three chances per heartbeat-timeout, so one missed tick never lets the plan go stale. */
export function heartbeatPeriodSec(heartbeatTimeoutSec: number): number {
  return Math.max(60, Math.floor(heartbeatTimeoutSec / 3));
}

export function bucketOf(nowSec: number, periodSec: number): number {
  return Math.floor(nowSec / periodSec);
}

export function bucketStart(bucket: number, periodSec: number): number {
  return bucket * periodSec;
}

const plan = (planId: string) => planId.replace(/^0\.0\./, "p");

export const heartbeatKey = (planId: string, bucket: number) => `hb-${plan(planId)}-${bucket}`;
export const withheldKey = (planId: string, bucket: number) => `hbw-${plan(planId)}-${bucket}`;
