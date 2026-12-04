// Pool alignment (testnet only): on testnet nobody arbitrages our seeded pool, so its price drifts from the oracle
// (e.g. the router keeps the pool-creation fee buffer as liquidity). This computes the single V1 swap that moves the
// pool's mid price to a target price, the way an arbitrageur would. Constant product x*y = k, 0.30% fee on input:
//   pool below target (HBAR too cheap): buy HBAR with USDC until rUsd' = sqrt(target * k / 1e10)
//   pool above target (HBAR too dear):  sell HBAR for USDC until rHbar' = sqrt(k * 1e10 / target)
// The fee is added on top of the effective input (in = eff * 1000 / 997, rounded up); k grows slightly with the fee,
// so the result lands within a few bps of the target, which is all the guards need.
import type { SwapDirection } from "./guard.js";

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("negative");
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x && x * x <= n && (x + 1n) * (x + 1n) > n) return x;
    x = y;
  }
}

/** Pool mid price, USD per HBAR e8 (usd6 * 1e10 / tinybar). */
export function v1HbarPriceFromReserves(reserveTinybar: bigint, reserveUsd6: bigint): bigint {
  return (reserveUsd6 * 10_000_000_000n) / reserveTinybar;
}

export interface AlignSwap {
  direction: SwapDirection;
  /** usd6 for TOKEN_TO_HBAR, tinybar for HBAR_TO_TOKEN */
  amountIn: bigint;
  gapBps: number;
}

/** null when the pool is already within `toleranceBps` of the target. */
export function alignSwap(reserveTinybar: bigint, reserveUsd6: bigint, targetE8: bigint, toleranceBps = 10): AlignSwap | null {
  if (reserveTinybar <= 0n || reserveUsd6 <= 0n || targetE8 <= 0n) throw new Error("empty pool or bad target");
  const p = v1HbarPriceFromReserves(reserveTinybar, reserveUsd6);
  const gap = p > targetE8 ? p - targetE8 : targetE8 - p;
  const gapBps = Number((gap * 10_000n) / targetE8);
  if (gapBps <= toleranceBps) return null;
  const k = reserveTinybar * reserveUsd6;
  if (p < targetE8) {
    const eff = isqrt((targetE8 * k) / 10_000_000_000n) - reserveUsd6;
    return { direction: "TOKEN_TO_HBAR", amountIn: (eff * 1000n + 996n) / 997n, gapBps };
  }
  const eff = isqrt((k * 10_000_000_000n) / targetE8) - reserveTinybar;
  return { direction: "HBAR_TO_TOKEN", amountIn: (eff * 1000n + 996n) / 997n, gapBps };
}
