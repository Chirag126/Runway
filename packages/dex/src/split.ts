// Depth-based order splitting. Each child order is sized so its price impact (excluding the pool
// fee) stays within half of the policy's max slippage, leaving the other half for price movement
// between quote and execution. Children are spaced in time so arbitrage can refill the pool.
//
// Honest limit: on a constant-product pool with NO arbitrage between children, total impact equals
// that of one big order. Splitting helps only when the pool is refilled between children (mainnet),
// so children are spaced (spacingSec) and each is re-quoted before it executes.
import { v1MaxInForImpact } from "./v1.js";

export interface SplitInput {
  totalIn: bigint;
  /** reserve of the input token in the pool */
  reserveIn: bigint;
  /** policy max slippage, bps; each child targets half of it */
  maxSlippageBps: number;
  /** don't create children smaller than this (dust / fee efficiency) */
  minChildIn: bigint;
  /** hard cap on number of children */
  maxChildren: number;
  /** seconds between children */
  spacingSec: number;
}

export interface SplitPlan {
  children: { index: number; amountIn: bigint; offsetSec: number }[];
  /** largest child allowed by depth */
  maxChildIn: bigint;
  /** true if maxChildren forced children above the depth limit (caller should shrink the order) */
  capped: boolean;
}

export function planSplit(i: SplitInput): SplitPlan {
  if (i.totalIn <= 0n) return { children: [], maxChildIn: 0n, capped: false };
  if (i.maxChildren < 1) throw new Error("maxChildren must be >= 1");
  if (i.maxSlippageBps < 2 || i.maxSlippageBps >= 10_000) throw new Error("maxSlippageBps must be 2..9999");

  const targetImpact = BigInt(Math.floor(i.maxSlippageBps / 2));
  const maxChildIn = v1MaxInForImpact(i.reserveIn, targetImpact);
  if (maxChildIn <= 0n) throw new Error("pool too shallow for any order at this slippage");

  let n = (i.totalIn + maxChildIn - 1n) / maxChildIn; // ceil
  // Respect minimum child size: fewer, larger children (impact may then exceed target -> capped).
  if (i.minChildIn > 0n) {
    const maxByMin = i.totalIn / i.minChildIn;
    if (maxByMin >= 1n && n > maxByMin) n = maxByMin;
    if (maxByMin < 1n) n = 1n;
  }
  let capped = false;
  if (n > BigInt(i.maxChildren)) {
    n = BigInt(i.maxChildren);
    capped = true;
  }
  if (n < 1n) n = 1n;

  const base = i.totalIn / n;
  const rem = i.totalIn % n;
  const children = [];
  for (let k = 0n; k < n; k++) {
    const amountIn = base + (k < rem ? 1n : 0n);
    if (amountIn > maxChildIn) capped = true;
    children.push({ index: Number(k), amountIn, offsetSec: Number(k) * i.spacingSec });
  }
  return { children, maxChildIn, capped };
}
