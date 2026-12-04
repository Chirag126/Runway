// Real ports for the agent: Hedera mirror + JSON-RPC relay (plan contract), HCS via the SDK, ENS on Sepolia.
// Only the agent key is used (never a board key). Without AGENT_PRIVATE_KEY every write port is disabled.
import { TopicId, TopicMessageSubmitTransaction, type Client } from "@hiero-ledger/sdk";
import { loadConfig, loadDeployment, type Deployment } from "@runway/config";
import { dnsEncode } from "@runway/core";
import { HEDERA_CHAIN_ID } from "@runway/ens";
import { ensReader, readBoardBinding, viemConsentChecks } from "@runway/ens/client";
import { decodeMirrorMessage, encodeEnvelope, MirrorClient, type HcsEnvelope } from "@runway/hedera";
import { createClient, executeOk, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedera, hederaTestnet, mainnet, sepolia } from "viem/chains";
import type { LoggedMessage } from "./state.js";
import type { Ports } from "./tick.js";

const PLAN_ABI = [
  ...["active", "paused"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bool" as const }] })),
  ...["heartbeatTimeoutSec", "lastHeartbeat"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "uint256" as const }] })),
  { type: "function" as const, name: "heartbeat", stateMutability: "nonpayable" as const, inputs: [], outputs: [] },
] as const;
const SAFE_ABI = [{ type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;
const RESOLVER_ABI = [
  { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
  { type: "function", name: "multicall", stateMutability: "nonpayable", inputs: [{ name: "calls", type: "bytes[]" }], outputs: [{ name: "results", type: "bytes[]" }] },
] as const;

export interface AgentRuntime {
  ports: Ports;
  mode: "active" | "read-only";
  ensName: string;
  network: "testnet" | "mainnet";
  deployment: Deployment;
  close(): void;
}

export function createRuntime(log: (s: string) => void): AgentRuntime {
  const cfg = loadConfig("agent");
  const env = cfg.env as Record<string, string | undefined>;
  const net = cfg.constants;
  const deployment = loadDeployment(cfg.network);
  const agentId = env.AGENT_ID!;
  const ensName = env.ENS_NAME!;
  const ensRpc = cfg.ensRpcUrl ?? net.ens.publicRpcUrl;
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const reader = ensReader({ rpcUrl: ensRpc, universalResolver: net.ens.universalResolverProxy as Address });
  const hederaChain = cfg.network === "testnet" ? hederaTestnet : hedera;
  const ensChain = net.ens.chainName === "sepolia" ? sepolia : mainnet;
  const hed = createPublicClient({ chain: hederaChain, transport: http(net.hedera.jsonRpcUrl, { timeout: 20_000 }) });
  const ensPub = createPublicClient({ chain: ensChain, transport: http(ensRpc, { timeout: 20_000 }) });

  const key = env.AGENT_PRIVATE_KEY ? parseEcdsaPrivateKey(env.AGENT_PRIVATE_KEY) : null;
  const account = key ? privateKeyToAccount(`0x${key.toStringRaw().replace(/^0x/, "")}` as Hex) : null;
  const hedWallet = account ? createWalletClient({ account, chain: hederaChain, transport: http(net.hedera.jsonRpcUrl, { timeout: 30_000 }) }) : null;
  const ensWallet = account ? createWalletClient({ account, chain: ensChain, transport: http(ensRpc, { timeout: 30_000 }) }) : null;
  let sdk: Client | null = null;
  const sdkClient = () => (sdk ??= createClient(cfg.network, agentId, key!));

  const topics: [string, { id: string }][] = Object.entries(deployment.topics ?? {}).flatMap(([k, v]) => (v?.id ? [[k, { id: v.id }] as [string, { id: string }]] : []));
  const planItem = () => deployment.plans?.items?.at(-1) ?? null;

  const ports: Ports = {
    agentId,
    network: cfg.network,
    now: () => Math.floor(Date.now() / 1000),
    log,

    async observe() {
      const nowSec = Math.floor(Date.now() / 1000);
      const pol = await reader.readPolicy(ensName).catch((e: unknown) => ({ ok: false as const, errors: [`ENS unreadable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`] }));
      const policy = pol.ok ? { ok: true as const, hash: pol.hash, heartbeatTimeoutSec: pol.policy.heartbeatTimeoutSec } : { ok: false as const, reason: pol.errors[0] ?? "policy does not verify" };

      let board: { ok: boolean; reason: string } | null = null;
      try {
        const safe = deployment.ens?.safe as Address | undefined;
        if (safe && deployment.treasury) {
          const threshold = Number(await ensPub.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" }));
          const b = await readBoardBinding({
            reader,
            name: ensName,
            nameChainId: BigInt(net.ens.chainId),
            accountChainId: HEDERA_CHAIN_ID[cfg.network],
            checks: viemConsentChecks(net.hedera.jsonRpcUrl),
            mirror,
            treasuryId: deployment.treasury.id,
            expectedThreshold: threshold,
          });
          board = { ok: b.match.ok, reason: b.match.reason };
        }
      } catch {
        board = null;
      }

      const item = planItem();
      let plan: Awaited<ReturnType<Ports["observe"]>>["plan"] = null;
      if (item) {
        const r = <T>(fn: string) => hed.readContract({ address: item.address as Address, abi: PLAN_ABI, functionName: fn as never }) as Promise<T>;
        const [active, paused, hb, last] = await Promise.all([r<boolean>("active"), r<boolean>("paused"), r<bigint>("heartbeatTimeoutSec"), r<bigint>("lastHeartbeat")]);
        plan = { id: item.id, active, paused, heartbeatTimeoutSec: Number(hb), lastHeartbeat: Number(last) };
      }

      const treasury = deployment.treasury ? await mirror.getAccount(deployment.treasury.id).catch(() => null) : null;
      const me = await mirror.getAccount(agentId).catch(() => null);
      return {
        nowSec,
        policy,
        board,
        plan,
        treasuryReadable: !!treasury,
        agentTinybar: me?.balance ? BigInt(me.balance.balance) : null,
        canWrite: !!account,
        planHash: item?.planHash ?? null,
      };
    },

    async readLog(cursor) {
      const out: LoggedMessage[] = [];
      for (const [, t] of topics) {
        for (const m of await mirror.listTopicMessages(t.id, cursor.get(t.id) ?? 0)) {
          const envelope = decodeMirrorMessage(m.message);
          if (envelope) out.push({ topicId: t.id, sequence: m.sequence_number, envelope });
          else if ((cursor.get(t.id) ?? 0) < m.sequence_number) cursor.set(t.id, m.sequence_number); // skip foreign/invalid
        }
      }
      return out;
    },

    async sendHeartbeat(planId) {
      const item = planItem();
      if (!hedWallet || !item || item.id !== planId) throw new Error("cannot send heartbeat: no agent key or unknown plan");
      const tx = await hedWallet.writeContract({ address: item.address as Address, abi: PLAN_ABI, functionName: "heartbeat", args: [], gas: 150_000n } as never);
      const r = await hed.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
      if (r.status !== "success") throw new Error(`heartbeat reverted: ${tx}`);
      return { tx };
    },

    async hcsSubmit(msg: HcsEnvelope) {
      const topic = deployment.topics?.[msg.topic]?.id;
      if (!topic || !key) throw new Error(`cannot log to HCS: ${!topic ? `no ${msg.topic} topic` : "no agent key"}`);
      const r = await executeOk(new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topic)).setMessage(encodeEnvelope(msg)), sdkClient(), `HCS ${msg.type}`);
      return { topicId: topic, sequence: Number(r.receipt.topicSequenceNumber?.toString() ?? 0) };
    },

    readReport: () => reader.text(ensName, "report.status"),

    async writeReport(status, updatedIso) {
      const resolver = deployment.ens?.resolver?.address as Address | undefined;
      if (!ensWallet || !resolver) throw new Error("cannot write ENS report: no agent key or resolver");
      const name = dnsEncode(ensName);
      const calls = [
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [name, "report.status", status] }),
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [name, "report.updated", updatedIso] }),
      ];
      const tx = await ensWallet.writeContract({ address: resolver, abi: RESOLVER_ABI, functionName: "multicall", args: [calls] } as never);
      const r = await ensPub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
      if (r.status !== "success") throw new Error(`ENS report write reverted: ${tx}`);
      return { tx };
    },
  };

  return {
    ports,
    mode: account ? "active" : "read-only",
    ensName,
    network: cfg.network,
    deployment,
    close: () => sdk?.close(),
  };
}
