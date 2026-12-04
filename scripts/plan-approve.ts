// Phase 17, step 1 (board): approve a drafted crisis plan's hash on ENS through the board Safe.
//   pnpm plan:approve [--file packages/config/deployments/plans/drafts/testnet-v3.json] [--dry-run]
// Before the Safe transaction it re-checks, live: the draft file's hash == ENS plan.draft-hash == hash of ENS
// plan.draft == the passing stress report's hash, and the plan matches the verified ENS policy (heartbeat,
// slippage, policy hash). Then 2 board keys sign one Safe tx: plan.approved-hash + plan.approved-version
// (board-only keys: the agent has no role for them). The agent logs plan-approved to HCS.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, loadDeployment } from "@runway/config";
import { approvalProblems, APPROVED_HASH_KEY, APPROVED_VERSION_KEY, dnsEncode, planHash, planSchema, type Hex32 } from "@runway/core";
import { ensReader } from "@runway/ens/client";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { RESOLVER_ABI } from "./lib/ens-abi.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { agentLog } from "./lib/hcs.js";
import { safeExecBatch } from "./lib/safe.js";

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
  const net = cfg.constants;
  const d = loadDeployment(cfg.network);
  const ensName = env.ENS_NAME!;
  if (!d.ens?.resolver || !env.SEPOLIA_SAFE) throw new Error("run pnpm ens:setup first");

  // ---- the draft file (newest draft by default) ----
  const draftsDir = join(repoRoot, "packages/config/deployments/plans/drafts");
  let file = typeof args.file === "string" ? args.file : null;
  if (!file) {
    const drafts = existsSync(draftsDir) ? readdirSync(draftsDir).filter((f) => /^.+-v\d+\.json$/.test(f) && f.startsWith(`${cfg.network}-`)) : [];
    const newest = drafts.sort((a, b) => Number(/v(\d+)\.json$/.exec(b)![1]) - Number(/v(\d+)\.json$/.exec(a)![1]))[0];
    if (!newest) throw new Error("no draft plan: run pnpm plan:draft first");
    file = `packages/config/deployments/plans/drafts/${newest}`;
  }
  const plan = planSchema.parse(JSON.parse(readFileSync(join(repoRoot, file), "utf8")));
  const h = planHash(plan);
  const stressPath = join(repoRoot, file.replace(/\.json$/, ".stress.json"));
  const stress = existsSync(stressPath) ? (JSON.parse(readFileSync(stressPath, "utf8")) as { planHash?: unknown; pass?: unknown }) : null;
  console.log(`\nBoard approval — plan v${plan.version} ${h}\n  file ${file}`);
  console.log(`  ${plan.summary}`);

  // ---- live checks on ENS ----
  const rpc = cfg.ensRpcUrl ?? net.ens.publicRpcUrl;
  const reader = ensReader({ rpcUrl: rpc, universalResolver: net.ens.universalResolverProxy as Address });
  const pol = await reader.readPolicy(ensName);
  if (!pol.ok) throw new Error(`ENS policy does not verify: ${pol.errors.join("; ")}`);
  const [draftHash, draftJson, approved] = await Promise.all([reader.text(ensName, "plan.draft-hash"), reader.text(ensName, "plan.draft"), reader.text(ensName, APPROVED_HASH_KEY)]);
  const problems = approvalProblems({ plan, ensDraftHash: draftHash, ensDraftJson: draftJson, stress, policy: pol.policy, policyHash: pol.hash as Hex32 });
  console.log(`  ENS plan.draft-hash  ${draftHash || "(empty)"}`);
  console.log(`  ENS plan.draft       ${draftJson ? `${draftJson.length} chars` : "(empty)"}`);
  console.log(`  stress report        ${stress ? `${String(stress.pass) === "true" ? "PASS" : "FAIL"} for ${String(stress.planHash)}` : "(missing)"}`);
  console.log(`  policy               ${pol.hash} (verified)`);
  if (problems.length) {
    for (const p of problems) console.error(`  REFUSED: ${p}`);
    return 1;
  }
  console.log("  all hashes equal; the plan matches the policy");

  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const logApproved = async (tx: string | null) => {
    const r = await agentLog({ network: cfg.network, d, mirror, agentId: env.AGENT_ID!, agentKey: env.AGENT_PRIVATE_KEY, topic: "plans", type: "plan-approved", id: `plan-approved-v${plan.version}-${h.slice(2, 14)}`, policyHash: pol.hash, planHash: h, payload: { version: plan.version, ensName, key: APPROVED_HASH_KEY, safe: env.SEPOLIA_SAFE, ensTx: tx } });
    console.log(r === "exists" ? "  [skip] plan-approved already on HCS" : r === "no-key" ? "  (no AGENT_PRIVATE_KEY: plan-approved not logged to HCS)" : `  HCS plan-approved #${r.sequence}  ${hashscanUrl(net.hedera.hashscanUrl, "transaction", r.tx)}`);
  };
  if (approved.toLowerCase() === h) {
    console.log(`  [skip] ENS ${APPROVED_HASH_KEY} already = ${h}`);
    if (!dry) await logApproved(null);
    return 0;
  }
  if (dry) {
    console.log(`  [dry-run] would set ${APPROVED_HASH_KEY} = ${h} and ${APPROVED_VERSION_KEY} = ${plan.version} via the board Safe`);
    return 0;
  }

  // ---- board Safe transaction ----
  const chain = net.ens.chainName === "sepolia" ? sepolia : mainnet;
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const acct = (k: string) => privateKeyToAccount(`0x${parseEcdsaPrivateKey(k).toStringRaw().replace(/^0x/, "")}`);
  const board = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).map(acct);
  let exec = null;
  for (const a of board) if ((await pub.getBalance({ address: a.address })) >= parseEther("0.003")) exec = createWalletClient({ account: a, chain, transport: http(rpc) });
  if (!exec) throw new Error("no board account has Sepolia ETH for gas");
  const name = dnsEncode(ensName);
  const calls = [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [name, APPROVED_HASH_KEY, h] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [name, APPROVED_VERSION_KEY, String(plan.version)] }),
  ];
  const data = encodeFunctionData({ abi: RESOLVER_ABI, functionName: "multicall", args: [calls] });
  const b = await safeExecBatch({ pub: pub as never, executor: exec as never, safe: env.SEPOLIA_SAFE as Address, signers: board, calls: [{ to: d.ens.resolver.address as Address, data, label: `approve plan v${plan.version}: ${APPROVED_HASH_KEY} = ${h}` }] });
  const now = await reader.text(ensName, APPROVED_HASH_KEY);
  console.log(`  ENS ${APPROVED_HASH_KEY} now ${now}${now.toLowerCase() === h ? " (verified)" : " (resolver read may lag a block)"}`);
  await logApproved(b.tx);
  console.log(`\nNext: pnpm plan:deploy --plan ${file}   (deploys only if this hash is still the approved one)`);
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
