import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "@runway/core";
import {
  buildGuardedSwap,
  decodeUintArray,
  decodeWords,
  encodeCall,
  encodeV2Path,
  oracleMinOut,
  planSplit,
  SaucerSwapAdapter,
  SELECTORS,
  SIGNATURES,
  SwapRefused,
  tinycentsToTinybar,
  v1AmountOut,
  v1HbarPriceE8,
  v1MaxInForImpact,
  v1PriceImpactBps,
  word,
  type DexAllowlist,
  type Hex,
} from "./index.js";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const WHBAR = A(0x3ad2);
const USDC = A(0x68cda);
const ROUTER = A(0x4b40);
const FACTORY = A(0x26e7);
const QUOTER = A(0x1535b2);
const TREASURY = A(0xb2cd85);
const PAIR = A(0x9999);
const allow: DexAllowlist = { routers: [ROUTER], whbar: WHBAR, tokens: [USDC] };

test("every selector equals keccak256(signature)[0..4]", () => {
  for (const [k, sig] of Object.entries(SIGNATURES)) {
    assert.equal((SELECTORS as Record<string, string>)[k], keccak256(sig).slice(0, 10), sig);
  }
});

test("ABI encoding of swapExactETHForTokens (static + dynamic args)", () => {
  const data = encodeCall(SELECTORS.swapExactETHForTokens, [
    { t: "uint", v: 7n },
    { t: "address[]", v: [WHBAR, USDC] },
    { t: "address", v: TREASURY },
    { t: "uint", v: 1800000000n },
  ]);
  const expected =
    "0x7ff36ab5" +
    word(7) + // amountOutMin
    word(128) + // offset of path = 4 heads * 32
    TREASURY.slice(2).padStart(64, "0") +
    word(1800000000) +
    word(2) +
    WHBAR.slice(2).padStart(64, "0") +
    USDC.slice(2).padStart(64, "0");
  assert.equal(data, expected);
});

test("ABI bytes argument is length-prefixed and right-padded", () => {
  const data = encodeCall(SELECTORS.quoteExactInput, [{ t: "bytes", v: "0xabcdef" }, { t: "uint", v: 5n }]);
  assert.equal(data, "0xcdca1753" + word(64) + word(5) + word(3) + "abcdef".padEnd(64, "0"));
});

test("decodes uint256[] return data", () => {
  const ret = "0x" + word(32) + word(2) + word(100) + word(250);
  assert.deepEqual(decodeUintArray(ret), [100n, 250n]);
  assert.throws(() => decodeWords("0x1234"));
});

test("V1 output, price impact and depth limit (hand-checked)", () => {
  // 10 in, 1000/1000 pool: 10*997*1000 / (1000*1000 + 9970) = 9.87 -> 9
  assert.equal(v1AmountOut(10n, { reserveIn: 1000n, reserveOut: 1000n }), 9n);
  // impact = in/(rIn+in) = 100/10100 = 99.0 bps -> rounded up to 100
  assert.equal(v1PriceImpactBps(100n, { reserveIn: 10_000n, reserveOut: 1n }), 100n);
  // max input for 50 bps on a 1,000,000 reserve: 1e6*50/9950 = 5025
  const max = v1MaxInForImpact(1_000_000n, 50n);
  assert.equal(max, 5025n);
  assert.ok(v1PriceImpactBps(max, { reserveIn: 1_000_000n, reserveOut: 1n }) <= 50n);
  assert.ok(v1PriceImpactBps(max + 1n, { reserveIn: 1_000_000n, reserveOut: 1n }) > 50n);
});

test("pool mid price in e8 from WHBAR/USDC reserves", () => {
  // 200 HBAR (2e10 tinybar) and 10 USDC (1e7) -> $0.05 -> 5,000,000 e8
  assert.equal(v1HbarPriceE8(20_000_000_000n, 10_000_000n), 5_000_000n);
});

test("pool creation fee: tinycents -> tinybar with the mirror exchange rate, rounded up", () => {
  // 30000 HBAR = 596987 cents (1 HBAR ≈ 19.9 cents); $50 = 5e11 tinycents -> ≈251.26 HBAR
  assert.equal(tinycentsToTinybar(500_000_000_000n, 596_987n, 30_000n), 25_126_175_277n); // 1.5e16 / 596987 = 25126175276.85 -> ceil
});

test("split: children stay within half the slippage and sum exactly to the order", () => {
  const p = planSplit({ totalIn: 100_000n, reserveIn: 1_000_000n, maxSlippageBps: 100, minChildIn: 0n, maxChildren: 50, spacingSec: 60 });
  assert.equal(p.maxChildIn, 5025n);
  assert.equal(p.children.length, 20);
  assert.equal(p.children.reduce((s, c) => s + c.amountIn, 0n), 100_000n);
  assert.ok(p.children.every((c) => c.amountIn <= p.maxChildIn));
  assert.deepEqual(p.children.slice(0, 3).map((c) => c.offsetSec), [0, 60, 120]);
  assert.equal(p.capped, false);
});

test("split: uneven totals distribute the remainder, caps are reported", () => {
  const p = planSplit({ totalIn: 10_003n, reserveIn: 1_000_000n, maxSlippageBps: 100, minChildIn: 0n, maxChildren: 50, spacingSec: 0 });
  assert.equal(p.children.reduce((s, c) => s + c.amountIn, 0n), 10_003n);
  assert.ok(Math.max(...p.children.map((c) => Number(c.amountIn))) - Math.min(...p.children.map((c) => Number(c.amountIn))) <= 1);
  const capped = planSplit({ totalIn: 100_000n, reserveIn: 1_000_000n, maxSlippageBps: 100, minChildIn: 0n, maxChildren: 5, spacingSec: 0 });
  assert.equal(capped.children.length, 5);
  assert.equal(capped.capped, true, "children above depth limit must be flagged");
  const minSized = planSplit({ totalIn: 100_000n, reserveIn: 1_000_000n, maxSlippageBps: 100, minChildIn: 10_000n, maxChildren: 50, spacingSec: 0 });
  assert.equal(minSized.children.length, 10);
  assert.equal(minSized.capped, true);
  assert.equal(planSplit({ totalIn: 1000n, reserveIn: 1_000_000n, maxSlippageBps: 100, minChildIn: 0n, maxChildren: 5, spacingSec: 0 }).children.length, 1);
  assert.equal(planSplit({ totalIn: 0n, reserveIn: 1n, maxSlippageBps: 100, minChildIn: 0n, maxChildren: 5, spacingSec: 0 }).children.length, 0);
});

test("oracle minOut both directions (integers, floored once)", () => {
  // 300 HBAR at $0.039, 1%: 11.583 USDC
  assert.equal(oracleMinOut("HBAR_TO_TOKEN", 30_000_000_000n, 3_900_000n, 100), 11_583_000n);
  // 1 USDC at $0.05, 1%: 19.8 HBAR
  assert.equal(oracleMinOut("TOKEN_TO_HBAR", 1_000_000n, 5_000_000n, 100), 1_980_000_000n);
});

test("guard: builds a treasury-bound swap with oracle minOut", () => {
  const s = buildGuardedSwap({
    allow, router: ROUTER, token: USDC, direction: "HBAR_TO_TOKEN", amountIn: 100_000_000n,
    oraclePriceE8: 5_000_000n, maxSlippageBps: 100, treasury: TREASURY, recipient: TREASURY, poolQuoteOut: 49_800n, deadline: 1800000000n,
  });
  assert.equal(s.minOut, 49_500n); // 1 HBAR * $0.05 * 0.99 = 0.0495 USDC
  assert.equal(s.valueTinybar, 100_000_000n);
  assert.ok(s.data.startsWith(SELECTORS.swapExactETHForTokens));
  assert.ok(s.data.includes(TREASURY.slice(2)), "recipient encoded");
});

test("guard refuses: wrong recipient, unlisted router/token, pool below oracle band", () => {
  const base = {
    allow, router: ROUTER, token: USDC, direction: "HBAR_TO_TOKEN" as const, amountIn: 100_000_000n,
    oraclePriceE8: 5_000_000n, maxSlippageBps: 100, treasury: TREASURY, recipient: TREASURY, poolQuoteOut: 50_000n, deadline: 1n,
  };
  const code = (f: () => unknown) => {
    try {
      f();
      return "none";
    } catch (e) {
      return e instanceof SwapRefused ? e.code : "other";
    }
  };
  assert.equal(code(() => buildGuardedSwap({ ...base, recipient: A(1) })), "RECIPIENT");
  assert.equal(code(() => buildGuardedSwap({ ...base, router: A(2) })), "ROUTER");
  assert.equal(code(() => buildGuardedSwap({ ...base, token: A(3) })), "TOKEN");
  assert.equal(code(() => buildGuardedSwap({ ...base, poolQuoteOut: 49_499n })), "PRICE_BAND");
  assert.equal(code(() => buildGuardedSwap({ ...base, oraclePriceE8: 0n })), "BAD_PRICE");
  assert.equal(code(() => buildGuardedSwap(base)), "none");
});

test("V2 path encoding: token | 3-byte fee | token", () => {
  assert.equal(encodeV2Path([WHBAR, USDC], [3000]), "0x" + WHBAR.slice(2) + "000bb8" + USDC.slice(2));
  assert.throws(() => encodeV2Path([WHBAR], []));
});

test("adapter: V1 router quote must equal reserve maths; V2 tiers without pools are skipped", async () => {
  const rW = 20_000_000_000n; // 200 HBAR
  const rU = 10_000_000n; // 10 USDC
  let routerSkew = 0n;
  const call = async (to: Hex, data: Hex): Promise<Hex> => {
    const sel = data.slice(0, 10);
    if (to === FACTORY && sel === SELECTORS.getPair) return ("0x" + PAIR.slice(2).padStart(64, "0")) as Hex;
    if (to === PAIR && sel === SELECTORS.token0) return ("0x" + WHBAR.slice(2).padStart(64, "0")) as Hex;
    if (to === PAIR && sel === SELECTORS.getReserves) return ("0x" + word(rW) + word(rU) + word(0)) as Hex;
    if (to === ROUTER && sel === SELECTORS.getAmountsOut) {
      const amountIn = decodeWords("0x" + data.slice(10))[0]!;
      const out = v1AmountOut(amountIn, { reserveIn: rW, reserveOut: rU }) + routerSkew;
      return ("0x" + word(32) + word(2) + word(amountIn) + word(out)) as Hex;
    }
    if (to === QUOTER) throw new Error("execution reverted");
    throw new Error(`unexpected call ${to} ${sel}`);
  };
  const ad = new SaucerSwapAdapter({ call, whbar: WHBAR, v1Factory: FACTORY, v1Router: ROUTER, v2Quoter: QUOTER, v2FeeTiers: [500, 3000], allow });
  const q = await ad.quotes("HBAR_TO_TOKEN", USDC, 100_000_000n);
  assert.equal(q.length, 1);
  assert.equal(q[0]!.venue, "saucerswap-v1");
  assert.equal(q[0]!.amountOut, v1AmountOut(100_000_000n, { reserveIn: rW, reserveOut: rU }));
  routerSkew = 1n;
  await assert.rejects(() => ad.quotes("HBAR_TO_TOKEN", USDC, 100_000_000n), /router quote/);
});

test("alignSwap: one swap moves the pool mid price to the oracle within a few bps (both directions)", async () => {
  const { alignSwap, isqrt, v1HbarPriceFromReserves } = await import("./align.js");
  const { v1AmountOut } = await import("./v1.js");
  assert.equal(isqrt(10n ** 30n), 10n ** 15n);
  assert.equal(isqrt(99n), 9n);
  // the live testnet pool after seeding: 412.8191 HBAR / 20 rtUSD ($0.04845) vs oracle $0.04881162
  const rH = 41_281_910_000n;
  const rU = 20_000_000n;
  const target = 4_881_162n;
  const s = alignSwap(rH, rU, target)!;
  assert.equal(s.direction, "TOKEN_TO_HBAR");
  assert.ok(s.gapBps >= 70 && s.gapBps <= 80, String(s.gapBps));
  const out = v1AmountOut(s.amountIn, { reserveIn: rU, reserveOut: rH });
  const after = v1HbarPriceFromReserves(rH - out, rU + s.amountIn);
  const missBps = Number(((after > target ? after - target : target - after) * 10_000n) / target);
  assert.ok(missBps <= 5, `after ${after} vs ${target}: ${missBps} bps`);
  // mirror case: pool price above the oracle -> sell HBAR
  const up = alignSwap(rH, 21_000_000n, target)!;
  assert.equal(up.direction, "HBAR_TO_TOKEN");
  const outU = v1AmountOut(up.amountIn, { reserveIn: rH, reserveOut: 21_000_000n });
  const afterU = v1HbarPriceFromReserves(rH + up.amountIn, 21_000_000n - outU);
  assert.ok(Number(((afterU > target ? afterU - target : target - afterU) * 10_000n) / target) <= 5);
  assert.equal(alignSwap(rH, rU, v1HbarPriceFromReserves(rH, rU)), null, "already aligned");
});
