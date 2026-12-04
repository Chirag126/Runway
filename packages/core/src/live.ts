// Live runway: one pure function from public chain reads to the treasury's runway. The agent's decision engine,
// the CCIP-Read gateway (live.<name>) and the public profile page all call liveRunway(), so a runway shown
// anywhere can be recomputed from Hedera + ENS by anyone, with or without the agent running.
//   guarded price (Chainlink feed, pool band, max-move vs. history) -> observed burn (mirror outflows, 30 days)
//   -> runway view (ENS burn vs observed, payroll reserve, shock scenarios)
// The agent passes its HCS price history; stateless readers (gateway, profile) pass none, so a large move that
// the agent has not yet confirmed is still accepted there. Both are labelled with the inputs they used.
import { observedBurn, type MirrorTx, type ObservedBurn } from "./burn.js";
import type { Policy } from "./policy.js";
import { guardPrice, type FeedReading, type GuardConfig, type PastReading, type Pool, type PriceSnapshot } from "./price.js";
import {
  effectiveBurnUsd6,
  hbarValueUsd6,
  protectedUsd6,
  runwayMilliMonths,
  scenarios,
  stableShortfallUsd6,
  treasuryValueUsd6,
  type Holdings,
  type Scenario,
} from "./runway.js";

/** Default stress: HBAR -30%. A fresh purchased volatility signal can make it harsher, never milder. */
export const STRESS_DROP_BPS = 3000;

export interface RunwayView {
  priceE8: bigint | null;
  valueUsd6: bigint | null;
  hbarValueUsd6: bigint | null;
  policyBurnUsd6: bigint;
  observedBurnUsd6: bigint | null;
  burnUsd6: bigint;
  burnSource: "policy" | "observed";
  protectedUsd6: bigint;
  shortfallUsd6: bigint;
  runwayMilliMonths: bigint | null;
  stressedRunwayMilliMonths: bigint | null;
  targetMilliMonths: bigint;
  /** the HBAR drop (bps) that drives de-risking: 3000, or more when a purchased signal says so */
  stressBps: number;
  scenarios: Scenario[];
}

export function runwayView(policy: Policy, h: Holdings, price: PriceSnapshot, burn: ObservedBurn | null, nowSec: number, stressBps: number = STRESS_DROP_BPS): RunwayView {
  const stress = Math.min(9000, Math.max(STRESS_DROP_BPS, Math.round(stressBps)));
  const observed = burn?.monthlyUsd6 ?? null;
  const burnUsd6 = effectiveBurnUsd6(policy.monthlyBurnUsd6, observed ?? 0n);
  const prot = protectedUsd6(policy, nowSec);
  const base = {
    policyBurnUsd6: policy.monthlyBurnUsd6,
    observedBurnUsd6: observed,
    burnUsd6,
    burnSource: observed !== null && observed > policy.monthlyBurnUsd6 ? ("observed" as const) : ("policy" as const),
    protectedUsd6: prot,
    shortfallUsd6: stableShortfallUsd6(h, prot),
    targetMilliMonths: policy.runwayTargetMilliMonths,
    stressBps: stress,
  };
  if (!price.ok) {
    // Without a usable price only the stable side is known: runway counts USDC alone (conservative).
    return { ...base, priceE8: null, valueUsd6: null, hbarValueUsd6: null, runwayMilliMonths: runwayMilliMonths(h.usd6, burnUsd6), stressedRunwayMilliMonths: null, scenarios: [] };
  }
  const sc = scenarios(h, price.priceE8, burnUsd6, [...new Set([0, 1000, STRESS_DROP_BPS, 5000, stress])].sort((a, b) => a - b));
  return {
    ...base,
    priceE8: price.priceE8,
    valueUsd6: treasuryValueUsd6(h, price.priceE8),
    hbarValueUsd6: hbarValueUsd6(h.tinybar, price.priceE8),
    runwayMilliMonths: sc[0]!.runwayMilliMonths,
    stressedRunwayMilliMonths: sc.find((s) => s.dropBps === stress)!.runwayMilliMonths,
    scenarios: sc,
  };
}

/** Everything liveRunway reads from the chains (mirror REST + Hedera JSON-RPC). */
export interface TreasuryObservation {
  treasuryId: string;
  usdcTokenId: string;
  holdings: Holdings;
  feed: FeedReading | null;
  pool: Pool | null;
  /** treasury transactions from the mirror (trailing 30 days) */
  txs: MirrorTx[];
  txsComplete: boolean;
  guard: GuardConfig;
}

export interface LiveRunway {
  nowSec: number;
  price: PriceSnapshot;
  burn: ObservedBurn | null;
  view: RunwayView;
}

export function liveRunway(policy: Policy, t: TreasuryObservation, nowSec: number, history: readonly PastReading[] = [], stressBps?: number): LiveRunway {
  const price = guardPrice(t.feed, t.pool, history, t.guard, nowSec);
  const burn = price.ok ? observedBurn(t.txs, t.treasuryId, t.usdcTokenId, price.priceE8, nowSec, t.txsComplete) : null;
  return { nowSec, price, burn, view: runwayView(policy, t.holdings, price, burn, nowSec, stressBps) };
}

/** "12.345 months" (milli-months, 3 decimals; integer maths) or "unknown". */
export function formatMonths(mm: bigint | null | undefined): string {
  if (mm === null || mm === undefined) return "unknown";
  const neg = mm < 0n;
  const a = neg ? -mm : mm;
  return `${neg ? "-" : ""}${a / 1000n}.${(a % 1000n).toString().padStart(3, "0")} months`;
}

/**
 * The inputs behind a live runway, compact and canonical (served as text "runway.inputs" next to the figure, so a
 * reader can recompute it). Order and spelling are fixed: two snapshots with equal inputs print equal strings.
 */
export function runwayInputs(t: TreasuryObservation, l: LiveRunway): string {
  return [
    `hbar=${t.holdings.tinybar}`,
    `usd6=${t.holdings.usd6}`,
    `price=${l.price.ok ? l.price.priceE8 : `none(${l.price.code})`}`,
    `round=${t.feed?.roundId ?? "none"}`,
    `burn=${l.view.burnUsd6}(${l.view.burnSource})`,
    `protected=${l.view.protectedUsd6}`,
  ].join(";");
}
