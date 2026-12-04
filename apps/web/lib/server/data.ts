import "server-only";
// Data layer for runway-web: ENS (Sepolia) + Hedera mirror + Hedera JSON-RPC. Nothing here depends on the
// Runway agent being up: the page renders the board's policy, the treasury and the self-running plan directly
// from the chains. Each loader returns an explicit ok / empty / error state.
import type { Policy } from "@runway/core";
import { HEDERA_CHAIN_ID } from "@runway/ens";
import { ensReader, readBoardBinding, viemConsentChecks, type EnsReader } from "@runway/ens/client";
import { MirrorClient } from "@runway/hedera";
import { createPublicClient, http, type Address } from "viem";
import { cached, empty, failed, ok, withTimeout, type Loaded } from "../result";
import { webConfig } from "./config";

const TTL = 30_000;
const TIMEOUT = 12_000;

let readerMemo: EnsReader | null = null;
function reader(): EnsReader {
  const c = webConfig();
  return (readerMemo ??= ensReader({ rpcUrl: c.ensRpcUrl, universalResolver: c.constants.ens.universalResolverProxy as Address }));
}
const mirror = () => new MirrorClient(webConfig().constants.hedera.mirrorUrl);

async function load<T>(key: string, what: string, fn: () => Promise<Loaded<T>>): Promise<Loaded<T>> {
  try {
    return await cached(key, TTL, () => withTimeout(fn(), TIMEOUT, what));
  } catch (e) {
    return failed(e);
  }
}

export interface PolicyView {
  name: string;
  hash: string;
  policy: Policy;
}
export function getPolicy(): Promise<Loaded<PolicyView>> {
  const c = webConfig();
  return load("policy", "ENS policy", async () => {
    const r = await reader().readPolicy(c.ensName);
    if (!r.ok) {
      const unset = r.errors.every((e) => e.startsWith("missing record"));
      return unset ? empty(`No policy published on ${c.ensName} yet`) : failed(new Error(`Policy does not verify: ${r.errors[0]}`));
    }
    return ok({ name: c.ensName, hash: r.hash, policy: r.policy });
  });
}

export interface TreasuryView {
  id: string;
  hbarTinybar: bigint;
  usdc6: bigint;
  usdcAssociated: boolean;
  /** "USDC" or the disclosed testnet stand-in label */
  stableLabel: string;
  keyDescription: string;
}
export function getTreasury(): Promise<Loaded<TreasuryView>> {
  const c = webConfig();
  return load("treasury", "Hedera mirror", async () => {
    const t = c.deployment?.treasury;
    if (!t) return empty(c.deploymentError ?? "No treasury configured for this network");
    const m = mirror();
    const [acct, usdc] = await Promise.all([m.getAccount(t.id), m.isTokenAssociated(t.id, c.stable.id)]);
    if (!acct) return failed(new Error(`treasury ${t.id} not found on the mirror`));
    const key = await m.getAccountKey(t.id);
    const keyDescription = key?.type === "threshold" ? `${key.threshold}-of-${key.keys.length} board key` : (key?.type ?? "unknown key");
    return ok({ id: t.id, hbarTinybar: BigInt(acct.balance?.balance ?? 0), usdc6: usdc.balance, usdcAssociated: usdc.associated, stableLabel: c.stable.label, keyDescription });
  });
}

export interface BoardView {
  verified: number;
  listed: number;
  matchOk: boolean;
  reason: string;
  threshold: number;
}
const SAFE_ABI = [{ type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;
export function getBoard(): Promise<Loaded<BoardView>> {
  const c = webConfig();
  return load("board", "board consents", async () => {
    const safe = c.deployment?.ens?.safe;
    const treasury = c.deployment?.treasury;
    if (!safe || !treasury) return empty(c.deploymentError ?? "Board Safe or treasury not configured");
    const sep = createPublicClient({ transport: http(c.ensRpcUrl, { timeout: 10_000 }) });
    const threshold = Number(await sep.readContract({ address: safe as Address, abi: SAFE_ABI, functionName: "getThreshold" }));
    const b = await readBoardBinding({
      reader: reader(),
      name: c.ensName,
      nameChainId: BigInt(c.constants.ens.chainId),
      accountChainId: HEDERA_CHAIN_ID[c.network],
      checks: viemConsentChecks(c.constants.hedera.jsonRpcUrl),
      mirror: mirror(),
      treasuryId: treasury.id,
      expectedThreshold: threshold,
    });
    if (!b.listing.length) return empty("No board consents published yet");
    return ok({ verified: b.verified.length, listed: b.listing.length, matchOk: b.match.ok, reason: b.match.reason, threshold });
  });
}

export interface PlanView {
  id: string;
  version: number;
  hash: string;
  active: boolean;
  paused: boolean;
  checks: number;
  nextCheckAt: number;
  lastHeartbeat: number;
  gasTinybar: bigint;
}
const PLAN_ABI = ["active", "paused", "checks", "nextCheckAt", "lastHeartbeat", "gasBalance"].map((name) => ({
  type: "function" as const,
  name,
  stateMutability: "view" as const,
  inputs: [],
  outputs: [{ type: name === "active" || name === "paused" ? ("bool" as const) : ("uint256" as const) }],
}));
export function getPlan(): Promise<Loaded<PlanView>> {
  const c = webConfig();
  return load("plan", "plan contract", async () => {
    const item = c.deployment?.plans?.items?.at(-1);
    if (!item) return empty(c.deploymentError ?? "No crisis plan deployed yet");
    const hed = createPublicClient({ transport: http(c.constants.hedera.jsonRpcUrl, { timeout: 10_000 }) });
    const r = (fn: string) => hed.readContract({ address: item.address as Address, abi: PLAN_ABI, functionName: fn }) as Promise<unknown>;
    const [active, paused, checks, nextCheckAt, lastHeartbeat, gas] = await Promise.all(["active", "paused", "checks", "nextCheckAt", "lastHeartbeat", "gasBalance"].map(r));
    return ok({
      id: item.id,
      version: item.version,
      hash: item.planHash,
      active: active as boolean,
      paused: paused as boolean,
      checks: Number(checks),
      nextCheckAt: Number(nextCheckAt),
      lastHeartbeat: Number(lastHeartbeat),
      gasTinybar: gas as bigint,
    });
  });
}

export interface AgentView {
  status: string;
  updated: string;
  agentName: string;
  agentAddress: string | null;
}
export function getAgentReport(): Promise<Loaded<AgentView>> {
  const c = webConfig();
  return load("agent", "ENS agent report", async () => {
    const rd = reader();
    const agentName = `agent.${c.ensName}`;
    const [status, updated, agentAddress] = await Promise.all([rd.text(c.ensName, "report.status"), rd.text(c.ensName, "report.updated"), rd.addr(agentName)]);
    if (!status) return empty("The agent has not reported yet");
    return ok({ status, updated, agentName, agentAddress });
  });
}
