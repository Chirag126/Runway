import "server-only";
// Who uses Runway: every wallet plan registered in PlanFactory (Hedera), every free name claimed in RunwayUsers
// (Sepolia) and every DCA configured in DcaVault (Hedera), read from public chain logs and joined by EVM address.
// No keys, no database: the list is rebuilt from events (cached 60 s).
import { MirrorClient } from "@runway/hedera";
import { createPublicClient, decodeEventLog, http, parseAbi, type Address, type Hex } from "viem";
import { hederaIdToEvmAddress } from "@runway/config";
import { webConfig } from "./config";

const FACTORY_EVENTS = parseAbi(["event PlanCreated(address indexed treasury, address indexed plan, bytes32 planHash, uint32 version, address deployer)"]);
const USERS_EVENTS = parseAbi(["event Claimed(address indexed owner, bytes32 indexed node, string label)"]);
const VAULT_EVENTS = parseAbi([
  "event Configured(address indexed user, uint8 direction, uint64 weeklyBudget, uint64 maxPerBuy, uint16 maxSlippageBps)",
  "event Stopped(address indexed user)",
  "event Executed(address indexed user, uint8 direction, uint256 amountIn, uint256 amountOut, uint256 minOut, uint256 priceE8, uint64 week)",
]);
const PLAN_ABI = parseAbi([
  "function active() view returns (bool)",
  "function paused() view returns (bool)",
  "function checks() view returns (uint256)",
  "function nextCheckAt() view returns (uint256)",
  "function lastHeartbeat() view returns (uint256)",
  "function heartbeatTimeoutSec() view returns (uint256)",
  "function budgetTinybar() view returns (uint256)",
  "function budgetRemainingTinybar() view returns (uint256)",
  "function agent() view returns (address)",
]);

export type PlanState = "self-scheduling" | "stalled" | "paused" | "not active" | "unreadable";

export interface UserRow {
  evm: string;
  accountId: string | null;
  name: string | null;
  plan: {
    address: string;
    contractId: string | null;
    createdAt: number;
    state: PlanState;
    checks: number;
    lastHeartbeat: number;
    heartbeatFresh: boolean;
    soldTinybar: string;
    ownAgent: boolean;
  } | null;
  /** every plan this wallet registered, newest first (`plan` is the newest) */
  plans: string[];
  /** HBAR sold by all of this wallet's plans */
  soldTinybar: string;
  dca: { active: boolean; buys: number } | null;
  firstSeen: number;
}

export interface UsersData {
  rows: UserRow[];
  totals: { wallets: number; plans: number; activePlans: number; names: number; ownAgents: number; dca: number; soldTinybar: string };
  asOf: number;
  errors: string[];
}

type MirrorLog = { address: string; data: Hex; topics: Hex[]; timestamp: string; transaction_hash: string };

async function mirrorLogs(m: MirrorClient, contract: string, pages = 5): Promise<MirrorLog[]> {
  const out: MirrorLog[] = [];
  let path: string | null = `/api/v1/contracts/${contract}/results/logs?order=desc&limit=100`;
  for (let i = 0; path && i < pages; i++) {
    const r: { logs: MirrorLog[]; links?: { next: string | null } } | null = await m.get<{ logs: MirrorLog[]; links?: { next: string | null } }>(path).catch(() => null);
    if (!r) break;
    out.push(...r.logs);
    path = r.links?.next ?? null;
  }
  return out;
}

const secs = (ts: string) => Number(ts.split(".")[0]);
let cache: { at: number; data: UsersData } | null = null;

export async function getUsers(): Promise<UsersData> {
  const now = Math.floor(Date.now() / 1000);
  if (cache && now - cache.at < 60) return cache.data;
  const c = webConfig();
  const d = c.deployment;
  const m = new MirrorClient(c.constants.hedera.mirrorUrl);
  const hed = createPublicClient({ transport: http(c.constants.hedera.jsonRpcUrl, { timeout: 15_000 }) });
  const ens = createPublicClient({ transport: http(c.ensRpcUrl, { timeout: 15_000 }) });
  const errors: string[] = [];
  const users = new Map<string, UserRow>();
  const row = (evm: string, at: number): UserRow => {
    const k = evm.toLowerCase();
    let r = users.get(k);
    if (!r) users.set(k, (r = { evm: k, accountId: null, name: null, plan: null, plans: [], soldTinybar: "0", dca: null, firstSeen: at }));
    r.firstSeen = Math.min(r.firstSeen, at);
    return r;
  };
  // the treasury's own plans are not "users"
  const treasuryEvm = d?.treasury?.id ? hederaIdToEvmAddress(d.treasury.id).toLowerCase() : null;

  // 1. wallet plans (newest PlanCreated per wallet wins)
  const factory = d?.plans?.factory?.address;
  if (factory) {
    for (const l of await mirrorLogs(m, factory)) {
      try {
        const ev = decodeEventLog({ abi: FACTORY_EVENTS, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        const a = ev.args as { treasury: Address; plan: Address };
        if (a.treasury.toLowerCase() === treasuryEvm) continue;
        const r = row(a.treasury, secs(l.timestamp));
        if (!r.plans.includes(a.plan)) r.plans.push(a.plan);
        if (!r.plan || r.plan.createdAt < secs(l.timestamp)) {
          r.plan = { address: a.plan, contractId: null, createdAt: secs(l.timestamp), state: "unreadable", checks: 0, lastHeartbeat: 0, heartbeatFresh: false, soldTinybar: "0", ownAgent: false };
        }
      } catch {
        /* not a PlanCreated log */
      }
    }
  } else errors.push("no PlanFactory in deployments");

  // 2. DCA users
  const vault = d?.wallet?.dcaVault?.address;
  if (vault) {
    const logs = await mirrorLogs(m, vault);
    for (const l of [...logs].reverse()) {
      try {
        const ev = decodeEventLog({ abi: VAULT_EVENTS, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        const user = (ev.args as { user: Address }).user;
        const r = row(user, secs(l.timestamp));
        r.dca ??= { active: false, buys: 0 };
        if (ev.eventName === "Configured") r.dca.active = true;
        if (ev.eventName === "Stopped") r.dca.active = false;
        if (ev.eventName === "Executed") r.dca.buys += 1;
      } catch {
        /* other vault events */
      }
    }
  }

  // 3. free names on Sepolia (from the RunwayUsers deploy block)
  const u = d?.wallet?.users;
  if (u?.contract) {
    try {
      const rc = u.tx ? await ens.getTransactionReceipt({ hash: u.tx as Hex }) : null;
      // public RPCs cap getLogs ranges: walk in 5k-block chunks from the deploy block
      const head = await ens.getBlockNumber();
      const logs = [];
      for (let from = rc?.blockNumber ?? head - 50_000n; from <= head; from += 5_000n) {
        const to = from + 4_999n > head ? head : from + 4_999n;
        logs.push(...(await ens.getLogs({ address: u.contract as Address, event: USERS_EVENTS[0], fromBlock: from, toBlock: to })));
      }
      for (const l of logs) {
        const a = l.args as { owner: Address; label: string };
        const r = row(a.owner, users.get(a.owner.toLowerCase())?.firstSeen ?? now);
        r.name = `${a.label}.${u.name}`;
      }
    } catch (e) {
      errors.push(`names unavailable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }

  // 4. live plan state + Hedera account ids (bounded)
  const runwayAgent = (d?.ens?.agent?.address ?? d?.agentIdentity?.erc8004?.owner ?? "").toLowerCase() || null;
  const rows = [...users.values()].sort((a, b) => b.firstSeen - a.firstSeen).slice(0, 100);
  await Promise.all(
    rows.map(async (r) => {
      const acct = await m.get<{ account?: string }>(`/api/v1/accounts/${r.evm}`).catch(() => null);
      r.accountId = acct?.account ?? null;
      if (!r.plan) return;
      const p = r.plan;
      // HBAR sold across every plan of this wallet (older plans may have sold before a newer one replaced them)
      const sold = await Promise.all(
        r.plans.slice(0, 5).map(async (addr) => {
          try {
            const [b, l] = await Promise.all([
              hed.readContract({ address: addr as Address, abi: PLAN_ABI, functionName: "budgetTinybar" } as never) as Promise<bigint>,
              hed.readContract({ address: addr as Address, abi: PLAN_ABI, functionName: "budgetRemainingTinybar" } as never) as Promise<bigint>,
            ]);
            return b > l ? b - l : 0n;
          } catch {
            return 0n;
          }
        }),
      );
      r.soldTinybar = sold.reduce((a, b) => a + b, 0n).toString();
      try {
        const rd = <T,>(fn: string) => hed.readContract({ address: p.address as Address, abi: PLAN_ABI, functionName: fn } as never) as Promise<T>;
        const [active, paused, checks, next, last, timeout, budget, left, agent] = await Promise.all([
          rd<boolean>("active"),
          rd<boolean>("paused"),
          rd<bigint>("checks"),
          rd<bigint>("nextCheckAt"),
          rd<bigint>("lastHeartbeat"),
          rd<bigint>("heartbeatTimeoutSec"),
          rd<bigint>("budgetTinybar"),
          rd<bigint>("budgetRemainingTinybar"),
          rd<Address>("agent"),
        ]);
        p.checks = Number(checks);
        p.lastHeartbeat = Number(last);
        p.heartbeatFresh = Number(last) > 0 && now - Number(last) <= Number(timeout);
        p.soldTinybar = (budget > left ? budget - left : 0n).toString();
        p.ownAgent = runwayAgent ? agent.toLowerCase() !== runwayAgent : false;
        p.state = !active ? "not active" : paused ? "paused" : Number(next) > 0 && now - Number(next) > 600 ? "stalled" : "self-scheduling";
        const info = await m.get<{ contract_id?: string }>(`/api/v1/contracts/${p.address}`).catch(() => null);
        p.contractId = info?.contract_id ?? null;
      } catch {
        p.state = "unreadable";
      }
    }),
  );

  const plans = rows.filter((r) => r.plan);
  const data: UsersData = {
    rows,
    totals: {
      wallets: rows.length,
      plans: plans.reduce((n, r) => n + r.plans.length, 0),
      activePlans: plans.filter((r) => r.plan!.state === "self-scheduling" || r.plan!.state === "stalled").length,
      names: rows.filter((r) => r.name).length,
      ownAgents: plans.filter((r) => r.plan!.ownAgent).length,
      dca: rows.filter((r) => r.dca?.active).length,
      soldTinybar: plans.reduce((s, r) => s + BigInt(r.soldTinybar), 0n).toString(),
    },
    asOf: now,
    errors,
  };
  cache = { at: now, data };
  return data;
}
