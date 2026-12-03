// Runway maths: integer-only. Months are expressed in milli-months (1 month = 1000).
import type { Policy } from "./policy.js";
import { BPS, maxBig } from "./units.js";

const HBAR_TO_USD6_DIVISOR = 10_000_000_000n; // tinybar * e8 price / 10^10 = usd6

export interface Holdings {
  /** USDC held, 6-dec units */
  usd6: bigint;
  /** HBAR held, tinybar */
  tinybar: bigint;
}

/** USD value (6-dec) of an HBAR amount at an e8 price, floored. */
export function hbarValueUsd6(tinybar: bigint, priceE8: bigint): bigint {
  if (tinybar < 0n || priceE8 < 0n) throw new Error("negative amount or price");
  return (tinybar * priceE8) / HBAR_TO_USD6_DIVISOR;
}

export function treasuryValueUsd6(h: Holdings, priceE8: bigint): bigint {
  return h.usd6 + hbarValueUsd6(h.tinybar, priceE8);
}

/** Burn used for runway: the higher of the board's stated burn and the observed trailing burn. */
export function effectiveBurnUsd6(policyBurnUsd6: bigint, observedBurnUsd6: bigint): bigint {
  return maxBig(policyBurnUsd6, observedBurnUsd6);
}

/** Runway in milli-months, floored. Burn must be positive. */
export function runwayMilliMonths(valueUsd6: bigint, burnUsd6: bigint): bigint {
  if (burnUsd6 <= 0n) throw new Error("burn must be positive");
  return (valueUsd6 * 1000n) / burnUsd6;
}

/** Price after a drop of `dropBps` (e.g. 3000 = -30%), floored. */
export function shockPrice(priceE8: bigint, dropBps: number): bigint {
  if (dropBps < 0 || dropBps > 10_000) throw new Error("dropBps must be 0..10000");
  return (priceE8 * (BPS - BigInt(dropBps))) / BPS;
}

export interface Scenario {
  dropBps: number;
  priceE8: bigint;
  valueUsd6: bigint;
  runwayMilliMonths: bigint;
}

export const DEFAULT_SHOCKS_BPS = [0, 1000, 3000, 5000] as const;

export function scenarios(h: Holdings, priceE8: bigint, burnUsd6: bigint, drops: readonly number[] = DEFAULT_SHOCKS_BPS): Scenario[] {
  return drops.map((dropBps) => {
    const p = shockPrice(priceE8, dropBps);
    const value = treasuryValueUsd6(h, p);
    return { dropBps, priceE8: p, valueUsd6: value, runwayMilliMonths: runwayMilliMonths(value, burnUsd6) };
  });
}

/**
 * USDC that must stay untouched: the policy's minimum cash reserve plus every upcoming payment
 * due within the horizon (default 30 days), counted from `nowSec`. Overdue payments count too.
 */
export function protectedUsd6(policy: Pick<Policy, "minCashReserveUsd6" | "upcomingPayments">, nowSec: number, horizonSec = 30 * 86_400): bigint {
  let total = policy.minCashReserveUsd6;
  for (const p of policy.upcomingPayments) if (p.due <= nowSec + horizonSec) total += p.amountUsd6;
  return total;
}

/** USDC short of the protected amount (0 if covered). */
export function stableShortfallUsd6(h: Holdings, protectedAmountUsd6: bigint): bigint {
  return h.usd6 >= protectedAmountUsd6 ? 0n : protectedAmountUsd6 - h.usd6;
}
