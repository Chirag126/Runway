import "server-only";
// "Runway for your wallet" (single-user mode): server-side helpers for /me. Public chain reads plus deploy-calldata
// building; no keys. The user signs every transaction in their own wallet.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hederaIdToEvmAddress } from "@runway/config";
import { planContractArgs, planHash, planSchema, type Plan } from "@runway/core";
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { createPublicClient, encodeDeployData, http, type Abi, type Address, type Hex } from "viem";
import { executionItem, type ExecutionItem } from "../profile";
import { webConfig } from "./config";

const mirror = () => new MirrorClient(webConfig().constants.hedera.mirrorUrl);
const hed = () => createPublicClient({ transport: http(webConfig().constants.hedera.jsonRpcUrl, { timeout: 15_000 }) });
const ensPub = () => createPublicClient({ transport: http(webConfig().ensRpcUrl, { timeout: 15_000 }) });

export function artifact(name: "RunwayPlan" | "PlanFactory" | "DcaVault" | "RunwayUsers"): { abi: Abi; bytecode?: Hex } {
  const c = webConfig();
  if (!c.repoRoot) throw new Error("repository root unknown");
  const p = join(c.repoRoot, "packages", "config", "artifacts", `${name}.json`);
  if (!existsSync(p)) throw new Error(`${name} artifact missing: run pnpm wallet:setup and commit packages/config/artifacts`);
  return JSON.parse(readFileSync(p, "utf8"));
}

/** Addresses the browser needs (all public). */
export function walletConfig() {
  const c = webConfig();
  const d = c.deployment;
  const A = (id: string) => hederaIdToEvmAddress(id);
  return {
    network: c.network,
    hederaChainId: c.constants.hedera.chainId,
    ensChainId: c.constants.ens.chainId,
    ensName: c.ensName,
    usersName: d?.wallet?.users?.name ?? `users.${c.ensName}`,
    runwayUsers: d?.wallet?.users?.contract ?? null,
    dcaVault: d?.wallet?.dcaVault?.address ?? null,
    dcaVaultId: d?.wallet?.dcaVault?.id ?? null,
    planFactory: d?.plans?.factory?.address ?? null,
    stable: { id: c.stable.id, evm: A(c.stable.id), label: c.stable.label },
    hashscan: c.constants.hedera.hashscanUrl,
    mirrorUrl: c.constants.hedera.mirrorUrl,
    ensChainName: c.constants.ens.chainName,
    ready: !!(d?.wallet?.users && d?.wallet?.dcaVault && d?.plans?.factory),
  };
}

export async function accountOf(evm: string): Promise<{ id: string; tinybar: bigint } | null> {
  const a = await mirror().get<{ account: string; balance?: { balance: number } }>(`/api/v1/accounts/${evm}`).catch(() => null);
  return a?.account ? { id: a.account, tinybar: BigInt(a.balance?.balance ?? 0) } : null;
}

/** Deploy calldata for the user's own RunwayPlan (treasury = the user, agent = Runway's agent). */
/** `agent`: the plan's heartbeat agent. Default Runway's agent; a Runway Protect client passes its own agent's address. */
export async function deployData(o: { evm: string; plan: unknown; funding: "allowance" | "escrow"; agent?: string }) {
  const c = webConfig();
  const d = c.deployment;
  const plan: Plan = planSchema.parse(o.plan);
  const acct = await accountOf(o.evm);
  if (!acct) throw new Error(`${o.evm} is not a Hedera account yet (send it some HBAR first)`);
  if (plan.treasury !== acct.id) throw new Error(`plan treasury ${plan.treasury} is not your account ${acct.id}`);
  if (o.agent !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(o.agent)) throw new Error("agent must be an EVM address");
  const agentEvm = o.agent ?? d?.ens?.agent?.address;
  if (!agentEvm) throw new Error("agent address unknown (deployments ens.agent)");
  const pair = (d?.pools?.whbarUsdcV1?.pair ?? "0x0000000000000000000000000000000000000000") as Address;
  const A = (id: string) => hederaIdToEvmAddress(id) as Address;
  const { params, rules, planHash: h } = planContractArgs(plan, {
    treasury: o.evm as Address,
    agent: agentEvm as Address,
    fundingMode: o.funding,
    feed: c.constants.oracle.hbarUsdFeed as Address,
    router: A(c.constants.saucerswap.v1Router),
    whbar: A(c.constants.saucerswap.whbarToken),
    usdc: A(c.stable.id),
    pair,
    checkGasLimit: 5_000_000,
    estCheckCostTinybar: 260_000_000n,
    lowBalanceChecks: 10,
  });
  const art = artifact("RunwayPlan");
  if (!art.bytecode) throw new Error("RunwayPlan artifact has no bytecode");
  const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args: [params, rules] });
  return { data, planHash: h, account: acct.id, budgetTinybar: plan.budgetTinybar, gas: "9000000", agent: agentEvm };
}

export const planHashOf = (plan: unknown) => planHash(planSchema.parse(plan));

const PLAN_VIEW_ABI = [
  ...["active", "paused", "activated"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bool" as const }] })),
  ...["nextCheckAt", "lastHeartbeat", "checks", "gasBalance", "budgetRemainingTinybar", "budgetTinybar", "heartbeatTimeoutSec", "checksFunded", "currentIntervalSec", "escrowTinybar", "fundingMode"].map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [{ type: "uint256" as const }],
  })),
  { type: "function" as const, name: "planHash", stateMutability: "view" as const, inputs: [], outputs: [{ type: "bytes32" as const }] },
  {
    type: "function" as const,
    name: "rules",
    stateMutability: "view" as const,
    inputs: [],
    outputs: [
      {
        type: "tuple[]" as const,
        components: [
          { name: "id", type: "bytes32" },
          { name: "mode", type: "uint8" },
          { name: "triggerBelowE8", type: "uint256" },
          { name: "stopAboveE8", type: "uint256" },
          { name: "trancheBps", type: "uint16" },
          { name: "tranches", type: "uint16" },
          { name: "intervalSec", type: "uint32" },
        ],
      },
    ],
  },
  {
    type: "function" as const,
    name: "limits",
    stateMutability: "view" as const,
    inputs: [],
    outputs: [{ type: "tuple" as const, components: [{ name: "maxPerExecutionTinybar", type: "uint256" }, { name: "dailyCapTinybar", type: "uint256" }, { name: "maxSlippageBps", type: "uint16" }] }],
  },
] as const;

const FACTORY_VIEW_ABI = [
  {
    type: "function",
    name: "latestPlan",
    stateMutability: "view",
    inputs: [{ name: "treasury", type: "address" }],
    outputs: [{ type: "tuple", components: [{ name: "plan", type: "address" }, { name: "planHash", type: "bytes32" }, { name: "version", type: "uint32" }, { name: "registeredAt", type: "uint256" }, { name: "deployer", type: "address" }] }],
  },
] as const;

const VAULT_VIEW_ABI = [
  { type: "function", name: "remainingThisWeek", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "config",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "direction", type: "uint8" },
          { name: "active", type: "bool" },
          { name: "maxSlippageBps", type: "uint16" },
          { name: "weeklyBudget", type: "uint64" },
          { name: "maxPerBuy", type: "uint64" },
          { name: "week", type: "uint64" },
          { name: "spentThisWeek", type: "uint64" },
        ],
      },
    ],
  },
] as const;

const USERS_VIEW_ABI = [
  { type: "function", name: "nodeOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "labelOf", stateMutability: "view", inputs: [{ name: "n", type: "bytes32" }], outputs: [{ type: "string" }] },
  { type: "function", name: "text", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "string" }] },
] as const;

export interface MyRunway {
  evm: string;
  account: { id: string; tinybar: string; stable6: string; stableAssociated: boolean } | null;
  name: { label: string; full: string; node: string; records: Record<string, string> } | null;
  plan: {
    address: string;
    id: string | null;
    planHash: string;
    active: boolean;
    paused: boolean;
    activated: boolean;
    nextCheckAt: number;
    lastHeartbeat: number;
    checks: number;
    checksFunded: string;
    intervalSec: number;
    gasTinybar: string;
    budgetTinybar: string;
    budgetRemainingTinybar: string;
    fundingMode: number;
    rules: { id: string; mode: number; triggerBelowE8: string; stopAboveE8: string; trancheBps: number; tranches: number; intervalSec: number }[];
    limits: { maxPerExecutionTinybar: string; dailyCapTinybar: string; maxSlippageBps: number };
  } | null;
  dca: { direction: number; active: boolean; weeklyBudget: string; maxPerBuy: string; remaining: string; maxSlippageBps: number } | null;
  executions: ExecutionItem[];
}

const ZERO = /^0x0{40}$/i;

export async function myRunway(evm: string): Promise<MyRunway> {
  const c = webConfig();
  const d = c.deployment;
  const out: MyRunway = { evm: evm.toLowerCase(), account: null, name: null, plan: null, dca: null, executions: [] };
  const m = mirror();
  const acct = await accountOf(evm);
  if (acct) {
    const st = await m.isTokenAssociated(acct.id, c.stable.id).catch(() => ({ associated: false, balance: 0n }));
    out.account = { id: acct.id, tinybar: acct.tinybar.toString(), stable6: st.balance.toString(), stableAssociated: st.associated };
  }
  const u = d?.wallet?.users;
  if (u) {
    try {
      const node = (await ensPub().readContract({ address: u.contract as Address, abi: USERS_VIEW_ABI, functionName: "nodeOf", args: [evm as Address] })) as Hex;
      if (!/^0x0{64}$/.test(node)) {
        const label = (await ensPub().readContract({ address: u.contract as Address, abi: USERS_VIEW_ABI, functionName: "labelOf", args: [node] })) as string;
        const keys = ["runway.plan", "runway.plan-hash", "runway.status", "runway.dca"];
        const vals = await Promise.all(keys.map((k) => ensPub().readContract({ address: u.contract as Address, abi: USERS_VIEW_ABI, functionName: "text", args: [node, k] }) as Promise<string>));
        out.name = { label, full: `${label}.${u.name}`, node, records: Object.fromEntries(keys.map((k, i) => [k, vals[i] ?? ""])) };
      }
    } catch {
      /* ENS read failure: shown as no name */
    }
  }
  const factory = d?.plans?.factory?.address;
  if (factory) {
    try {
      const e = (await hed().readContract({ address: factory as Address, abi: FACTORY_VIEW_ABI, functionName: "latestPlan", args: [evm as Address] })) as { plan: Address };
      if (!ZERO.test(e.plan)) {
        const r = (fn: string) => hed().readContract({ address: e.plan, abi: PLAN_VIEW_ABI, functionName: fn } as never) as Promise<unknown>;
        const names = ["active", "paused", "activated", "nextCheckAt", "lastHeartbeat", "checks", "checksFunded", "currentIntervalSec", "gasBalance", "budgetTinybar", "budgetRemainingTinybar", "fundingMode", "planHash", "rules", "limits"];
        const v = await Promise.all(names.map((n) => r(n)));
        const g = (n: string) => v[names.indexOf(n)];
        const info = await m.get<{ contract_id: string }>(`/api/v1/contracts/${e.plan}`).catch(() => null);
        const rules = (g("rules") as { id: string; mode: number; triggerBelowE8: bigint; stopAboveE8: bigint; trancheBps: number; tranches: number; intervalSec: number }[]).map((x) => ({
          id: x.id,
          mode: Number(x.mode),
          triggerBelowE8: x.triggerBelowE8.toString(),
          stopAboveE8: x.stopAboveE8.toString(),
          trancheBps: Number(x.trancheBps),
          tranches: Number(x.tranches),
          intervalSec: Number(x.intervalSec),
        }));
        const lim = g("limits") as { maxPerExecutionTinybar: bigint; dailyCapTinybar: bigint; maxSlippageBps: number };
        out.plan = {
          address: e.plan,
          id: info?.contract_id ?? null,
          planHash: g("planHash") as string,
          active: g("active") as boolean,
          paused: g("paused") as boolean,
          activated: g("activated") as boolean,
          nextCheckAt: Number(g("nextCheckAt")),
          lastHeartbeat: Number(g("lastHeartbeat")),
          checks: Number(g("checks")),
          checksFunded: String(g("checksFunded")),
          intervalSec: Number(g("currentIntervalSec")),
          gasTinybar: String(g("gasBalance")),
          budgetTinybar: String(g("budgetTinybar")),
          budgetRemainingTinybar: String(g("budgetRemainingTinybar")),
          fundingMode: Number(g("fundingMode")),
          rules,
          limits: { maxPerExecutionTinybar: lim.maxPerExecutionTinybar.toString(), dailyCapTinybar: lim.dailyCapTinybar.toString(), maxSlippageBps: Number(lim.maxSlippageBps) },
        };
      }
    } catch {
      /* no plan or unreadable */
    }
  }
  const vault = d?.wallet?.dcaVault?.address;
  if (vault) {
    try {
      const [cfg, rem] = await Promise.all([
        hed().readContract({ address: vault as Address, abi: VAULT_VIEW_ABI, functionName: "config", args: [evm as Address] }) as Promise<{ direction: number; active: boolean; weeklyBudget: bigint; maxPerBuy: bigint; maxSlippageBps: number }>,
        hed().readContract({ address: vault as Address, abi: VAULT_VIEW_ABI, functionName: "remainingThisWeek", args: [evm as Address] }) as Promise<bigint>,
      ]);
      if (cfg.weeklyBudget > 0n) out.dca = { direction: Number(cfg.direction), active: cfg.active, weeklyBudget: cfg.weeklyBudget.toString(), maxPerBuy: cfg.maxPerBuy.toString(), remaining: rem.toString(), maxSlippageBps: Number(cfg.maxSlippageBps) };
    } catch {
      /* vault unreadable */
    }
  }
  // this user's HCS records (tagged with payload.user)
  const me = evm.toLowerCase();
  // Newest first, at most 2 pages of 100 per topic, both topics in parallel (the oldest-first walk took seconds
  // and showed the oldest records, not the latest).
  await Promise.all(
    (["decisions", "plans"] as const).map(async (name) => {
      const id = d?.topics?.[name]?.id;
      if (!id) return;
      let path: string | null = `/api/v1/topics/${id}/messages?order=desc&limit=100`;
      for (let page = 0; path && page < 2; page++) {
        const r: { messages: { sequence_number: number; message: string }[]; links?: { next: string | null } } | null = await m.get<{ messages: { sequence_number: number; message: string }[]; links?: { next: string | null } }>(path).catch(() => null);
        if (!r) break;
        for (const msg of r.messages) {
          const e = decodeMirrorMessage(msg.message);
          if (!e || (e.payload as { user?: string }).user !== me) continue;
          out.executions.push(executionItem(name, id, msg.sequence_number, e.type, e.ts, e.payload));
        }
        path = r.links?.next ?? null;
      }
    }),
  );
  out.executions.sort((a, b) => b.at.localeCompare(a.at));
  return out;
}
