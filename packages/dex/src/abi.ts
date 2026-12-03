// Minimal ABI encoding/decoding for the handful of DEX calls Runway makes. No dependency, so the
// package is fully unit-tested; selectors are checked against keccak256 in the tests.

export type Hex = `0x${string}`;

/** Function selectors (first 4 bytes of keccak256 of the signature). Verified in abi.test.ts. */
export const SELECTORS = {
  // SaucerSwapV1RouterV3 (Uniswap V2 naming; ETH = HBAR)
  getAmountsOut: "0xd06ca61f", // getAmountsOut(uint256,address[])
  swapExactETHForTokens: "0x7ff36ab5", // swapExactETHForTokens(uint256,address[],address,uint256)
  swapExactTokensForETH: "0x18cbafe5", // swapExactTokensForETH(uint256,uint256,address[],address,uint256)
  addLiquidityETHNewPool: "0xf803710d", // addLiquidityETHNewPool(address,uint256,uint256,uint256,address,uint256)
  // Factory / pair
  getPair: "0xe6a43905", // getPair(address,address)
  pairCreateFee: "0x881a075a", // pairCreateFee()
  getReserves: "0x0902f1ac", // getReserves()
  token0: "0x0dfe1681", // token0()
  // QuoterV2 (SaucerSwap V2)
  quoteExactInput: "0xcdca1753", // quoteExactInput(bytes,uint256)
  // ERC-20 facade of HTS tokens
  approve: "0x095ea7b3", // approve(address,uint256)
  allowance: "0xdd62ed3e", // allowance(address,address)
} as const;

export const SIGNATURES: Record<keyof typeof SELECTORS, string> = {
  getAmountsOut: "getAmountsOut(uint256,address[])",
  swapExactETHForTokens: "swapExactETHForTokens(uint256,address[],address,uint256)",
  swapExactTokensForETH: "swapExactTokensForETH(uint256,uint256,address[],address,uint256)",
  addLiquidityETHNewPool: "addLiquidityETHNewPool(address,uint256,uint256,uint256,address,uint256)",
  getPair: "getPair(address,address)",
  pairCreateFee: "pairCreateFee()",
  getReserves: "getReserves()",
  token0: "token0()",
  quoteExactInput: "quoteExactInput(bytes,uint256)",
  approve: "approve(address,uint256)",
  allowance: "allowance(address,address)",
};

const strip = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);

export function word(v: bigint | number): string {
  const n = BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new Error(`uint256 out of range: ${n}`);
  return n.toString(16).padStart(64, "0");
}

export function addressWord(a: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`bad address ${a}`);
  return strip(a).toLowerCase().padStart(64, "0");
}

export type AbiArg = { t: "uint"; v: bigint | number } | { t: "address"; v: string } | { t: "address[]"; v: string[] } | { t: "bytes"; v: Hex };

/** ABI-encode call data: selector + head/tail encoding for static and dynamic arguments. */
export function encodeCall(selector: string, args: AbiArg[]): Hex {
  if (!/^0x[0-9a-f]{8}$/.test(selector)) throw new Error(`bad selector ${selector}`);
  const heads: string[] = [];
  const tails: string[] = [];
  let tailOffset = args.length * 32;
  for (const a of args) {
    if (a.t === "uint") heads.push(word(a.v));
    else if (a.t === "address") heads.push(addressWord(a.v));
    else {
      heads.push(word(tailOffset));
      let tail: string;
      if (a.t === "address[]") tail = word(a.v.length) + a.v.map(addressWord).join("");
      else {
        const b = strip(a.v);
        if (b.length % 2) throw new Error("odd-length bytes");
        tail = word(b.length / 2) + b.padEnd(Math.ceil(b.length / 64) * 64, "0");
      }
      tails.push(tail);
      tailOffset += tail.length / 2;
    }
  }
  return `${selector}${heads.join("")}${tails.join("")}` as Hex;
}

export function decodeWords(data: string): bigint[] {
  const h = strip(data);
  if (h.length % 64) throw new Error(`return data not word-aligned (${h.length / 2} bytes)`);
  const out: bigint[] = [];
  for (let i = 0; i < h.length; i += 64) out.push(BigInt("0x" + h.slice(i, i + 64)));
  return out;
}

/** Decode a single `uint256[]` return value. */
export function decodeUintArray(data: string): bigint[] {
  const w = decodeWords(data);
  const off = Number(w[0]) / 32;
  const len = Number(w[off]);
  return w.slice(off + 1, off + 1 + len);
}

export const wordToAddress = (w: bigint): Hex => `0x${w.toString(16).padStart(40, "0").slice(-40)}` as Hex;

/** Read-only call through a JSON-RPC relay (eth_call). Injected so everything is testable. */
export type EthCall = (to: Hex, data: Hex) => Promise<Hex>;

export function jsonRpcEthCall(rpcUrl: string, timeoutMs = 15_000): EthCall {
  return async (to, data) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json()) as { result?: Hex; error?: { message?: string; data?: string } };
    if (body.error || !body.result) throw new Error(`eth_call ${to}: ${body.error?.message ?? `HTTP ${res.status}`}`);
    return body.result;
  };
}
