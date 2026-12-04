// Board action for the Phase 12 test: blank one ENS policy record (the policy then fails its hash check and
// the agent must stop heartbeating). Restore everything with `pnpm ens:setup` (diff-based: rewrites what is missing).
//   pnpm ens:policy-record --clear max-trade
import { ConfigError, loadConfig, loadDeployment } from "@runway/config";
import { dnsEncode, POLICY_KEYS } from "@runway/core";
import { parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { RESOLVER_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { safeExecBatch } from "./lib/safe.js";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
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
  const key = args.clear;
  if (typeof key !== "string" || !(POLICY_KEYS as readonly string[]).includes(key)) throw new Error(`--clear <policy key>; one of: ${POLICY_KEYS.join(", ")}`);
  const env = cfg.env as Record<string, string | undefined>;
  const d = loadDeployment(cfg.network);
  if (!d.ens?.resolver || !env.SEPOLIA_SAFE) throw new Error("run pnpm ens:setup first");
  const rpc = cfg.ensRpcUrl ?? cfg.constants.ens.publicRpcUrl;
  const pub = createPublicClient({ chain: sepolia, transport: http(rpc) });
  const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
  const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
  let exec = null;
  for (const a of board) if ((await pub.getBalance({ address: a.address })) >= parseEther("0.003")) exec = createWalletClient({ account: a, chain: sepolia, transport: http(rpc) });
  if (!exec) throw new Error("no board account has Sepolia ETH for gas");
  console.log(`\nBoard clears ENS policy record "${key}" on ${env.ENS_NAME} (restore later with: pnpm ens:setup)`);
  const data = encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsEncode(env.ENS_NAME!), key, ""] });
  await safeExecBatch({ pub: pub as never, executor: exec as never, safe: env.SEPOLIA_SAFE as Address, signers: board, calls: [{ to: d.ens.resolver.address as Address, data, label: `setText("${key}", "")` }] });
  console.log("  done: the policy no longer verifies; the agent withholds heartbeats from its next tick");
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
