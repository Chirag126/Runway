// DEX adapter interface: the agent and scripts talk to this, so another Hedera DEX can be added.
import type { EthCall, Hex } from "./abi.js";
import { buildGuardedSwap, type DexAllowlist, type GuardedSwap, type SwapDirection } from "./guard.js";
import { v1AmountOut, v1GetPair, v1GetReserves, v1PriceImpactBps, v1RouterQuote, type Reserves } from "./v1.js";
import { encodeV2Path, v2QuoteExactInput } from "./v2.js";

export interface Quote {
  venue: string;
  amountIn: bigint;
  amountOut: bigint;
  /** price impact excluding fees, bps (V1 only; null when unknown) */
  impactBps: bigint | null;
  reserves: Reserves | null;
}

export interface DexAdapter {
  readonly name: string;
  quotes(direction: SwapDirection, token: Hex, amountIn: bigint): Promise<Quote[]>;
  buildSwap(args: Omit<Parameters<typeof buildGuardedSwap>[0], "allow" | "router">): GuardedSwap;
}

export interface SaucerSwapConfig {
  call: EthCall;
  whbar: Hex;
  v1Factory: Hex;
  v1Router: Hex;
  v2Quoter: Hex;
  v2FeeTiers: number[];
  allow: DexAllowlist;
}

export class SaucerSwapAdapter implements DexAdapter {
  readonly name = "saucerswap";
  constructor(private readonly c: SaucerSwapConfig) {}

  /** All available quotes, best first: V1 (router + reserves cross-check) and every V2 fee tier. */
  async quotes(direction: SwapDirection, token: Hex, amountIn: bigint): Promise<Quote[]> {
    const tokenIn = direction === "HBAR_TO_TOKEN" ? this.c.whbar : token;
    const tokenOut = direction === "HBAR_TO_TOKEN" ? token : this.c.whbar;
    const out: Quote[] = [];

    const pair = await v1GetPair(this.c.call, this.c.v1Factory, tokenIn, tokenOut);
    if (pair) {
      const reserves = await v1GetReserves(this.c.call, pair, tokenIn);
      const routerOut = await v1RouterQuote(this.c.call, this.c.v1Router, amountIn, [tokenIn, tokenOut]);
      const mathOut = v1AmountOut(amountIn, reserves);
      if (routerOut !== mathOut) throw new Error(`V1 router quote ${routerOut} != reserve maths ${mathOut}`);
      out.push({ venue: "saucerswap-v1", amountIn, amountOut: routerOut, impactBps: v1PriceImpactBps(amountIn, reserves), reserves });
    }
    for (const fee of this.c.v2FeeTiers) {
      const q = await v2QuoteExactInput(this.c.call, this.c.v2Quoter, encodeV2Path([tokenIn, tokenOut], [fee]), amountIn);
      if (q && q > 0n) out.push({ venue: `saucerswap-v2-${fee}`, amountIn, amountOut: q, impactBps: null, reserves: null });
    }
    return out.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
  }

  /** V1 swap through the allowlisted router (the only venue RunwayPlan executes on). */
  buildSwap(args: Omit<Parameters<typeof buildGuardedSwap>[0], "allow" | "router">): GuardedSwap {
    return buildGuardedSwap({ ...args, allow: this.c.allow, router: this.c.v1Router });
  }
}
