// ERC-7930 Interoperable Addresses, version 1 (eips.ethereum.org/EIPS/eip-7930):
//   Version(2) | ChainType(2) | ChainReferenceLength(1) | ChainReference | AddressLength(1) | Address
// eip155 (ChainType 0x0000) chain references are the chain id as minimal big-endian bytes (ERC-7930 example 1:
// chain 1 -> 0x01; ENSIP-31 example: Base 8453 -> 0x2105). Hedera testnet = chain 296 (0x0128), mainnet = 295.
import { strip, type Hex } from "./abi.js";

export const CHAIN_TYPE_EIP155 = 0x0000;

export interface InteropAddress {
  chainType: number;
  /** Raw chain reference bytes (hex, may be empty). */
  chainReference: Hex;
  /** Raw address bytes (hex, may be empty = Chain Identifier / native asset). */
  address: Hex;
}

export function eip155ChainRef(chainId: bigint): Hex {
  if (chainId <= 0n) throw new Error("chain id must be positive");
  let h = chainId.toString(16);
  if (h.length % 2) h = `0${h}`;
  return `0x${h}`;
}

export function encodeInterop(a: InteropAddress): Hex {
  const ref = strip(a.chainReference);
  const addr = strip(a.address);
  if (ref.length / 2 > 255 || addr.length / 2 > 255) throw new Error("field longer than 255 bytes");
  if (!ref.length && !addr.length) throw new Error("ERC-7930: address and chain reference cannot both be empty");
  const len = (s: string) => (s.length / 2).toString(16).padStart(2, "0");
  return `0x0001${a.chainType.toString(16).padStart(4, "0")}${len(ref)}${ref}${len(addr)}${addr}`;
}

/** eip155 token/account on a chain, or the chain's native asset when `address` is omitted. */
export function eip155Interop(chainId: bigint, address?: string): Hex {
  if (address !== undefined && !/^[0-9a-f]{40}$/.test(strip(address))) throw new Error(`bad EVM address ${address}`);
  return encodeInterop({ chainType: CHAIN_TYPE_EIP155, chainReference: eip155ChainRef(chainId), address: address ? `0x${strip(address)}` : "0x" });
}

/** Parse zero or more concatenated v1 entries. Throws on any malformed entry (caller decides what that means). */
export function decodeInteropList(value: string): InteropAddress[] {
  const s = strip(value);
  const out: InteropAddress[] = [];
  let i = 0;
  const take = (n: number) => {
    if (i + n * 2 > s.length) throw new Error("ERC-7930: truncated entry");
    const r = s.slice(i, i + n * 2);
    i += n * 2;
    return r;
  };
  while (i < s.length) {
    if (take(2) !== "0001") throw new Error("ERC-7930: unsupported version");
    const chainType = parseInt(take(2), 16);
    const ref = take(parseInt(take(1), 16));
    const addr = take(parseInt(take(1), 16));
    if (!ref && !addr) throw new Error("ERC-7930: address and chain reference both empty");
    if (chainType === CHAIN_TYPE_EIP155 && addr && addr.length !== 40) throw new Error("ERC-7930: eip155 address must be 20 bytes");
    out.push({ chainType, chainReference: `0x${ref}`, address: `0x${addr}` });
  }
  return out;
}

export function eip155ChainId(a: InteropAddress): bigint | null {
  return a.chainType === CHAIN_TYPE_EIP155 && strip(a.chainReference) ? BigInt(a.chainReference) : null;
}
