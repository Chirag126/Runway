// SaucerSwap V2 (concentrated liquidity): quotes via QuoterV2.quoteExactInput(bytes path, uint256 amountIn).
// Path = token (20 bytes) | fee (3 bytes) | token ... ; fee tiers in hundredths of a bip (500 = 0.05%,
// 3000 = 0.30%); HBAR is WHBAR in paths (docs.saucerswap.finance/developers/v2/swap/swap-quote).
import { decodeWords, encodeCall, SELECTORS, type EthCall, type Hex } from "./abi.js";

export function encodeV2Path(tokens: Hex[], fees: number[]): Hex {
  if (tokens.length !== fees.length + 1 || tokens.length < 2) throw new Error("path needs n tokens and n-1 fees");
  let out = "0x";
  tokens.forEach((t, i) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new Error(`bad token ${t}`);
    out += t.slice(2).toLowerCase();
    if (i < fees.length) {
      const f = fees[i]!;
      if (!Number.isInteger(f) || f < 0 || f >= 1 << 24) throw new Error(`bad fee ${f}`);
      out += f.toString(16).padStart(6, "0");
    }
  });
  return out as Hex;
}

/** Returns amountOut (first return word) or null if the quoter reverts (no pool / no liquidity). */
export async function v2QuoteExactInput(call: EthCall, quoter: Hex, path: Hex, amountIn: bigint): Promise<bigint | null> {
  try {
    const r = await call(quoter, encodeCall(SELECTORS.quoteExactInput, [{ t: "bytes", v: path }, { t: "uint", v: amountIn }]));
    return decodeWords(r)[0] ?? null;
  } catch {
    return null;
  }
}
