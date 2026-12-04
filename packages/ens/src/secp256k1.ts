// Public-key -> EVM address for the secp256k1 keys in a Hedera threshold key (the mirror returns them compressed).
// Only point decompression is done here (no signing, no private keys).
import { keccak256 } from "@runway/core";
import { strip, toBytes, type Hex } from "./abi.js";

const P = 2n ** 256n - 2n ** 32n - 977n;

function modpow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

/** 33-byte compressed or 65-byte uncompressed secp256k1 public key -> 64-byte X||Y hex (no prefix). */
export function uncompressedXY(pubHex: string): string {
  const s = strip(pubHex);
  if (s.length === 130 && s.startsWith("04")) return s.slice(2);
  if (s.length !== 66 || !(s.startsWith("02") || s.startsWith("03"))) throw new Error("not a secp256k1 public key");
  const x = BigInt(`0x${s.slice(2)}`);
  if (x >= P) throw new Error("x out of range");
  const c = (modpow(x, 3n, P) + 7n) % P;
  let y = modpow(c, (P + 1n) / 4n, P);
  if ((y * y) % P !== c) throw new Error("not on curve");
  if ((y & 1n) !== BigInt(s.startsWith("03") ? 1 : 0)) y = P - y;
  return x.toString(16).padStart(64, "0") + y.toString(16).padStart(64, "0");
}

export function evmAddressOfPublicKey(pubHex: string): Hex {
  const h = keccak256(toBytes(uncompressedXY(pubHex)));
  return `0x${strip(h).slice(24)}`;
}
