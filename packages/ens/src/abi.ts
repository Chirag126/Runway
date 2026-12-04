// Minimal static ABI word helpers (pure; no viem) for the ENSIP-24 data values Runway reads and writes.
export type Hex = `0x${string}`;

export const strip = (h: string) => h.replace(/^0x/i, "").toLowerCase();
export const toBytes = (h: string): Uint8Array => {
  const s = strip(h);
  if (s.length % 2 || !/^[0-9a-f]*$/.test(s)) throw new Error(`not hex: ${h.slice(0, 20)}`);
  return Uint8Array.from(Buffer.from(s, "hex"));
};
export const toHex = (b: Uint8Array): Hex => `0x${Buffer.from(b).toString("hex")}`;
export const word = (v: bigint): string => {
  if (v < 0n || v >= 1n << 256n) throw new Error("uint256 out of range");
  return v.toString(16).padStart(64, "0");
};
export const addrWord = (a: string): string => {
  const s = strip(a);
  if (!/^[0-9a-f]{40}$/.test(s)) throw new Error(`bad address ${a}`);
  return s.padStart(64, "0");
};

/** abi.encode(address, address, ...) as consecutive 32-byte words (ENSIP-28 `accounts[<chain>]`). */
export function encodeAddressWords(addrs: string[]): Hex {
  return `0x${addrs.map(addrWord).join("")}`;
}

/** Inverse of encodeAddressWords; strict: length must be a multiple of 32 and the high 12 bytes zero. */
export function decodeAddressWords(value: string): Hex[] {
  const s = strip(value);
  if (s.length % 64) throw new Error("listing length is not a multiple of 32 bytes");
  const out: Hex[] = [];
  for (let i = 0; i < s.length; i += 64) {
    const w = s.slice(i, i + 64);
    if (!/^0{24}/.test(w)) throw new Error(`word ${i / 64} has non-zero high bytes`);
    out.push(`0x${w.slice(24)}`);
  }
  return out;
}

/** abi.encode(uint256 a, bytes b) */
export function encodeUintBytes(a: bigint, b: string): Hex {
  const data = strip(b);
  const len = data.length / 2;
  const padded = data.padEnd(Math.ceil(len / 32) * 64, "0");
  return `0x${word(a)}${word(64n)}${word(BigInt(len))}${padded}`;
}

/** Inverse of encodeUintBytes; strict about offset and length. */
export function decodeUintBytes(value: string): { a: bigint; b: Hex } {
  const s = strip(value);
  if (s.length < 64 * 3) throw new Error("too short for (uint256, bytes)");
  const a = BigInt(`0x${s.slice(0, 64)}`);
  const off = BigInt(`0x${s.slice(64, 128)}`);
  if (off !== 64n) throw new Error(`unexpected bytes offset ${off}`);
  const len = Number(BigInt(`0x${s.slice(128, 192)}`));
  const end = 192 + len * 2;
  if (s.length < end) throw new Error("bytes length past end of value");
  return { a, b: `0x${s.slice(192, end)}` };
}

/** abi.encode(uint256, uint256, ...) (ENSIP-28 `accounts-chains`). */
export function encodeUintWords(vs: bigint[]): Hex {
  return `0x${vs.map(word).join("")}`;
}
