// ENSIP-31 payment-preference: an ENSIP-24 data record holding concatenated ERC-7930 entries
// (token entries, or chain identifiers for the native asset). Malformed -> the whole record is ignored.
import { strip, type Hex } from "./abi.js";
import { decodeInteropList, eip155ChainId, eip155Interop, type InteropAddress } from "./erc7930.js";

export const PAYMENT_PREFERENCE_KEY = "payment-preference";

export interface PaymentEntry {
  chainId: bigint;
  /** Token contract (lowercase hex) or null for the chain's native asset. */
  token: Hex | null;
}

export function encodePaymentPreference(entries: PaymentEntry[]): Hex {
  const seen = new Set<string>();
  let out = "";
  for (const e of entries) {
    const enc = eip155Interop(e.chainId, e.token ?? undefined);
    if (seen.has(enc)) throw new Error("duplicate payment-preference entry");
    seen.add(enc);
    out += strip(enc);
  }
  return `0x${out}`;
}

/** Returns null for a malformed record (ENSIP-31: ignore it entirely); [] for absent/empty. */
export function parsePaymentPreference(value: string | null | undefined): InteropAddress[] | null {
  if (!value || strip(value) === "") return [];
  try {
    return decodeInteropList(value);
  } catch {
    return null;
  }
}

export function toPaymentEntries(list: InteropAddress[]): PaymentEntry[] {
  return list.flatMap((a) => {
    const c = eip155ChainId(a);
    return c === null ? [] : [{ chainId: c, token: strip(a.address) ? (a.address.toLowerCase() as Hex) : null }];
  });
}
