// Guarded swap builder. Every swap Runway sends (allowance path, scheduled path, and the plan
// contract's equivalent in Solidity) obeys the same rules:
//   - only an allowlisted router and allowlisted tokens
//   - output ALWAYS goes to the treasury
//   - minOut derived from the ORACLE price minus max slippage (never from the pool's own quote)
//   - refuse if the pool quote is already below that minOut (pool and oracle disagree)
import { minOutUsd6 } from "@runway/core";
import { encodeCall, SELECTORS, type Hex } from "./abi.js";

export interface DexAllowlist {
  routers: Hex[];
  /** WHBAR token address (HBAR in paths) */
  whbar: Hex;
  /** tokens allowed on the other side (e.g. USDC) */
  tokens: Hex[];
}

export type SwapDirection = "HBAR_TO_TOKEN" | "TOKEN_TO_HBAR";

export interface GuardedSwapInput {
  allow: DexAllowlist;
  router: Hex;
  token: Hex;
  direction: SwapDirection;
  /** tinybar for HBAR_TO_TOKEN, token smallest units for TOKEN_TO_HBAR */
  amountIn: bigint;
  /** guarded oracle price, USD per HBAR e8 (token is assumed to be a 6-decimal USD stablecoin) */
  oraclePriceE8: bigint;
  maxSlippageBps: number;
  /** the treasury; the only allowed recipient */
  treasury: Hex;
  recipient: Hex;
  /** current pool quote for amountIn (from getAmountsOut) */
  poolQuoteOut: bigint;
  /** unix seconds */
  deadline: bigint;
}

export interface GuardedSwap {
  to: Hex;
  data: Hex;
  /** HBAR to attach, tinybar (0 for TOKEN_TO_HBAR) */
  valueTinybar: bigint;
  minOut: bigint;
  expectedOut: bigint;
  path: Hex[];
}

export class SwapRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(`swap refused (${code}): ${message}`);
    this.name = "SwapRefused";
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Oracle-derived minimum output for either direction. */
export function oracleMinOut(direction: SwapDirection, amountIn: bigint, priceE8: bigint, maxSlippageBps: number): bigint {
  if (priceE8 <= 0n) throw new SwapRefused("BAD_PRICE", "oracle price must be positive");
  if (direction === "HBAR_TO_TOKEN") return minOutUsd6(amountIn, priceE8, maxSlippageBps);
  // usd6 -> tinybar: usd6 * 10^10 / priceE8, then minus slippage, floored once
  return (amountIn * 10_000_000_000n * (10_000n - BigInt(maxSlippageBps))) / (priceE8 * 10_000n);
}

export function buildGuardedSwap(i: GuardedSwapInput): GuardedSwap {
  if (!i.allow.routers.some((r) => eq(r, i.router))) throw new SwapRefused("ROUTER", `router ${i.router} not allowlisted`);
  if (!i.allow.tokens.some((t) => eq(t, i.token))) throw new SwapRefused("TOKEN", `token ${i.token} not allowlisted`);
  if (!eq(i.recipient, i.treasury)) throw new SwapRefused("RECIPIENT", "output must go to the treasury");
  if (i.amountIn <= 0n) throw new SwapRefused("AMOUNT", "amountIn must be positive");
  if (i.maxSlippageBps < 0 || i.maxSlippageBps > 10_000) throw new SwapRefused("SLIPPAGE", "maxSlippageBps out of range");

  const minOut = oracleMinOut(i.direction, i.amountIn, i.oraclePriceE8, i.maxSlippageBps);
  if (i.poolQuoteOut < minOut) {
    throw new SwapRefused("PRICE_BAND", `pool quote ${i.poolQuoteOut} is below oracle minOut ${minOut}: pool and oracle disagree`);
  }

  if (i.direction === "HBAR_TO_TOKEN") {
    const path = [i.allow.whbar, i.token];
    const data = encodeCall(SELECTORS.swapExactETHForTokens, [
      { t: "uint", v: minOut },
      { t: "address[]", v: path },
      { t: "address", v: i.treasury },
      { t: "uint", v: i.deadline },
    ]);
    return { to: i.router, data, valueTinybar: i.amountIn, minOut, expectedOut: i.poolQuoteOut, path };
  }
  const path = [i.token, i.allow.whbar];
  const data = encodeCall(SELECTORS.swapExactTokensForETH, [
    { t: "uint", v: i.amountIn },
    { t: "uint", v: minOut },
    { t: "address[]", v: path },
    { t: "address", v: i.treasury },
    { t: "uint", v: i.deadline },
  ]);
  return { to: i.router, data, valueTinybar: 0n, minOut, expectedOut: i.poolQuoteOut, path };
}
