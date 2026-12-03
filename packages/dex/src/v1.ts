// SaucerSwap V1 (constant product, Uniswap V2 style): integer maths and on-chain reads.
// Fee 0.30% (docs.saucerswap.finance, protocol/saucerswap-v1): out = in*997*rOut / (rIn*1000 + in*997).
import { decodeUintArray, decodeWords, encodeCall, SELECTORS, wordToAddress, type EthCall, type Hex } from "./abi.js";

export const V1_FEE_NUM = 997n;
export const V1_FEE_DEN = 1000n;
const BPS = 10_000n;

export interface Reserves {
  /** reserve of the input token, smallest units */
  reserveIn: bigint;
  /** reserve of the output token, smallest units */
  reserveOut: bigint;
}

/** Exact output of a V1 swap (same formula as the router's getAmountOut). */
export function v1AmountOut(amountIn: bigint, r: Reserves): bigint {
  if (amountIn <= 0n) return 0n;
  if (r.reserveIn <= 0n || r.reserveOut <= 0n) throw new Error("empty pool");
  const inWithFee = amountIn * V1_FEE_NUM;
  return (inWithFee * r.reserveOut) / (r.reserveIn * V1_FEE_DEN + inWithFee);
}

/**
 * Price impact of a swap in basis points, excluding the 0.30% fee: how much worse the execution
 * price is than the pool's mid price. impact = 1 - (out_noFee / in) / (rOut / rIn) = in / (rIn + in).
 * Rounded up so the guard is conservative.
 */
export function v1PriceImpactBps(amountIn: bigint, r: Reserves): bigint {
  if (amountIn <= 0n) return 0n;
  const num = amountIn * BPS;
  const den = r.reserveIn + amountIn;
  return (num + den - 1n) / den;
}

/** Largest input whose price impact (excluding fee) stays at or below `maxImpactBps`. */
export function v1MaxInForImpact(reserveIn: bigint, maxImpactBps: bigint): bigint {
  if (maxImpactBps <= 0n) return 0n;
  if (maxImpactBps >= BPS) throw new Error("maxImpactBps must be < 10000");
  // in / (rIn + in) <= s  <=>  in <= rIn * s / (1 - s)
  return (reserveIn * maxImpactBps) / (BPS - maxImpactBps);
}

/**
 * Pool mid price of HBAR in USD, e8, from WHBAR (8 decimals) and USDC (6 decimals) reserves:
 * priceE8 = usdc * 10^8 / 10^6 * 10^8 / whbar = usdc * 10^10 / whbar.
 */
export function v1HbarPriceE8(reserveWhbarTinybar: bigint, reserveUsdc6: bigint): bigint {
  if (reserveWhbarTinybar <= 0n) throw new Error("empty pool");
  return (reserveUsdc6 * 10_000_000_000n) / reserveWhbarTinybar;
}

// ---------------- on-chain reads (via injected eth_call) ----------------

export async function v1GetPair(call: EthCall, factory: Hex, a: Hex, b: Hex): Promise<Hex | null> {
  const r = await call(factory, encodeCall(SELECTORS.getPair, [{ t: "address", v: a }, { t: "address", v: b }]));
  const addr = wordToAddress(decodeWords(r)[0]!);
  return /^0x0{40}$/.test(addr) ? null : addr;
}

/** Reserves ordered as (tokenIn, tokenOut). */
export async function v1GetReserves(call: EthCall, pair: Hex, tokenIn: Hex): Promise<Reserves> {
  const [t0w] = decodeWords(await call(pair, SELECTORS.token0 as Hex));
  const [r0, r1] = decodeWords(await call(pair, SELECTORS.getReserves as Hex));
  const token0 = wordToAddress(t0w!);
  return token0.toLowerCase() === tokenIn.toLowerCase() ? { reserveIn: r0!, reserveOut: r1! } : { reserveIn: r1!, reserveOut: r0! };
}

/** Router quote (getAmountsOut); returns the final output amount. */
export async function v1RouterQuote(call: EthCall, router: Hex, amountIn: bigint, path: Hex[]): Promise<bigint> {
  const r = await call(router, encodeCall(SELECTORS.getAmountsOut, [{ t: "uint", v: amountIn }, { t: "address[]", v: path }]));
  const amounts = decodeUintArray(r);
  return amounts[amounts.length - 1]!;
}

export async function v1PairCreateFeeTinycents(call: EthCall, factory: Hex): Promise<bigint> {
  return decodeWords(await call(factory, SELECTORS.pairCreateFee as Hex))[0]!;
}

/**
 * Convert tinycents to tinybar with the mirror node exchange rate
 * (current_rate: cent_equivalent cents = hbar_equivalent HBAR). Rounded up (fees must be covered).
 */
export function tinycentsToTinybar(tinycents: bigint, centEquivalent: bigint, hbarEquivalent: bigint): bigint {
  if (centEquivalent <= 0n) throw new Error("bad exchange rate");
  const num = tinycents * hbarEquivalent;
  return (num + centEquivalent - 1n) / centEquivalent;
}
