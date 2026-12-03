// Integer units used everywhere. No floating point touches an amount.
//   HBAR  : tinybar (1 HBAR = 10^8 tinybar)
//   USDC  : 6-decimal base units ("usd6", 1 USDC = 10^6)
//   price : USD per HBAR scaled by 10^8 ("e8"), as Chainlink HBAR/USD reports it
//   bps   : basis points (10000 = 100%)
//   time  : UTC unix seconds
import { z } from "zod";

export const TINYBAR_PER_HBAR = 100_000_000n;
export const USD6_PER_USDC = 1_000_000n;
export const PRICE_SCALE = 100_000_000n; // e8
export const BPS = 10_000n;

/** Non-negative integer as a canonical decimal string (no sign, no leading zeros, no decimals). */
export const uintString = z.string().regex(/^(0|[1-9]\d*)$/, "expected a non-negative integer as a decimal string");
export const positiveUintString = uintString.refine((s) => s !== "0", "must be greater than 0");
export const bps = z.number().int().min(0).max(10_000);
export const seconds = z.number().int().nonnegative();

/**
 * Parse a human decimal amount ("5000", "5000.5", "0.000001") into base units with exact string
 * math. Rejects more fractional digits than the unit has, signs, exponents and separators.
 */
export function parseDecimal(input: string, decimals: number): bigint {
  const s = input.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`"${input}" is not a plain decimal number`);
  const [, whole, frac = ""] = m;
  if (frac.length > decimals) throw new Error(`"${input}" has more than ${decimals} decimal places`);
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** Format base units as a fixed-point decimal string (no floats). */
export function formatUnits(value: bigint, decimals: number, maxFraction = decimals): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  let frac = (v % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  return `${neg ? "-" : ""}${v / base}${frac ? "." + frac : ""}`;
}

export const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));
export const maxBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));
