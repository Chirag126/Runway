// ENSv2 name tree for a Runway treasury (Sepolia). Pure helpers: encodings, role constants and the
// desired record set. Scripts diff this against the chain and write only what changed.
// Role values and encodings are taken from ensdomains/contracts-v2 @ 07e55a05 (the Sepolia deployment):
// PermissionedResolverLib.sol, RegistryRolesLib.sol, EnhancedAccessControl (ALL = one bit per nybble).
import { namehash } from "./hash.js";
import { POLICY_HASH_KEY, POLICY_KEYS, type PolicyKey } from "./policy.js";

/** Every regular and admin role (EACBaseRolesLib.ALL_ROLES). */
export const ENS_ALL_ROLES = BigInt("0x" + "1".repeat(64));

export const RESOLVER_ROLES = {
  SET_ADDRESS: 1n << 0n,
  SET_TEXT: 1n << 4n,
  SET_CONTENTHASH: 1n << 8n,
  SET_ABI: 1n << 12n,
  SET_INTERFACE: 1n << 16n,
  SET_NAME: 1n << 20n,
  SET_DATA: 1n << 24n,
  LINK: 1n << 28n,
} as const;

export const REGISTRY_ROLES = {
  REGISTRAR: 1n << 0n,
  SET_PARENT: 1n << 8n,
  SET_SUBREGISTRY: 1n << 20n,
  SET_RESOLVER: 1n << 24n,
} as const;

/** SLIP-44 / ENSIP-9 coin type for Ethereum addresses. */
export const COIN_TYPE_ETH = 60n;

/**
 * Keys the agent may write (per-key ROLE_SET_TEXT on the board's resolver). Everything else, including
 * every policy key and policy-hash, stays board-only (Safe).
 */
export const REPORT_KEYS = ["report.status", "report.runway", "report.last-check", "report.last-action", "report.updated"] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];
/** The data market on ENS: demand per product (Phase 15), the latest news digest and the competing sellers' scores (Phase 20a). */
export const BUY_KEYS = ["buy.hbar-volatility", "buy.hbar-news", "buy.sellers"] as const;
/** The planner's draft: plan hash, compact plan JSON, stress report and diff vs the deployed plan (Phase 16). */
export const PLAN_KEYS = ["plan.draft-hash", "plan.draft", "plan.stress", "plan.diff"] as const;
/** Every key the agent may write. */
export const AGENT_KEYS = [...REPORT_KEYS, ...BUY_KEYS, ...PLAN_KEYS] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

/** Subnames under the treasury name. `agent` = the agent's identity; `treasuries` = parent of team names (Phase 22). */
export const TREE_SUBNAMES = ["agent", "treasuries"] as const;

const labelRe = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function assertSimpleName(name: string): void {
  const labels = name.split(".");
  if (labels.length < 2 || labels.some((l) => !labelRe.test(l))) {
    throw new Error(`"${name}": expected lowercase a-z, 0-9, '-' labels (e.g. runwayagent.eth)`);
  }
}

/** DNS wire-format encoding used by ENSv2 setters (`bytes name`): length-prefixed labels, zero terminator. */
export function dnsEncode(name: string): `0x${string}` {
  if (name === "") return "0x00";
  const parts: number[] = [];
  for (const label of name.split(".")) {
    const b = Buffer.from(label, "utf8");
    if (b.length === 0 || b.length > 255) throw new Error(`bad label in ${name}`);
    parts.push(b.length, ...b);
  }
  parts.push(0);
  return `0x${Buffer.from(parts).toString("hex")}`;
}

/** Second-level label of a .eth name ("runwayagent.eth" -> "runwayagent"). */
export function ethLabel(name: string): string {
  assertSimpleName(name);
  const labels = name.split(".");
  if (labels.length !== 2 || labels[1] !== "eth") throw new Error(`${name} is not a second-level .eth name`);
  return labels[0]!;
}

export interface DesiredText {
  name: string;
  key: string;
  value: string;
}

export interface DesiredTree {
  root: string;
  texts: DesiredText[];
  addrs: { name: string; coinType: bigint; address: `0x${string}` }[];
  subnames: string[];
  /** Keys the agent gets per-key ROLE_SET_TEXT for. */
  agentKeys: readonly AgentKey[];
}

/**
 * Records the board writes: the policy (+ policy-hash) on the treasury name, identity of the agent subname,
 * and pointers to the Hedera treasury. The agent's report.* keys are not written here.
 */
export function desiredTree(o: {
  root: string;
  policyRecords: Record<PolicyKey, string>;
  policyHash: string;
  agentEvm: `0x${string}`;
  agentHederaId: string;
  treasuryHederaId: string;
  hederaNetwork: "testnet" | "mainnet";
  url?: string;
}): DesiredTree {
  ethLabel(o.root);
  const agent = `agent.${o.root}`;
  const texts: DesiredText[] = [];
  for (const k of POLICY_KEYS) texts.push({ name: o.root, key: k, value: o.policyRecords[k] });
  texts.push({ name: o.root, key: POLICY_HASH_KEY, value: o.policyHash });
  texts.push({ name: o.root, key: "description", value: "Runway: AI treasury agent with a board-approved, self-executing crisis plan on Hedera. UNAUDITED." });
  texts.push({ name: o.root, key: "hedera.treasury", value: `${o.hederaNetwork}:${o.treasuryHederaId}` });
  if (o.url) texts.push({ name: o.root, key: "url", value: o.url });
  texts.push({ name: agent, key: "description", value: `Runway agent for ${o.root}. May write only: ${AGENT_KEYS.join(", ")}.` });
  texts.push({ name: agent, key: "hedera.account", value: `${o.hederaNetwork}:${o.agentHederaId}` });
  return {
    root: o.root,
    texts,
    addrs: [{ name: agent, coinType: COIN_TYPE_ETH, address: o.agentEvm }],
    subnames: TREE_SUBNAMES.map((s) => `${s}.${o.root}`),
    agentKeys: AGENT_KEYS,
  };
}

export { namehash };

/**
 * Safe MultiSendCallOnly payload: for each call, operation(1 byte, 0 = call) | to(20) | value(32) |
 * dataLength(32) | data, concatenated (safe-global/safe-smart-account MultiSendCallOnly.sol).
 */
export function encodeMultiSend(calls: { to: `0x${string}`; value?: bigint; data: `0x${string}` }[]): `0x${string}` {
  let out = "";
  for (const c of calls) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(c.to)) throw new Error(`bad address ${c.to}`);
    const data = c.data.slice(2);
    if (data.length % 2) throw new Error("odd-length calldata");
    out += "00" + c.to.slice(2).toLowerCase() + (c.value ?? 0n).toString(16).padStart(64, "0") + (data.length / 2).toString(16).padStart(64, "0") + data.toLowerCase();
  }
  return `0x${out}`;
}

/** Canonical MultiSendCallOnly per Safe version (safe-global/safe-deployments, Sepolia chainId 11155111). */
export const SAFE_MULTISEND_CALL_ONLY: Record<string, `0x${string}`> = {
  "1.3.0": "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D",
  "1.4.1": "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
  "1.5.0": "0xA83c336B20401Af773B6219BA5027174338D1836",
};
