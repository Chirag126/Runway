// @runway/ens/client — ENS reads over RPC (viem) and the board-binding check used by the agent and scripts.
//   readPolicy(name)          text records -> verifyPolicy (policy-hash must match, every key present)
//   data(name, key)           ENSIP-24 data record via the name's resolver (resolve(name, data(node,key)))
//   readBoardBinding(...)     ENSIP-28 consents on the ENS chain, verified on the Hedera chain, matched against
//                             the treasury's threshold key from the mirror -> ok | signer-mismatch
import { namehash, POLICY_HASH_KEY, POLICY_KEYS, verifyPolicy, dnsEncode, type PolicyResult } from "@runway/core";
import type { MirrorClient } from "@runway/hedera";
import { createPublicClient, decodeAbiParameters, encodeFunctionData, http, recoverAddress, type Address, type Hex } from "viem";
import { accountsKey, decodeListing, proofKey, verifyConsents, type AccountResult, type ConsentChecks } from "./ensip28.js";
import { signerMatch, type SignerMatch } from "./signers.js";

const RESOLVE_ABI = [
  { type: "function", name: "resolve", stateMutability: "view", inputs: [{ name: "name", type: "bytes" }, { name: "data", type: "bytes" }], outputs: [{ type: "bytes" }] },
] as const;
const DATA_ABI = [
  { type: "function", name: "data", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "bytes" }] },
] as const;
const ERC1271_ABI = [
  { type: "function", name: "isValidSignature", stateMutability: "view", inputs: [{ name: "hash", type: "bytes32" }, { name: "signature", type: "bytes" }], outputs: [{ type: "bytes4" }] },
] as const;

/** Explicit interface: keeps viem's internal client types out of this package's declarations. */
export interface EnsReader {
  resolverOf(name: string): Promise<Address | null>;
  text(name: string, key: string): Promise<string>;
  /** ENSIP-24 data record ("0x" when absent). */
  data(name: string, key: string): Promise<Hex>;
  /** ETH address record via the Universal Resolver (null when unset). */
  addr(name: string): Promise<Address | null>;
  readPolicy(name: string): Promise<PolicyResult & { raw: Record<string, string> }>;
}

export function ensReader(o: { rpcUrl: string; universalResolver: Address }): EnsReader {
  const client = createPublicClient({ transport: http(o.rpcUrl, { timeout: 30_000 }) });
  const resolvers = new Map<string, Address | null>();
  async function resolverOf(name: string): Promise<Address | null> {
    if (!resolvers.has(name)) resolvers.set(name, (await client.getEnsResolver({ name, universalResolverAddress: o.universalResolver })) ?? null);
    return resolvers.get(name)!;
  }
  async function text(name: string, key: string): Promise<string> {
    return (await client.getEnsText({ name, key, universalResolverAddress: o.universalResolver })) ?? "";
  }
  /** ENSIP-24 data record ("0x" when absent). */
  async function data(name: string, key: string): Promise<Hex> {
    const r = await resolverOf(name);
    if (!r) return "0x";
    const call = encodeFunctionData({ abi: DATA_ABI, functionName: "data", args: [namehash(name) as Hex, key] });
    const raw = (await client.readContract({ address: r, abi: RESOLVE_ABI, functionName: "resolve", args: [dnsEncode(name), call] })) as Hex;
    return decodeAbiParameters([{ type: "bytes" }], raw)[0] as Hex;
  }
  async function readPolicy(name: string): Promise<PolicyResult & { raw: Record<string, string> }> {
    const raw: Record<string, string> = {};
    for (const k of [...POLICY_KEYS, POLICY_HASH_KEY]) raw[k] = await text(name, k);
    return { ...verifyPolicy(raw), raw };
  }
  async function addr(name: string): Promise<Address | null> {
    return (await client.getEnsAddress({ name, universalResolverAddress: o.universalResolver })) ?? null;
  }
  return { resolverOf, text, data, addr, readPolicy };
}

/** ecrecover / code / ERC-1271 on the account's chain (Hedera JSON-RPC relay for chain 295/296). */
export function viemConsentChecks(accountChainRpcUrl: string): ConsentChecks {
  const c = createPublicClient({ transport: http(accountChainRpcUrl, { timeout: 30_000 }) });
  return {
    async recover(digest, signature) {
      try {
        return (await recoverAddress({ hash: digest, signature })) as Hex;
      } catch {
        return null;
      }
    },
    async hasCode(account) {
      const code = await c.getCode({ address: account as Address });
      return !!code && code !== "0x";
    },
    async isValid1271(account, digest, signature) {
      const r = (await c.readContract({ address: account as Address, abi: ERC1271_ABI, functionName: "isValidSignature", args: [digest, signature] })) as Hex;
      return r.toLowerCase() === "0x1626ba7e";
    },
  };
}

export interface BoardBinding {
  listing: Hex[];
  results: AccountResult[];
  verified: Hex[];
  match: SignerMatch;
}

/** The full check the agent runs before acting: consents verify AND equal the treasury's threshold key. */
export async function readBoardBinding(o: {
  reader: EnsReader;
  name: string;
  nameChainId: bigint;
  accountChainId: bigint;
  checks: ConsentChecks;
  mirror: MirrorClient;
  treasuryId: string;
  expectedThreshold: number;
  nowSec?: bigint;
}): Promise<BoardBinding> {
  const listingRaw = await o.reader.data(o.name, accountsKey(o.accountChainId));
  let listing: Hex[] = [];
  try {
    listing = decodeListing(listingRaw);
  } catch {
    listing = [];
  }
  const proofs: Record<string, string> = {};
  for (const a of listing) proofs[a.toLowerCase()] = await o.reader.data(o.name, proofKey(o.accountChainId, a));
  const results = listing.length
    ? await verifyConsents({
        nameChainId: o.nameChainId,
        node: namehash(o.name) as Hex,
        accountChainId: o.accountChainId,
        listing: listingRaw,
        proofs,
        nowSec: o.nowSec ?? BigInt(Math.floor(Date.now() / 1000)),
        checks: o.checks,
      })
    : [];
  const verified = results.filter((r) => r.ok).map((r) => r.account);
  const treasuryKey = await o.mirror.getAccountKey(o.treasuryId);
  const match = signerMatch({ consented: verified, treasuryKey, expectedThreshold: o.expectedThreshold });
  return { listing, results, verified, match };
}
