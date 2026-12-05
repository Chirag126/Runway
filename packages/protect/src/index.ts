// Runway Protect: a heartbeat SDK for any agent that is protected by its own RunwayPlan.
//
// The plan (deployed from runway-web /me with "my own agent", or with pnpm deploy-plan) names the client's agent
// address. While that agent is alive it calls heartbeat(); once the last heartbeat is older than the plan's
// heartbeat timeout, the plan's FALLBACK rules arm and Hedera's schedule service runs them with no agent at all.
// Runway itself never signs for a client: it only reads the plan and writes the client's status to ENS.
//
//   import { protect } from "@runway/protect";
//   const p = protect({ rpcUrl: "https://testnet.hashio.io/api", plan: "0x…", agentKey: process.env.AGENT_KEY! });
//   const stop = p.run({ log: console.log });         // heartbeats at half the plan's timeout, with retries
//   console.log(await p.status());                    // active, paused, heartbeat age, fallback armed, next check
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { nextDelaySec, planStatus, statusLine, type PlanStatus } from "./status.js";

export * from "./status.js";

export const PLAN_ABI = [
  { type: "function", name: "heartbeat", stateMutability: "nonpayable", inputs: [], outputs: [] },
  ...["active", "paused"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bool" as const }] })),
  ...["lastHeartbeat", "heartbeatTimeoutSec", "nextCheckAt", "checksFunded"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "uint256" as const }] })),
  { type: "function", name: "agent", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export interface ProtectOptions {
  rpcUrl: string;
  /** the plan's EVM address */
  plan: Address;
  /** the client's own agent key (hex); the plan's `agent` must be its address */
  agentKey?: Hex | string;
  chainId?: number;
}

export function protect(o: ProtectOptions) {
  const chain = defineChain({ id: o.chainId ?? 296, name: "hedera", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [o.rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http(o.rpcUrl, { timeout: 20_000 }) });
  const account = o.agentKey ? privateKeyToAccount(`0x${String(o.agentKey).replace(/^0x/, "")}` as Hex) : null;
  const wallet = account ? createWalletClient({ account, chain, transport: http(o.rpcUrl, { timeout: 20_000 }) }) : null;
  const read = (fn: string) => pub.readContract({ address: o.plan, abi: PLAN_ABI, functionName: fn } as never) as Promise<unknown>;

  async function status(): Promise<PlanStatus> {
    const [active, paused, agent, lastHeartbeat, heartbeatTimeoutSec, nextCheckAt, checksFunded] = await Promise.all(["active", "paused", "agent", "lastHeartbeat", "heartbeatTimeoutSec", "nextCheckAt", "checksFunded"].map(read));
    return planStatus({ active: active as boolean, paused: paused as boolean, agent: agent as Address, lastHeartbeat: lastHeartbeat as bigint, heartbeatTimeoutSec: heartbeatTimeoutSec as bigint, nextCheckAt: nextCheckAt as bigint, checksFunded: checksFunded as bigint }, Math.floor(Date.now() / 1000));
  }

  async function heartbeat(): Promise<Hex> {
    if (!wallet || !account) throw new Error("heartbeat needs agentKey");
    const s = await status();
    if (s.agent.toLowerCase() !== account.address.toLowerCase()) throw new Error(`this key (${account.address}) is not the plan's agent (${s.agent})`);
    const hash = await wallet.writeContract({ address: o.plan, abi: PLAN_ABI, functionName: "heartbeat", args: [], gas: 150_000n } as never);
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`heartbeat reverted: ${hash}`);
    return hash;
  }

  /** Heartbeat loop. Returns stop(). Never throws: failures are logged and retried with backoff. */
  function run(opts: { log?: (line: string) => void } = {}): () => void {
    const log = opts.log ?? (() => {});
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const loop = async () => {
      if (stopped) return;
      let timeout = 3600;
      try {
        const tx = await heartbeat();
        const s = await status();
        timeout = s.heartbeatTimeoutSec;
        failures = 0;
        log(`heartbeat ${tx} · ${statusLine(s, Math.floor(Date.now() / 1000))}`);
      } catch (e) {
        failures++;
        log(`heartbeat failed (${failures}): ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
      if (!stopped) timer = setTimeout(loop, nextDelaySec(timeout, failures) * 1000);
    };
    void loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  return { status, heartbeat, run, address: account?.address ?? null };
}
