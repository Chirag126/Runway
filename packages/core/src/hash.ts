// THE hash function of Runway. Policy hashes, plan hashes, HCS references and the hash the plan
// contract is activated with all come from `hashCanonical`. A repo test fails if any other source
// file computes keccak/sha hashes on its own (Solidity's native keccak256 excepted).
import { createHash } from "node:crypto";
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

/** ENS labelhash: keccak256 of the UTF-8 label. */
export function labelhash(label: string): Hex32 {
  return keccak256(label);
}

/** ENS namehash (EIP-137). Expects an already-normalized name (lowercase ASCII labels in Runway). */
export function namehash(name: string): Hex32 {
  let node = new Uint8Array(32);
  if (name === "") return toHex(node);
  for (const label of name.split(".").reverse()) {
    const lh = Buffer.from(labelhash(label).slice(2), "hex");
    const buf = new Uint8Array(64);
    buf.set(node, 0);
    buf.set(lh, 32);
    node = Buffer.from(keccak256(buf).slice(2), "hex");
  }
  return toHex(node);
}

/** SHA-384 of raw bytes (HCS-14 UAID AID target hashes its canonical JSON with SHA-384). */
export function sha384(data: Uint8Array | string): Uint8Array {
  return new Uint8Array(createHash("sha384").update(typeof data === "string" ? new TextEncoder().encode(data) : data).digest());
}
