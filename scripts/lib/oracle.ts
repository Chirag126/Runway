// Read Chainlink HBAR/USD on Hedera (decimals, latestRoundData). Phase 6 replaces direct use with
// the OracleGuard (freshness, max move, DEX band); scripts here only refuse stale prices.
import { decodeWords, type EthCall, type Hex } from "@runway/dex";

export interface OraclePrice {
  priceE8: bigint;
  decimals: number;
  updatedAt: number;
  ageSec: number;
}

export async function readHbarUsd(call: EthCall, feed: Hex): Promise<OraclePrice> {
  const decimals = Number(decodeWords(await call(feed, "0x313ce567"))[0]);
  const w = decodeWords(await call(feed, "0xfeaf968c"));
  let answer = w[1]!;
  if (answer >= 1n << 255n) answer -= 1n << 256n;
  if (answer <= 0n) throw new Error("oracle returned a non-positive price");
  const priceE8 = decimals === 8 ? answer : decimals > 8 ? answer / 10n ** BigInt(decimals - 8) : answer * 10n ** BigInt(8 - decimals);
  const updatedAt = Number(w[3]);
  return { priceE8, decimals, updatedAt, ageSec: Math.floor(Date.now() / 1000) - updatedAt };
}

export const fmtUsd = (priceE8: bigint) => `$${(Number(priceE8) / 1e8).toFixed(5)}`;
