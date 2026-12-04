// ENSIP-28: ENS Name Owned Accounts (docs.ens.domains/ensip/28).
//   accounts[<chainId>]            ENSIP-24 data: abi-encoded address words
//   accounts[<chainId>][<0xacct>]  ENSIP-24 data: abi.encode(uint256 expiresAt, bytes signature)
//   accounts-chains                ENSIP-24 data: abi.encode(uint256 chainId, ...)
// Each account signs EIP-712 Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt) in the
// domain {name: "ENS Name Owned Accounts", version: "1", chainId: <chain the name's records are on>} (no
// verifyingContract). Verification order per account: has code -> ERC-1271 0x1626ba7e; else ecrecover == account.
import { keccak256 } from "@runway/core";
import { addrWord, decodeAddressWords, decodeUintBytes, encodeAddressWords, encodeUintBytes, encodeUintWords, strip, toBytes, word, type Hex } from "./abi.js";

export const CONSENT_TYPE = "Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)";
export const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId)";
export const DOMAIN_NAME = "ENS Name Owned Accounts";
export const DOMAIN_VERSION = "1";
/** "valid for at most two years": 2 x 365 days. */
export const MAX_PROOF_WINDOW_SEC = 2n * 365n * 86_400n;

export const accountsKey = (chainId: bigint | number) => `accounts[${BigInt(chainId).toString(10)}]`;
export const proofKey = (chainId: bigint | number, account: string) => `${accountsKey(chainId)}[0x${strip(account)}]`;
export const ACCOUNTS_CHAINS_KEY = "accounts-chains";

export const consentTypeHash = (): Hex => keccak256(CONSENT_TYPE);
export const domainTypeHash = (): Hex => keccak256(DOMAIN_TYPE);

export function domainSeparator(nameChainId: bigint): Hex {
  return keccak256(toBytes(`0x${strip(domainTypeHash())}${strip(keccak256(DOMAIN_NAME))}${strip(keccak256(DOMAIN_VERSION))}${word(nameChainId)}`));
}

export interface Consent {
  node: Hex;
  accountChainId: bigint;
  account: Hex;
  expiresAt: bigint;
}

export function consentStructHash(c: Consent): Hex {
  if (!/^[0-9a-f]{64}$/.test(strip(c.node))) throw new Error("node must be 32 bytes");
  return keccak256(toBytes(`0x${strip(consentTypeHash())}${strip(c.node)}${word(c.accountChainId)}${addrWord(c.account)}${word(c.expiresAt)}`));
}

/** The EIP-712 digest each listed account signs. */
export function consentDigest(nameChainId: bigint, c: Consent): Hex {
  return keccak256(toBytes(`0x1901${strip(domainSeparator(nameChainId))}${strip(consentStructHash(c))}`));
}

/** EIP-712 typed data for wallets (viem signTypedData / eth_signTypedData_v4). */
export function consentTypedData(nameChainId: bigint, c: Consent) {
  return {
    domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: nameChainId },
    types: {
      Consent: [
        { name: "node", type: "bytes32" },
        { name: "accountChainId", type: "uint256" },
        { name: "account", type: "address" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "Consent" as const,
    message: c,
  };
}

export const encodeListing = (accounts: string[]) => encodeAddressWords(accounts);
export const decodeListing = (value: string) => decodeAddressWords(value);
export const encodeProof = (expiresAt: bigint, signature: string) => encodeUintBytes(expiresAt, signature);
export const decodeProof = (value: string) => {
  const { a, b } = decodeUintBytes(value);
  return { expiresAt: a, signature: b };
};
export const encodeChains = (chains: bigint[]) => encodeUintWords(chains);

export type ConsentFailure = "MISSING_PROOF" | "MALFORMED_PROOF" | "ZERO_EXPIRY" | "EMPTY_SIGNATURE" | "EXPIRED" | "WINDOW_TOO_LONG" | "BAD_SIGNATURE" | "ERC1271_REJECTED";

export interface AccountResult {
  account: Hex;
  ok: boolean;
  failure?: ConsentFailure;
  expiresAt?: bigint;
  method?: "ecrecover" | "erc1271";
}

/** Window rules alone (ENSIP-28 §4.3). */
export function checkWindow(expiresAt: bigint, nowSec: bigint): ConsentFailure | null {
  if (expiresAt === 0n) return "ZERO_EXPIRY";
  if (nowSec >= expiresAt) return "EXPIRED";
  if (expiresAt - nowSec > MAX_PROOF_WINDOW_SEC) return "WINDOW_TOO_LONG";
  return null;
}

export interface ConsentChecks {
  /** ecrecover; null when the signature is malformed. */
  recover(digest: Hex, signature: Hex): Promise<Hex | null>;
  /** Does `account` have code on the account's chain (e.g. Hedera testnet, 296)? */
  hasCode(account: Hex): Promise<boolean>;
  /** ERC-1271 isValidSignature(digest, signature) == 0x1626ba7e on the account's chain. */
  isValid1271(account: Hex, digest: Hex, signature: Hex): Promise<boolean>;
}

/**
 * Verify every listed account independently. `proofs[account]` is the raw proof record (or null/"0x").
 * A failing account is not an owned account; others still verify.
 */
export async function verifyConsents(o: {
  nameChainId: bigint;
  node: Hex;
  accountChainId: bigint;
  listing: string;
  proofs: Record<string, string | null | undefined>;
  nowSec: bigint;
  checks: ConsentChecks;
}): Promise<AccountResult[]> {
  const accounts = decodeListing(o.listing);
  const out: AccountResult[] = [];
  for (const account of accounts) {
    const raw = o.proofs[account.toLowerCase()];
    if (!raw || strip(raw) === "") {
      out.push({ account, ok: false, failure: "MISSING_PROOF" });
      continue;
    }
    let p: { expiresAt: bigint; signature: Hex };
    try {
      p = decodeProof(raw);
    } catch {
      out.push({ account, ok: false, failure: "MALFORMED_PROOF" });
      continue;
    }
    if (strip(p.signature) === "") {
      out.push({ account, ok: false, failure: "EMPTY_SIGNATURE", expiresAt: p.expiresAt });
      continue;
    }
    const w = checkWindow(p.expiresAt, o.nowSec);
    if (w) {
      out.push({ account, ok: false, failure: w, expiresAt: p.expiresAt });
      continue;
    }
    const digest = consentDigest(o.nameChainId, { node: o.node, accountChainId: o.accountChainId, account, expiresAt: p.expiresAt });
    if (await o.checks.hasCode(account)) {
      let ok = false;
      try {
        ok = await o.checks.isValid1271(account, digest, p.signature);
      } catch {
        ok = false;
      }
      out.push(ok ? { account, ok, expiresAt: p.expiresAt, method: "erc1271" } : { account, ok, failure: "ERC1271_REJECTED", expiresAt: p.expiresAt });
      continue;
    }
    const rec = await o.checks.recover(digest, p.signature).catch(() => null);
    const ok = !!rec && !/^0x0{40}$/i.test(rec) && rec.toLowerCase() === account.toLowerCase();
    out.push(ok ? { account, ok, expiresAt: p.expiresAt, method: "ecrecover" } : { account, ok, failure: "BAD_SIGNATURE", expiresAt: p.expiresAt });
  }
  return out;
}
