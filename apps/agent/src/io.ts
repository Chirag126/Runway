// Real ports for the agent: Hedera mirror + JSON-RPC relay (plan contract), HCS via the SDK, ENS on Sepolia.
// Only the agent key is used (never a board key). Without AGENT_PRIVATE_KEY every write port is disabled.
import { ContractExecuteTransaction, ContractId, Hbar, AccountId, ScheduleCreateTransaction, Timestamp, TopicId, TopicMessageSubmitTransaction, type Client } from "@hiero-ledger/sdk";
import { hederaIdToEvmAddress, loadConfig, loadDeployment, stableToken, type Deployment } from "@runway/config";
import { dnsEncode, keccak256 } from "@runway/core";
import { jsonRpcEthCall, v1GetPair, v1GetReserves, type Hex as DexHex } from "@runway/dex";
import { HEDERA_CHAIN_ID } from "@runway/ens";
import { ensReader, readBoardBinding, viemConsentChecks } from "@runway/ens/client";
import { decodeMirrorMessage, encodeEnvelope, MirrorClient, type HcsEnvelope } from "@runway/hedera";
import { createClient, executeOk, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedera, hederaTestnet, mainnet, sepolia } from "viem/chains";
import type { MirrorTx } from "./engine/burn.js";
import { BURN_WINDOW_SEC } from "./engine/burn.js";
import type { TreasuryObservation } from "./engine/cycle.js";
import { DEFAULT_GEMINI_MODEL, geminiJson, geminiProposer } from "./engine/gemini.js";
import { anthropicJson, anthropicProposer, DEFAULT_LLM_MODEL, llmProvider } from "./engine/llm.js";
import { DEFAULT_NVIDIA_MODEL, nvidiaJson, nvidiaProposer } from "./engine/nvidia.js";
import type { JsonCaller } from "./engine/structured.js";
import type { FeedReading } from "./engine/price.js";
import type { LoggedMessage } from "./state.js";
import { probeOffer, x402Buyer } from "./x402.js";
import type { Ports, WalletUser } from "./tick.js";

const PLAN_ABI = [
  ...["active", "paused"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bool" as const }] })),
  ...["heartbeatTimeoutSec", "lastHeartbeat", "checksFunded"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "uint256" as const }] })),
  { type: "function" as const, name: "heartbeat", stateMutability: "nonpayable" as const, inputs: [], outputs: [] },
  { type: "function" as const, name: "check", stateMutability: "nonpayable" as const, inputs: [], outputs: [] },
  { type: "function" as const, name: "nextCheckAt", stateMutability: "view" as const, inputs: [], outputs: [{ type: "uint256" as const }] },
] as const;
const USER_PLAN_ABI = [
  ...["active", "paused"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "bool" as const }] })),
  ...["heartbeatTimeoutSec", "lastHeartbeat", "checksFunded"].map((name) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: [], outputs: [{ type: "uint256" as const }] })),
  { type: "function" as const, name: "agent", stateMutability: "view" as const, inputs: [], outputs: [{ type: "address" as const }] },
] as const;
const DCA_VAULT_ABI = [
  { type: "function", name: "users", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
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
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "user", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "out", type: "uint256" }] },
] as const;
const RUNWAY_USERS_ABI = [
  { type: "function", name: "nodeOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "text", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "string" }] },
  { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
] as const;
/** keccak256("PlanCreated(address,address,bytes32,uint32,address)"), computed once at startup with @runway/core. */
const PLAN_CREATED = keccak256("PlanCreated(address,address,bytes32,uint32,address)");
const FEED_ABI = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "roundId", type: "uint80" }, { name: "answer", type: "int256" }, { name: "startedAt", type: "uint256" }, { name: "updatedAt", type: "uint256" }, { name: "answeredInRound", type: "uint80" }],
  },
] as const;
const SWAP_GUARD_ABI = [
  { type: "function", name: "maxPerSwapTinybar", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "swapFromAllowance",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }, { name: "routerArg", type: "address" }, { name: "token", type: "address" }, { name: "recipient", type: "address" }],
    outputs: [{ name: "out", type: "uint256" }],
  },
  {
    type: "event",
    name: "Swapped",
    inputs: [
      { name: "amountInTinybar", type: "uint256", indexed: false },
      { name: "amountOutUsdc6", type: "uint256", indexed: false },
      { name: "minOutUsdc6", type: "uint256", indexed: false },
      { name: "priceE8", type: "uint256", indexed: false },
      { name: "fromAllowance", type: "bool", indexed: false },
    ],
  },
] as const;
const BOARD_SWAP_ABI = [
  { type: "function", name: "maxPerSwapTinybar", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "swapHbarForUsdc",
    stateMutability: "payable",
    inputs: [{ name: "ref", type: "bytes32" }, { name: "minOutFloor", type: "uint256" }, { name: "notAfter", type: "uint256" }],
    outputs: [{ name: "out", type: "uint256" }],
  },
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
  /** "gemini:<model>", "anthropic:<model>" or "off" */
  llm: string;
  /** structured-JSON LLM call (planner), null when the LLM is off */
  llmJson: JsonCaller | null;
  readPolicy(): ReturnType<ReturnType<typeof ensReader>["readPolicy"]>;
  readText(key: string): Promise<string>;
  /** set several text records on the treasury name in one resolver multicall (agent key; per-key roles) */
  writeTexts(records: { key: string; value: string }[]): Promise<{ tx: string }>;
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

  // ---- decision engine inputs (all read-only and free: mirror REST + relay eth_call)
  const ethCall = jsonRpcEthCall(net.hedera.jsonRpcUrl);
  const A = (id: string) => hederaIdToEvmAddress(id) as DexHex;
  // USDC, or on testnet the recorded stand-in (rtUSD) when no testnet USDC was available (see stableToken).
  const usdcId = stableToken(cfg, deployment).id;

  async function readFeed(): Promise<FeedReading | null> {
    const feed = net.oracle.hbarUsdFeed as Address | null;
    if (!feed) return null;
    try {
      const [decimals, round] = await Promise.all([
        hed.readContract({ address: feed, abi: FEED_ABI, functionName: "decimals" }),
        hed.readContract({ address: feed, abi: FEED_ABI, functionName: "latestRoundData" }),
      ]);
      const [roundId, answer, , updatedAt] = round;
      const d = Number(decimals);
      const answerE8 = d === 8 ? answer : d > 8 ? answer / 10n ** BigInt(d - 8) : answer * 10n ** BigInt(8 - d);
      return { answerE8, roundId, updatedAt: Number(updatedAt) };
    } catch {
      return null;
    }
  }

  async function readPool() {
    const whbar = A(net.saucerswap.whbarToken);
    const pair = await v1GetPair(ethCall, A(net.saucerswap.v1Factory), whbar, A(usdcId));
    if (!pair) return null;
    const r = await v1GetReserves(ethCall, pair, whbar);
    return r.reserveIn > 0n && r.reserveOut > 0n ? { reserveTinybar: r.reserveIn, reserveUsd6: r.reserveOut } : null;
  }

  async function readTreasuryTxs(treasuryId: string, nowSec: number): Promise<{ txs: MirrorTx[]; complete: boolean }> {
    const txs: MirrorTx[] = [];
    let path: string | null = `/api/v1/transactions?account.id=${treasuryId}&timestamp=gte:${nowSec - BURN_WINDOW_SEC}&order=desc&limit=100`;
    for (let page = 0; path && page < 20; page++) {
      const r: { transactions: MirrorTx[]; links?: { next: string | null } } | null = await mirror.get(path);
      if (!r) break;
      txs.push(...r.transactions);
      path = r.links?.next ?? null;
    }
    return { txs, complete: path === null };
  }

  // LLM_PROVIDER (gemini | anthropic | nvidia) says which API LLM_API_KEY belongs to; unset, it is detected from the
  // key (Google AI Studio "AIza…", NVIDIA "nvapi-…"). LLM_MODEL overrides the provider's default model.
  const provider = env.LLM_API_KEY ? ((env.LLM_PROVIDER as "gemini" | "anthropic" | "nvidia" | undefined) ?? llmProvider(env.LLM_API_KEY)) : null;
  const llmModel = env.LLM_MODEL ?? (provider === "gemini" ? DEFAULT_GEMINI_MODEL : provider === "nvidia" ? DEFAULT_NVIDIA_MODEL : DEFAULT_LLM_MODEL);
  const propose = !env.LLM_API_KEY
    ? null
    : provider === "gemini"
      ? geminiProposer({ apiKey: env.LLM_API_KEY, model: llmModel })
      : provider === "nvidia"
        ? nvidiaProposer({ apiKey: env.LLM_API_KEY, model: llmModel })
        : anthropicProposer({ apiKey: env.LLM_API_KEY, model: llmModel });
  const treasuryId = deployment.treasury?.id ?? null;

  // ---- execution paths (Phase 14) ----
  const guards = deployment.guards;
  async function readAllowanceRemaining(owner: string, spender: string): Promise<bigint> {
    const r = await mirror.get<{ allowances?: { spender: string; amount: number }[] } | { spender: string; amount: number }[]>(
      `/api/v1/accounts/${owner}/allowances/crypto?spender.id=${spender}`,
    );
    const list = Array.isArray(r) ? r : (r?.allowances ?? []);
    return BigInt(list.find((a) => a.spender === spender)?.amount ?? 0);
  }
  const execution: Ports["execution"] = treasuryId && guards?.swapGuard
    ? {
        async limits() {
          const sg = guards.swapGuard!;
          const [cap, remaining, boardCap] = await Promise.all([
            hed.readContract({ address: sg.address as Address, abi: SWAP_GUARD_ABI, functionName: "maxPerSwapTinybar" }),
            readAllowanceRemaining(treasuryId, sg.id),
            guards.boardSwap ? hed.readContract({ address: guards.boardSwap.address as Address, abi: BOARD_SWAP_ABI, functionName: "maxPerSwapTinybar" }) : Promise.resolve(null),
          ]);
          return { swapGuard: guards.allowance?.outcome === "direct", allowanceCapTinybar: cap, allowanceRemainingTinybar: remaining, boardSwapCapTinybar: boardCap };
        },
        async swapAllowance(amountTinybar) {
          if (!hedWallet) throw new Error("no agent key");
          const tx = await hedWallet.writeContract({
            address: guards.swapGuard!.address as Address,
            abi: SWAP_GUARD_ABI,
            functionName: "swapFromAllowance",
            args: [amountTinybar, A(net.saucerswap.v1Router), A(usdcId), A(treasuryId)],
            gas: 1_500_000n,
          } as never);
          const r = await hed.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
          if (r.status !== "success") throw new Error(`swapFromAllowance reverted: ${tx}`);
          let outUsd6: bigint | null = null;
          for (const l of r.logs) {
            try {
              const ev = decodeEventLog({ abi: SWAP_GUARD_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
              if (ev.eventName === "Swapped") outUsd6 = (ev.args as unknown as { amountOutUsdc6: bigint }).amountOutUsdc6;
            } catch {
              /* other logs */
            }
          }
          return { tx, outUsd6 };
        },
        async createSchedule(a) {
          if (!key) throw new Error("no agent key");
          if (!guards.boardSwap) throw new Error("BoardSwap not deployed");
          const data = encodeFunctionData({ abi: BOARD_SWAP_ABI, functionName: "swapHbarForUsdc", args: [a.ref as Hex, 0n, BigInt(a.notAfter)] });
          const inner = new ContractExecuteTransaction()
            .setContractId(ContractId.fromString(guards.boardSwap.id))
            .setGas(1_000_000)
            .setPayableAmount(Hbar.fromTinybars(a.amountTinybar.toString()))
            .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
          // The agent creates and pays for the schedule; the treasury pays for (and funds) the swap once the
          // board's threshold has signed. The agent key is not part of the treasury key, so it cannot execute it.
          const create = new ScheduleCreateTransaction()
            .setScheduledTransaction(inner)
            .setPayerAccountId(AccountId.fromString(treasuryId))
            .setScheduleMemo(a.memo.slice(0, 100))
            .setExpirationTime(Timestamp.fromDate(new Date(a.notAfter * 1000)))
            .setWaitForExpiry(false);
          const r = await executeOk(create, sdkClient(), "ScheduleCreate swap");
          const id = r.receipt.scheduleId?.toString();
          if (!id) throw new Error("ScheduleCreate receipt has no schedule id");
          return { scheduleId: id, tx: r.txId };
        },
      }
    : undefined;

  // ---- data purchases (Phase 15; competing sellers + news in Phase 20a): only with a seller and a signing key ----
  const sellerUrl = env.DATA_SELLER_URL;
  const caip2 = net.hedera.caip2;
  const rawKey = key ? key.toStringRaw().replace(/^0x/, "") : "";
  const sellerPort = (url: string) => ({ url, offer: () => probeOffer(url, caip2), buy: x402Buyer({ accountId: agentId, rawPrivateKeyHex: rawKey, network: caip2, url }) });
  async function writeText(k: string, value: string) {
    const resolver = deployment.ens?.resolver?.address as Address | undefined;
    if (!ensWallet || !resolver) throw new Error(`cannot write ENS ${k}: no agent key or resolver`);
    const tx = await ensWallet.writeContract({ address: resolver, abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(ensName), k, value] } as never);
    const r = await ensPub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`ENS ${k} write reverted: ${tx}`);
    return { tx };
  }
  const data: Ports["data"] =
    sellerUrl && key
      ? {
          sellerUrl,
          network: caip2,
          offer: () => probeOffer(sellerUrl, caip2),
          buy: x402Buyer({ accountId: agentId, rawPrivateKeyHex: rawKey, network: caip2, url: sellerUrl }),
          readDemand: () => reader.text(ensName, "buy.hbar-volatility"),
          writeDemand: (value) => writeText("buy.hbar-volatility", value),
          ...(env.DATA_SELLER_B_URL ? { competitors: [sellerPort(env.DATA_SELLER_B_URL)] } : {}),
          ...(env.DATA_NEWS_URL ? { news: sellerPort(env.DATA_NEWS_URL) } : {}),
          readText: (k) => reader.text(ensName, k),
          writeText,
        }
      : undefined;

  // ---- "Runway for your wallet" (Phase 20b): personal plans (PlanFactory logs) and the shared DCA vault ----
  const walletDep = deployment.wallet;
  const factoryAddr = deployment.plans?.factory?.address;
  const boardTreasuryEvm = deployment.treasury ? hederaIdToEvmAddress(deployment.treasury.id).toLowerCase() : "";
  const idCache = new Map<string, string | null>();
  async function idOf(kind: "accounts" | "contracts", evm: string): Promise<string | null> {
    const k = `${kind}:${evm.toLowerCase()}`;
    if (idCache.has(k)) return idCache.get(k)!;
    const r = await mirror.get<{ account?: string; contract_id?: string }>(`/api/v1/${kind}/${evm}`).catch(() => null);
    const id = r ? (r.account ?? r.contract_id ?? null) : null;
    if (id) idCache.set(k, id);
    return id;
  }
  async function hasUserName(evm: string): Promise<boolean> {
    const u = walletDep?.users;
    if (!u) return false;
    const node = (await ensPub.readContract({ address: u.contract as Address, abi: RUNWAY_USERS_ABI, functionName: "nodeOf", args: [evm as Address] }).catch(() => null)) as string | null;
    return !!node && !/^0x0{64}$/.test(node);
  }
  const wallet: Ports["wallet"] =
    account && (walletDep?.dcaVault || factoryAddr)
      ? {
          async users() {
            const out = new Map<string, WalletUser>();
            const get = (evm: string) => {
              const k = evm.toLowerCase();
              if (!out.has(k)) out.set(k, { evm: k, accountId: null, dca: null, plan: null });
              return out.get(k)!;
            };
            if (walletDep?.dcaVault) {
              const v = walletDep.dcaVault.address as Address;
              const list = ((await hed.readContract({ address: v, abi: DCA_VAULT_ABI, functionName: "users" })) as Address[]).slice(0, 50);
              for (const evm of list) {
                const [c, rem] = await Promise.all([
                  hed.readContract({ address: v, abi: DCA_VAULT_ABI, functionName: "config", args: [evm] }) as Promise<{ direction: number; active: boolean; weeklyBudget: bigint; maxPerBuy: bigint }>,
                  hed.readContract({ address: v, abi: DCA_VAULT_ABI, functionName: "remainingThisWeek", args: [evm] }) as Promise<bigint>,
                ]);
                get(evm).dca = { direction: c.direction === 1 ? 1 : 0, weeklyBudget: BigInt(c.weeklyBudget), maxPerBuy: BigInt(c.maxPerBuy), remaining: rem, active: c.active };
              }
            }
            if (factoryAddr) {
              // No topic0 filter: the mirror node rejects topic filters without a timestamp range (HTTP 400), which
              // silently returned no user plans, so personal plans were never heartbeated. Filter in code instead.
              const logs: { topics: string[] }[] = [];
              let path: string | null = `/api/v1/contracts/${factoryAddr}/results/logs?order=desc&limit=100`;
              for (let page = 0; path && page < 3; page++) {
                const r: { logs: { topics: string[] }[]; links?: { next: string | null } } | null = await mirror.get<{ logs: { topics: string[] }[]; links?: { next: string | null } }>(path).catch(() => null);
                if (!r) throw new Error("PlanFactory logs unreadable from the mirror node");
                logs.push(...r.logs.filter((l) => (l.topics[0] ?? "").toLowerCase() === PLAN_CREATED.toLowerCase()));
                path = r.links?.next ?? null;
              }
              for (const l of logs) {
                const treasury = `0x${(l.topics[1] ?? "").slice(26)}`.toLowerCase();
                const planAddr = `0x${(l.topics[2] ?? "").slice(26)}` as Address;
                if (treasury === boardTreasuryEvm || out.get(treasury)?.plan) continue;
                const read = (fn: string) => hed.readContract({ address: planAddr, abi: USER_PLAN_ABI, functionName: fn } as never) as Promise<unknown>;
                const ag = ((await read("agent").catch(() => "")) as string).toLowerCase();
                const mine = ag === account.address.toLowerCase();
                // someone else's agent: a Runway Protect client, served only if they hold a users.<root> name
                if (!mine && !(await hasUserName(treasury))) continue;
                const [active, paused, hb, last, funded] = await Promise.all([read("active"), read("paused"), read("heartbeatTimeoutSec"), read("lastHeartbeat"), read("checksFunded").catch(() => 0n)]);
                const id = (await idOf("contracts", planAddr)) ?? planAddr;
                get(treasury).plan = { id, address: planAddr, active: active as boolean, paused: paused as boolean, heartbeatTimeoutSec: Number(hb), lastHeartbeat: Number(last), checksFunded: Number(funded) };
                if (!mine) get(treasury).client = true;
                if (out.size >= 50) break;
              }
            }
            for (const u of out.values()) u.accountId = await idOf("accounts", u.evm);
            return [...out.values()];
          },
          async executeDca(evm, amount) {
            if (!hedWallet || !walletDep?.dcaVault) throw new Error("no agent key or DCA vault");
            const tx = await hedWallet.writeContract({ address: walletDep.dcaVault.address as Address, abi: DCA_VAULT_ABI, functionName: "execute", args: [evm as Address, amount], gas: 1_500_000n } as never);
            const r = await hed.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
            if (r.status !== "success") throw new Error(`DCA execute reverted: ${tx}`);
            return { tx };
          },
          async heartbeatPlan(address) {
            if (!hedWallet) throw new Error("no agent key");
            const tx = await hedWallet.writeContract({ address: address as Address, abi: PLAN_ABI, functionName: "heartbeat", args: [], gas: 150_000n } as never);
            const r = await hed.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
            if (r.status !== "success") throw new Error(`user plan heartbeat reverted: ${tx}`);
            return { tx };
          },
          async writeStatus(evm, status) {
            const u = walletDep?.users;
            if (!u || !ensWallet) return null;
            const node = (await ensPub.readContract({ address: u.contract as Address, abi: RUNWAY_USERS_ABI, functionName: "nodeOf", args: [evm as Address] })) as Hex;
            if (/^0x0{64}$/.test(node)) return null;
            const cur = (await ensPub.readContract({ address: u.contract as Address, abi: RUNWAY_USERS_ABI, functionName: "text", args: [node, "runway.status"] })) as string;
            if (cur === status) return null;
            const tx = await ensWallet.writeContract({ address: u.contract as Address, abi: RUNWAY_USERS_ABI, functionName: "setText", args: [node, "runway.status", status] } as never);
            const r = await ensPub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
            if (r.status !== "success") throw new Error(`runway.status write reverted: ${tx}`);
            return { tx };
          },
        }
      : undefined;

  const ports: Ports = {
    agentId,
    network: cfg.network,
    now: () => Math.floor(Date.now() / 1000),
    log,

    async observe() {
      const nowSec = Math.floor(Date.now() / 1000);
      const pol = await reader.readPolicy(ensName).catch((e: unknown) => ({ ok: false as const, errors: [`ENS unreadable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`] }));
      const policy = pol.ok ? { ok: true as const, hash: pol.hash, heartbeatTimeoutSec: pol.policy.heartbeatTimeoutSec, policy: pol.policy } : { ok: false as const, reason: pol.errors[0] ?? "policy does not verify" };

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
        const [active, paused, hb, last, next, funded] = await Promise.all([
          r<boolean>("active"),
          r<boolean>("paused"),
          r<bigint>("heartbeatTimeoutSec"),
          r<bigint>("lastHeartbeat"),
          r<bigint>("nextCheckAt").catch(() => undefined),
          r<bigint>("checksFunded").catch(() => undefined),
        ]);
        plan = {
          id: item.id,
          address: item.address,
          active,
          paused,
          heartbeatTimeoutSec: Number(hb),
          lastHeartbeat: Number(last),
          nextCheckAt: next === undefined ? undefined : Number(next),
          checksFunded: funded === undefined ? undefined : Number(funded),
        };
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

    async rearmPlan(address) {
      if (!hedWallet) throw new Error("cannot re-arm: no agent key");
      // check() books the next HSS schedule; same limit as `pnpm plan arm` (covers a check that also swaps).
      const tx = await hedWallet.writeContract({ address: address as Address, abi: PLAN_ABI, functionName: "check", args: [], gas: 4_000_000n } as never);
      const r = await hed.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
      if (r.status !== "success") throw new Error(`check() reverted: ${tx}`);
      return { tx };
    },

    async hcsSubmit(msg: HcsEnvelope) {
      const topic = deployment.topics?.[msg.topic]?.id;
      if (!topic || !key) throw new Error(`cannot log to HCS: ${!topic ? `no ${msg.topic} topic` : "no agent key"}`);
      const r = await executeOk(new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topic)).setMessage(encodeEnvelope(msg)), sdkClient(), `HCS ${msg.type}`);
      return { topicId: topic, sequence: Number(r.receipt.topicSequenceNumber?.toString() ?? 0) };
    },

    readReport: () => reader.text(ensName, "report.status"),

    ...(execution ? { execution } : {}),
    ...(data ? { data } : {}),
    ...(wallet ? { wallet } : {}),
    ...(treasuryId
      ? {
          decisions: {
            treasuryId,
            periodSec: Math.max(300, Number(process.env.AGENT_DECISION_SEC ?? 3600)),
            propose,
            async observeTreasury(): Promise<TreasuryObservation> {
              const nowSec = Math.floor(Date.now() / 1000);
              const [acct, usdc, feed, pool, txs] = await Promise.all([
                mirror.getAccount(treasuryId),
                mirror.isTokenAssociated(treasuryId, usdcId),
                readFeed(),
                readPool().catch(() => null), // unreadable pool = no liquidity: swaps are refused
                readTreasuryTxs(treasuryId, nowSec).catch(() => ({ txs: [] as MirrorTx[], complete: false })),
              ]);
              if (!acct?.balance) throw new Error(`treasury ${treasuryId} not readable on the mirror`);
              return {
                treasuryId,
                usdcTokenId: usdcId,
                holdings: { tinybar: BigInt(acct.balance.balance), usd6: usdc.balance },
                feed,
                pool,
                txs: txs.txs,
                txsComplete: txs.complete,
                guard: { maxAgeSec: net.oracle.maxAgeSec, maxMoveBps: net.oracle.maxMoveBps, recoveryReads: net.oracle.recoveryReads, dexBandBps: net.oracle.dexBandBps },
              };
            },
          },
        }
      : {}),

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
    llm: provider ? `${provider}:${llmModel}` : "off",
    llmJson: !env.LLM_API_KEY
      ? null
      : provider === "gemini"
        ? geminiJson({ apiKey: env.LLM_API_KEY, model: llmModel, timeoutMs: 60_000 })
        : provider === "nvidia"
          ? nvidiaJson({ apiKey: env.LLM_API_KEY, model: llmModel, timeoutMs: 60_000 })
          : anthropicJson({ apiKey: env.LLM_API_KEY, model: llmModel, timeoutMs: 60_000 }),
    readPolicy: () => reader.readPolicy(ensName),
    readText: (k) => reader.text(ensName, k),
    async writeTexts(records) {
      const resolver = deployment.ens?.resolver?.address as Address | undefined;
      if (!ensWallet || !resolver) throw new Error("cannot write ENS records: no agent key or resolver");
      const name = dnsEncode(ensName);
      const calls = records.map((r) => encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [name, r.key, r.value] }));
      const tx = await ensWallet.writeContract({ address: resolver, abi: RESOLVER_ABI, functionName: "multicall", args: [calls] } as never);
      const r = await ensPub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
      if (r.status !== "success") throw new Error(`ENS write reverted: ${tx} (has the board granted these keys? pnpm ens:setup)`);
      return { tx };
    },
    network: cfg.network,
    deployment,
    close: () => sdk?.close(),
  };
}
