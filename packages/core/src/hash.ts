// THE hash function of Runway. Policy hashes, plan hashes, HCS references and the hash the plan
// contract is activated with all come from `hashCanonical`. A repo test fails if any other source
// file computes keccak/sha hashes on its own (Solidity's native keccak256 excepted).
import { canonicalize } from "./canonical.js";
import { sponge256 } from "./keccak.js";

export type Hex32 = `0x${string}`;

const toHex = (b: Uint8Array): Hex32 => `0x${Buffer.from(b).toString("hex")}`;

/** keccak256 of raw bytes, 0x-prefixed lowercase hex (Ethereum / Solidity `keccak256`). */
export function keccak256(data: Uint8Array | string): Hex32 {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return toHex(sponge256(bytes, 0x01));
}

/** keccak256 over the UTF-8 bytes of the RFC 8785 canonical JSON of `value` (strict mode). */
export function hashCanonical(value: unknown): Hex32 {
  return keccak256(canonicalize(value));
}

export function isHex32(v: unknown): v is Hex32 {
  return typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v);
}
