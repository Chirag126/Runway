// Runway's portable agent identity (Phase 20a), idempotent:
//   1) HCS-14 UAID (AID target) for the agent: uaid:aid:<base58 sha384>;uid=<agent>;registry=runway;proto=erc-8004;
//      nativeId=hedera:<net>:<agent>;domain=<ENS_NAME>   (computed; @runway/core runwayAgentUaid)
//   2) ERC-8004 IdentityRegistry on Sepolia (0x8004A818BFB912233c491871b3d84c89A494BD9e, the testnet address):
//      register(agentURI) from the agent's own key; agentURI = <web>/api/agent/registration.json (registration-v1)
//   3) ENSIP-25 link on <ENS_NAME>, written by the board Safe:
//      agent-registration[<ERC-7930 registry>][<agentId>] = "1"   and   uaid = <UAID>
// Usage: pnpm agent:id [--web-url https://runway-web-mdff.onrender.com] [--dry-run] [--check]
import { ConfigError, loadConfig, loadDeployment, saveDeployment } from "@runway/config";
import { dnsEncode, runwayAgentUaid } from "@runway/core";
import { agentRegistrationKey, ERC8004_IDENTITY_REGISTRY } from "@runway/ens";
import { ensReader } from "@runway/ens/client";
import { parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, http, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { RESOLVER_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { safeExecBatch, type SafeCall } from "./lib/safe.js";

const ERC8004_ABI = [
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "agentURI", type: "string" }], outputs: [{ name: "agentId", type: "uint256" }] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "string" }] },
  {
    type: "event",
    name: "Registered",
    inputs: [
      { name: "agentId", type: "uint256", indexed: true },
      { name: "agentURI", type: "string", indexed: false },
      { name: "owner", type: "address", indexed: true },
    ],
  },
] as const;

const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dry = args["dry-run"] === true;
  loadRepoEnv();
  let cfg;
  try {
    cfg = loadConfig("scripts");
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const env = cfg.env as Record<string, string | undefined>;
  const ens = cfg.constants.ens;
  const root = env.ENS_NAME!;
  let d = loadDeployment(cfg.network);
  const chain = ens.chainName === "sepolia" ? sepolia : mainnet;
  const rpc = cfg.ensRpcUrl ?? ens.publicRpcUrl;
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const es = (k: "address" | "tx", v: string) => `https://${ens.chainName === "sepolia" ? "sepolia." : ""}etherscan.io/${k}/${v}`;
  const registry = (ens.chainName === "mainnet" ? ERC8004_IDENTITY_REGISTRY.mainnet : ERC8004_IDENTITY_REGISTRY.testnet) as Address;
  const webUrl = String(args["web-url"] ?? "https://runway-web-mdff.onrender.com").replace(/\/+$/, "");
  const agentURI = `${webUrl}/api/agent/registration.json`;

  // ---- 1. UAID
  const { uaid } = runwayAgentUaid({ network: cfg.network, agentId: env.AGENT_ID!, ensName: root });
  console.log(`\nRunway agent identity\n  1) HCS-14 UAID  ${uaid}`);
  d = { ...d, agentIdentity: { ...(d.agentIdentity ?? {}), uaid } };

  // ---- 2. ERC-8004 registration (the agent owns its identity NFT)
  let reg = d.agentIdentity?.erc8004;
  if (reg) console.log(`  2) [skip] ERC-8004 agent #${reg.agentId} in ${registry} (owner ${reg.owner})`);
  else if (args.check) console.log("  2) ERC-8004: not registered yet");
  else {
    if (!env.AGENT_PRIVATE_KEY) throw new Error("AGENT_PRIVATE_KEY is required: the agent registers (and owns) its ERC-8004 identity");
    const agent = privateKeyToAccount(`0x${parseEcdsaPrivateKey(env.AGENT_PRIVATE_KEY).toStringRaw().replace(/^0x/, "")}`);
    if ((await pub.getBalance({ address: agent.address })) < parseEther("0.001")) throw new Error(`agent ${agent.address} needs a little ${ens.chainName} ETH for gas`);
    if (dry) console.log(`  2) [dry-run] would call register("${agentURI}") on ${registry} from ${agent.address}`);
    else {
      const w = createWalletClient({ account: agent, chain, transport: http(rpc) });
      const tx = await w.writeContract({ address: registry, abi: ERC8004_ABI, functionName: "register", args: [agentURI] });
      const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 180_000 });
      if (r.status !== "success") throw new Error(`register reverted: ${es("tx", tx)}`);
      let agentId: bigint | null = null;
      for (const l of r.logs as { address: string; data: `0x${string}`; topics: [`0x${string}`, ...`0x${string}`[]] }[]) {
        if (l.address.toLowerCase() !== registry.toLowerCase()) continue;
        try {
          const ev = decodeEventLog({ abi: ERC8004_ABI, data: l.data, topics: l.topics }) as { eventName: string; args: { agentId?: bigint } };
          if (ev.eventName === "Registered" && typeof ev.args.agentId === "bigint") agentId = ev.args.agentId;
        } catch {
          /* other events (ERC-721 Transfer) */
        }
      }
      if (agentId === null) throw new Error(`no Registered event in ${es("tx", tx)}`);
      reg = { chainId: ens.chainId, registry, agentId: agentId.toString(), owner: agent.address, agentURI, tx, at: now() };
      d = { ...d, agentIdentity: { ...d.agentIdentity!, erc8004: reg } };
      saveDeployment(d);
      console.log(`  2) ERC-8004 agent #${agentId} registered  ${es("tx", tx)}`);
    }
  }

  // ---- 3. ENSIP-25 link (+ the UAID) on the treasury name, by the board Safe
  const reader = ensReader({ rpcUrl: rpc, universalResolver: ens.universalResolverProxy as Address });
  if (reg) {
    const key = agentRegistrationKey(BigInt(reg.chainId), reg.registry, reg.agentId);
    const [linked, onUaid] = await Promise.all([reader.text(root, key).catch(() => ""), reader.text(root, "uaid").catch(() => "")]);
    console.log(`  3) ENSIP-25 ${root} ${key} = ${linked || "(unset)"}\n     uaid = ${onUaid || "(unset)"}`);
    const resolver = d.ens?.resolver?.address as Address | undefined;
    const safe = env.SEPOLIA_SAFE as Address | undefined;
    const calls: SafeCall[] = [];
    if (resolver && !linked) calls.push({ to: resolver, data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(root), key, "1"] }), label: `${root} ${key} = 1` });
    if (resolver && onUaid !== uaid) calls.push({ to: resolver, data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(root), "uaid", uaid] }), label: `${root} uaid` });
    if (calls.length && !args.check) {
      if (!safe || !resolver) throw new Error("run pnpm ens:setup first (Safe + resolver)");
      const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
      const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
      let exec = null;
      for (const a of board) if ((await pub.getBalance({ address: a.address })) >= parseEther("0.003")) exec = createWalletClient({ account: a, chain, transport: http(rpc) });
      if (!exec) throw new Error("no board account has Sepolia ETH for gas");
      if (dry) for (const c of calls) console.log(`  [dry-run] Safe call: ${c.label}`);
      else {
        const b = await safeExecBatch({ pub: pub as never, executor: exec as never, safe, signers: board, calls });
        d = { ...d, agentIdentity: { ...d.agentIdentity!, ensip25: { name: root, key, tx: b.tx, at: now() } }, ens: { ...d.ens!, batches: [...d.ens!.batches, { tx: b.tx, safeNonce: b.nonce, calls: b.calls, at: now() }] } };
        console.log(`  3) Safe set the ENSIP-25 link and the UAID  ${es("tx", b.tx)}`);
      }
    } else if (!calls.length) console.log("  3) [skip] ENSIP-25 link and UAID already on ENS");
  }
  if (!dry && !args.check) saveDeployment(d);
  if (reg) {
    const owner = (await pub.readContract({ address: registry, abi: ERC8004_ABI, functionName: "ownerOf", args: [BigInt(reg.agentId)] }).catch(() => null)) as string | null;
    console.log(`\n  check: ERC-8004 #${reg.agentId} owner ${owner ?? "?"}; registration file ${reg.agentURI}`);
  }
  console.log("\nCommit packages/config/deployments/*.json (public ids only).");
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
