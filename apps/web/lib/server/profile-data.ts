import "server-only";
// Loaders behind /n/[ensName] and the dashboard's newer cards. Same rules as data.ts: chain reads only, each
// returns ok / empty / error, nothing depends on the Runway agent being up.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { APPROVED_HASH_KEY, liveEquality, planHash, planSchema, type Plan } from "@runway/core";
import { ensReader } from "@runway/ens/client";
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { createPublicClient, http, type Address } from "viem";
import { EXECUTION_TYPES, executionItem, type ExecutionItem } from "../profile";
import { cached, empty, failed, ok, withTimeout, type Loaded } from "../result";
import { webConfig } from "./config";
import { getPolicy } from "./data";
import { computeRunway, gatewayRunway, type ComputedRunway } from "./live";

const TIMEOUT = 20_000;
async function load<T>(key: string, ttl: number, what: string, fn: () => Promise<Loaded<T>>): Promise<Loaded<T>> {
  try {
    return await (ttl > 0 ? cached(key, ttl, () => withTimeout(fn(), TIMEOUT, what)) : withTimeout(fn(), TIMEOUT, what));
  } catch (e) {
    return failed(e);
  }
}
const mirror = () => new MirrorClient(webConfig().constants.hedera.mirrorUrl);

/** The runway recomputed here from the chains. `fresh` skips every cache (the profile's independent check). */
export function getComputedRunway(fresh: boolean): Promise<Loaded<ComputedRunway>> {
  return load("runway-shared", fresh ? 0 : 20_000, "runway recomputation", async () => {
    const p = await getPolicy();
    if (p.state !== "ok") return p.state === "empty" ? empty(p.reason) : failed(new Error(p.error));
    return ok(fresh ? await computeRunway(p.data.policy) : await gatewayRunway(p.data.policy, p.data.hash));
  });
}

export const LIVE_KEYS = ["runway", "runway.stressed", "runway.target", "runway.inputs", "runway.asof", "runway.status", "runway.updated"] as const;
export interface CcipView {
  name: string;
  resolver: string;
  gateway: string;
  signer: string;
  records: Record<(typeof LIVE_KEYS)[number], string>;
}
/** live.<name> resolved through the ENS Universal Resolver: OffchainLookup -> gateway -> resolveWithProof on Sepolia. */
export function getCcip(): Promise<Loaded<CcipView>> {
  const c = webConfig();
  return load("ccip", 15_000, "CCIP-Read (live name)", async () => {
    const r = c.deployment?.ens?.offchainResolver;
    if (!r) return empty("No CCIP-Read resolver deployed yet (pnpm ens:live)");
    const rd = ensReader({ rpcUrl: c.ensRpcUrl, universalResolver: c.constants.ens.universalResolverProxy as Address });
    const values = await Promise.all(LIVE_KEYS.map((k) => rd.text(r.name, k).catch(() => "")));
    const records = Object.fromEntries(LIVE_KEYS.map((k, i) => [k, values[i] ?? ""])) as CcipView["records"];
    return ok({ name: r.name, resolver: r.address, gateway: r.urls[0] ?? "", signer: r.signer, records });
  });
}

const PLAN_ABI = [
  ...["planHash"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bytes32" as const }] })),
  ...["checksFunded", "currentIntervalSec", "gasBalance", "estCheckCostTinybar", "budgetRemainingTinybar"].map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [{ type: "uint256" as const }],
  })),
];

export interface PlanDetail {
  id: string;
  address: string;
  version: number;
  deployTx: string;
  registerTx: string | null;
  file: Plan | null;
  fileError: string | null;
  /** planHash(file) recomputed here */
  fileHash: string | null;
  /** RunwayPlan.planHash() read live from Hedera */
  contractHash: string;
  /** ENS plan.approved-hash read live from Sepolia */
  approvedHash: string;
  equal: boolean;
  checksFunded: bigint;
  intervalSec: bigint;
  gasTinybar: bigint;
  estCheckCostTinybar: bigint;
  budgetRemainingTinybar: bigint;
}

export function getPlanDetail(): Promise<Loaded<PlanDetail>> {
  const c = webConfig();
  return load("plan-detail", 30_000, "plan hash check", async () => {
    const item = c.deployment?.plans?.items?.at(-1);
    if (!item) return empty(c.deploymentError ?? "No crisis plan deployed yet");
    const hed = createPublicClient({ transport: http(c.constants.hedera.jsonRpcUrl, { timeout: 10_000 }) });
    const read = (fn: string) => hed.readContract({ address: item.address as Address, abi: PLAN_ABI, functionName: fn }) as Promise<unknown>;
    const rd = ensReader({ rpcUrl: c.ensRpcUrl, universalResolver: c.constants.ens.universalResolverProxy as Address });
    const [onHash, funded, interval, gas, est, budget, approved] = await Promise.all([
      read("planHash"),
      read("checksFunded"),
      read("currentIntervalSec"),
      read("gasBalance"),
      read("estCheckCostTinybar"),
      read("budgetRemainingTinybar"),
      rd.text(c.ensName, APPROVED_HASH_KEY).catch(() => ""),
    ]);
    let file: Plan | null = null;
    let fileHash: string | null = null;
    let fileError: string | null = null;
    try {
      if (!c.repoRoot) throw new Error("repository root unknown");
      const raw = JSON.parse(readFileSync(resolve(c.repoRoot, item.planFile), "utf8"));
      file = planSchema.parse(raw);
      fileHash = planHash(raw);
    } catch (e) {
      fileError = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    }
    const eq = liveEquality(approved || null, onHash as string);
    return ok({
      id: item.id,
      address: item.address,
      version: item.version,
      deployTx: item.tx,
      registerTx: item.registerTx ?? null,
      file,
      fileError,
      fileHash,
      contractHash: eq.contract,
      approvedHash: eq.ens,
      equal: eq.equal && (fileHash === null || fileHash.toLowerCase() === eq.contract.toLowerCase()),
      checksFunded: funded as bigint,
      intervalSec: interval as bigint,
      gasTinybar: gas as bigint,
      estCheckCostTinybar: est as bigint,
      budgetRemainingTinybar: budget as bigint,
    });
  });
}

/** Executions logged by the agent and the board scripts on HCS (decisions + plans topics), newest first. */
export function getExecutions(): Promise<Loaded<ExecutionItem[]>> {
  const c = webConfig();
  return load("executions", 30_000, "HCS executions", async () => {
    const topics = c.deployment?.topics;
    if (!topics?.decisions?.id && !topics?.plans?.id) return empty("No HCS topics configured");
    const m = mirror();
    const out: ExecutionItem[] = [];
    for (const name of ["decisions", "plans"] as const) {
      const id = topics[name]?.id;
      if (!id) continue;
      for (const msg of await m.listTopicMessages(id, 0, 10)) {
        const e = decodeMirrorMessage(msg.message);
        if (!e || !(EXECUTION_TYPES as readonly string[]).includes(e.type)) continue;
        out.push(executionItem(name, id, msg.sequence_number, e.type, e.ts, e.payload));
      }
    }
    // a scheduled swap executes when the last board signature lands: show its state from the mirror
    for (const x of out) {
      const sched = x.type === "swap-scheduled" ? x.refs.find((r) => r.kind === "schedule") : undefined;
      if (!sched) continue;
      const s = await m.get<{ executed_timestamp: string | null; deleted: boolean }>(`/api/v1/schedules/${sched.id}`).catch(() => null);
      if (s) x.summary += s.executed_timestamp ? " · executed by the board" : s.deleted ? " · deleted" : " · awaiting board signatures";
    }
    out.sort((a, b) => b.at.localeCompare(a.at));
    return out.length ? ok(out) : empty("No executions logged yet");
  });
}
