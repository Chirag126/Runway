// Phase 7: deploy a RunwayPlan for the treasury, register it in PlanFactory, fund its check gas, and
// prove on-chain that the contract carries exactly the plan JSON (hash, limits, every rule).
// The plan is NOT activated here: only the treasury (2-of-3 board) can do that, with the hash approved
// in ENS (Phase 8).
// Phase 17 GATE: nothing is deployed unless planHash(plan) equals the board's ENS plan.approved-hash, read live
// (pnpm plan:approve). A mismatched or missing approval blocks deployment before any transaction. After the deploy
// the script re-reads ENS and the contract and prints whether plan.approved-hash == RunwayPlan.planHash().
//   cd contracts; forge build; cd ..
//   pnpm plan:deploy --heartbeat-timeout 3600                 sample plan built from the live oracle price
//   pnpm plan:deploy --plan packages/config/deployments/plans/testnet-v1.json   deploy an existing plan JSON
// Options (sample plan): --budget-hbar 20 --max-per-hbar 5 --daily-cap-hbar 10 --floor-drop-bps 2000
//   --fallback-drop-bps 1000 --policy-hash 0x.. --version N
//   --intervals 1800,900,240,120   check cadence calm,near,close,armed in seconds (hashed into the plan)
// Options (contract): --funding allowance|escrow --gas-hbar 15 --check-cost-hbar 2.6 --check-gas 5000000
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment, stableToken, type Deployment } from "@runway/config";
import {
  APPROVED_HASH_KEY,
  deployGate,
  liveEquality,
  bytes32ToRuleId,
  diffPlanOnChain,
  effectiveIntervals,
  planContractArgs,
  planHash,
  planSchema,
  type ContractRule,
  type FundingMode,
  type Plan,
} from "@runway/core";
import { jsonRpcEthCall, type Hex as DexHex } from "@runway/dex";
import { ensReader } from "@runway/ens/client";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl } from "@runway/hedera/sdk";
import { BaseError, ContractFunctionRevertedError, type Abi, type Address, type Hex } from "viem";
import { evmWalletFor, WEIBAR_PER_TINYBAR } from "./lib/evm.js";
import { agentLog } from "./lib/hcs.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";
import { fmtUsd, readHbarUsd } from "./lib/oracle.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const tinybar = (hbar: string | true | undefined, dflt: number) => BigInt(Math.round(Number(typeof hbar === "string" ? hbar : dflt) * 1e8));

function artifact(name: string): { abi: Abi; bytecode: { object: Hex } } {
  const p = join(repoRoot, "contracts", "out", `${name}.sol`, `${name}.json`);
  if (!existsSync(p)) throw new Error(`contract ${name} not built: run  cd contracts; forge build; cd ..`);
  return JSON.parse(readFileSync(p, "utf8"));
}

function num(args: Record<string, string | true>, k: string, dflt?: number): number {
  const v = args[k];
  if (v === undefined || v === true) {
    if (dflt === undefined) throw new Error(`--${k} is required`);
    return dflt;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${k} must be a number, got ${v}`);
  return n;
}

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
  const env = cfg.env as Record<string, string | undefined>;
  const net = cfg.constants;
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const hs = (k: "contract" | "transaction", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);
  let d: Deployment = loadDeployment(cfg.network);
  if (!d.treasury) throw new Error("no treasury: run pnpm hedera:setup first");
  if (!env.AGENT_ID) throw new Error("AGENT_ID is needed: the agent is the plan's heartbeat sender");
  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");
  const A = (id: string) => hederaIdToEvmAddress(id) as Address;
  const T = d.treasury;
  const treasury = A(T.id);
  const items = d.plans?.items ?? [];

  // The agent's EVM address (its ECDSA alias) is the heartbeat sender. Read from the mirror: no key needed.
  const agentInfo = await mirror.getAccount(env.AGENT_ID);
  const agentEvm = agentInfo?.evm_address as Address | undefined;
  if (!agentEvm || /^0x0{40}$/i.test(agentEvm)) throw new Error(`agent ${env.AGENT_ID} has no EVM alias on the mirror`);

  // ---- 1. the plan JSON ----
  let plan: Plan;
  let planFile: string;
  if (typeof args.plan === "string") {
    planFile = args.plan;
    plan = planSchema.parse(JSON.parse(readFileSync(join(repoRoot, planFile), "utf8")));
    if (plan.network !== cfg.network) throw new Error(`plan is for ${plan.network}, NETWORK is ${cfg.network}`);
    if (plan.treasury !== T.id) throw new Error(`plan protects ${plan.treasury}, deployments treasury is ${T.id}`);
  } else {
    // Sample plan relative to the live guarded-oracle price: nothing in it is a hard-coded price.
    const o = await readHbarUsd(jsonRpcEthCall(net.hedera.jsonRpcUrl), net.oracle.hbarUsdFeed as DexHex);
    if (o.ageSec > net.oracle.maxAgeSec) throw new Error(`oracle is stale (${o.ageSec}s > ${net.oracle.maxAgeSec}s)`);
    const p = o.priceE8;
    const at = (bps: number) => ((p * BigInt(10_000 - bps)) / 10_000n).toString();
    const floorDrop = num(args, "floor-drop-bps", 2000);
    const fbDrop = num(args, "fallback-drop-bps", 1000);
    const heartbeat = num(args, "heartbeat-timeout"); // from the ENS heartbeat-timeout record once Phase 10 lands
    const version = num(args, "version", Math.max(0, ...items.map((i) => i.version)) + 1);
    const intervals = typeof args.intervals === "string" ? args.intervals.split(/[\s,]+/).filter(Boolean).map((x) => Number(x.trim())) : undefined;
    if (intervals && (intervals.length !== 4 || intervals.some((x) => !Number.isInteger(x) || x <= 0))) {
      throw new Error("--intervals needs 4 positive integers: calm,near,close,armed (seconds)");
    }
    const policyHash = typeof args["policy-hash"] === "string" ? args["policy-hash"].toLowerCase() : `0x${"0".repeat(64)}`;
    plan = planSchema.parse({
      schema: "runway.plan/1",
      network: cfg.network,
      version,
      treasury: T.id,
      policyHash,
      budgetTinybar: tinybar(args["budget-hbar"], 20).toString(),
      heartbeatTimeoutSec: heartbeat,
      oracle: {
        maxAgeSec: net.oracle.maxAgeSec,
        maxMoveBps: net.oracle.maxMoveBps,
        recoveryReads: net.oracle.recoveryReads,
        dexBandBps: net.oracle.dexBandBps,
      },
      limits: {
        maxPerExecutionTinybar: tinybar(args["max-per-hbar"], 5).toString(),
        dailyCapTinybar: tinybar(args["daily-cap-hbar"], 10).toString(),
        maxSlippageBps: num(args, "max-slippage-bps", 100),
      },
      rules: [
        { id: `floor-${floorDrop}bps`, mode: "ALWAYS", triggerBelowE8: at(floorDrop), stopAboveE8: at(Math.max(0, floorDrop - 800)),
          action: "SELL_HBAR_FOR_USDC", trancheBps: 1000, tranches: 3, intervalSec: 3600 },
        { id: `fallback-${fbDrop}bps`, mode: "FALLBACK", triggerBelowE8: at(fbDrop), stopAboveE8: at(Math.max(0, fbDrop - 800)),
          action: "SELL_HBAR_FOR_USDC", trancheBps: 500, tranches: 2, intervalSec: 1800 },
      ],
      ...(intervals ? { checkIntervalsSec: intervals } : {}),
      summary:
        `Reference ${fmtUsd(p)}. If HBAR falls ${floorDrop / 100}% (to ${fmtUsd(BigInt(at(floorDrop)))}) sell 10% of spendable HBAR per hour, max 3 tranches. ` +
        `If Runway's heartbeat is older than ${heartbeat}s and HBAR falls ${fbDrop / 100}%, sell 5% per 30 min, max 2. Output USDC goes to the treasury.`,
      ...(policyHash === `0x${"0".repeat(64)}` ? { notes: "Phase 7 sample: policy not yet published in ENS (Phases 9-10)." } : {}),
      createdAt: now().replace(/\.\d+Z$/, "Z"),
    });
    planFile = `packages/config/deployments/plans/${cfg.network}-v${plan.version}.json`;
    mkdirSync(dirname(join(repoRoot, planFile)), { recursive: true });
    writeFileSync(join(repoRoot, planFile), JSON.stringify(plan, null, 2) + "\n");
  }
  const h = planHash(plan);
  console.log(`\nRunwayPlan — ${cfg.network}\n  plan ${planFile}\n  version ${plan.version}  hash ${h}`);
  for (const r of plan.rules) console.log(`    ${r.mode.padEnd(8)} ${r.id}: at or below ${fmtUsd(BigInt(r.triggerBelowE8))}, stop at ${fmtUsd(BigInt(r.stopAboveE8))}, ${r.trancheBps / 100}% x${r.tranches} every ${r.intervalSec}s`);
  if (items.some((i) => i.planHash === h)) throw new Error(`a RunwayPlan with hash ${h} is already deployed: ${items.find((i) => i.planHash === h)!.id}`);

  // ---- Phase 17 gate: the board's approved hash, read live from ENS, must equal this plan's hash ----
  const ensRpc = cfg.ensRpcUrl ?? net.ens.publicRpcUrl;
  const reader = ensReader({ rpcUrl: ensRpc, universalResolver: net.ens.universalResolverProxy as Address });
  const approved = await reader.text(env.ENS_NAME!, APPROVED_HASH_KEY).catch(() => "");
  const gate = deployGate(plan, approved);
  console.log(`  ENS ${APPROVED_HASH_KEY} (live): ${approved || "(empty)"}`);
  if (!gate.ok) {
    console.error(`  DEPLOYMENT BLOCKED: ${gate.reason}`);
    console.error("  the board approves a plan with  pnpm plan:approve --file <draft>; nothing was sent");
    return 1;
  }
  console.log("  gate: plan hash == board-approved hash -> deploying");

  // ---- 2. contract args ----
  const funding = (typeof args.funding === "string" ? args.funding : d.guards?.allowance?.outcome === "direct" ? "allowance" : "escrow") as FundingMode;
  if (funding !== "allowance" && funding !== "escrow") throw new Error("--funding must be allowance or escrow");
  const pair = (d.pools?.whbarUsdcV1?.pair as Address | undefined) ?? ZERO;
  const { params, rules } = planContractArgs(plan, {
    treasury,
    agent: agentEvm,
    fundingMode: funding,
    feed: net.oracle.hbarUsdFeed as Address,
    router: A(net.saucerswap.v1Router),
    whbar: A(net.saucerswap.whbarToken),
    usdc: A(stableToken(cfg, d).id),
    pair,
    checkGasLimit: num(args, "check-gas", 5_000_000),
    estCheckCostTinybar: tinybar(args["check-cost-hbar"], 2.6),
    lowBalanceChecks: num(args, "low-balance-checks", 10),
  });
  console.log(`  funding ${funding}  intervals ${effectiveIntervals(plan).join("/")}s (calm/near/close/armed)  pair ${pair === ZERO ? "not set (pool not seeded: checks return NO_DEX)" : pair}`);

  const op = await evmWalletFor({ network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, mirror, accountId: env.OPERATOR_ID!, key: env.OPERATOR_PRIVATE_KEY!, label: "OPERATOR" });
  const planArt = artifact("RunwayPlan");
  const factoryArt = artifact("PlanFactory");

  async function deploy(art: { abi: Abi; bytecode: { object: Hex } }, a: unknown[], label: string, gas: bigint) {
    const hash = await op.wallet.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: a, gas });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${label} deploy failed: ${hash} (open it on HashScan for the reason)`);
    let info: { contract_id: string } | null = null;
    for (let i = 0; i < 20 && !info; i++) {
      info = await mirror.get<{ contract_id: string }>(`/api/v1/contracts/${r.contractAddress}`);
      if (!info) await sleep(3000);
    }
    if (!info) throw new Error(`${label} ${r.contractAddress} not on mirror yet`);
    console.log(`  ${label}: ${info.contract_id} (${r.contractAddress})  gas ${r.gasUsed}  ${hs("contract", info.contract_id)}`);
    return { address: r.contractAddress, id: info.contract_id, tx: hash, at: now() };
  }
  async function send(to: Address, abi: Abi, fn: string, a: unknown[], label: string, gas = 1_000_000n) {
    const hash = await op.wallet.writeContract({ address: to, abi, functionName: fn, args: a, gas });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`${label} failed: ${hash} (open it on HashScan for the reason)`);
    return hash;
  }
  const read = <T>(address: Address, abi: Abi, functionName: string) => op.pub.readContract({ address, abi, functionName }) as Promise<T>;

  // ---- 3. PlanFactory (registry), once per network ----
  if (!d.plans?.factory) {
    const f = await deploy(factoryArt, [], "PlanFactory", 2_000_000n);
    d = { ...d, plans: { items, ...d.plans, factory: f } };
    saveDeployment(d);
  } else console.log(`  [skip] PlanFactory ${d.plans.factory.id}`);
  const factory = d.plans!.factory!.address as Address;

  // ---- 4. RunwayPlan ----
  const dep = await deploy(planArt, [params, rules], "RunwayPlan", BigInt(num(args, "deploy-gas", 9_000_000)));
  const planAddr = dep.address as Address;
  const item = { ...dep, planHash: h, version: plan.version, planFile, fundingMode: funding, registerTx: null as string | null };
  d = { ...d, plans: { ...d.plans, items: [...items, item] } };
  saveDeployment(d);

  // ---- 5. register, gas money ----
  item.registerTx = await send(factory, factoryArt.abi, "register", [planAddr], "PlanFactory.register");
  console.log(`  registered in PlanFactory  tx ${item.registerTx}`);
  d = { ...d, plans: { ...d.plans, items: [...items, item] } };
  saveDeployment(d);
  const gasHbar = tinybar(args["gas-hbar"], 15);
  if (gasHbar > 0n) {
    const hash = await op.wallet.sendTransaction({ to: planAddr, value: gasHbar * WEIBAR_PER_TINYBAR, gas: 100_000n });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`gas top-up failed: ${hash}`);
    console.log(`  funded ${Number(gasHbar) / 1e8} HBAR for scheduled checks  tx ${hash}`);
  }

  // ---- 6. verify the contract enforces exactly this JSON ----
  const lim = await read<{ maxPerExecutionTinybar: bigint; dailyCapTinybar: bigint; maxSlippageBps: number }>(planAddr, planArt.abi, "limits");
  const oc = await read<{ maxAgeSec: number; maxMoveBps: number; recoveryReads: number; dexBandBps: number }>(planAddr, planArt.abi, "oracleConfig");
  const onRules = await read<ContractRule[]>(planAddr, planArt.abi, "rules");
  const onIntervals = await read<readonly number[]>(planAddr, planArt.abi, "intervals");
  const diff = diffPlanOnChain(plan, treasury, {
    planHash: await read<string>(planAddr, planArt.abi, "planHash"),
    version: Number(await read<number>(planAddr, planArt.abi, "version")),
    treasury: await read<string>(planAddr, planArt.abi, "treasury"),
    heartbeatTimeoutSec: Number(await read<number>(planAddr, planArt.abi, "heartbeatTimeoutSec")),
    budgetTinybar: await read<bigint>(planAddr, planArt.abi, "budgetTinybar"),
    limits: { maxPerExecutionTinybar: lim.maxPerExecutionTinybar, dailyCapTinybar: lim.dailyCapTinybar, maxSlippageBps: Number(lim.maxSlippageBps) },
    oracle: { maxAgeSec: Number(oc.maxAgeSec), maxMoveBps: Number(oc.maxMoveBps), recoveryReads: Number(oc.recoveryReads), dexBandBps: Number(oc.dexBandBps) },
    rules: onRules.map((r) => ({ ...r, mode: Number(r.mode), trancheBps: Number(r.trancheBps), tranches: Number(r.tranches), intervalSec: Number(r.intervalSec) })),
    intervalsSec: onIntervals.map(Number),
  });
  if (diff.length) {
    console.error("  MISMATCH between the contract and the plan JSON:\n    " + diff.join("\n    "));
    return 1;
  }
  console.log(`  verified on-chain: hash, version, treasury, heartbeat ${plan.heartbeatTimeoutSec}s, budget, limits, oracle guard, cadence ${onIntervals.map(Number).join("/")}s, ${onRules.length} rules (${onRules.map((r) => bytes32ToRuleId(r.id)).join(", ")})`);

  // ---- 7. safety properties, simulated against the live contract (no state change) ----
  try {
    await op.pub.simulateContract({ address: planAddr, abi: planArt.abi, functionName: "activatePlan", args: [h], account: op.account });
    console.error("  UNEXPECTED: activatePlan from the operator (not the treasury) did not revert");
    return 1;
  } catch (e) {
    const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
    console.log(`  non-treasury activatePlan reverts${name ? ` with ${name}()` : " (relay did not return the reason)"}`);
  }
  await op.pub.simulateContract({ address: planAddr, abi: planArt.abi, functionName: "check", args: [], account: op.account });
  const checks = await read<bigint>(planAddr, planArt.abi, "checks");
  const active = await read<boolean>(planAddr, planArt.abi, "active");
  console.log(`  check() before activation is a no-op: active=${active}, checks=${checks}`);

  // ---- 8. done-when: ENS approved hash == contract planHash, both read live ----
  const eq = liveEquality(await reader.text(env.ENS_NAME!, APPROVED_HASH_KEY).catch(() => ""), await read<string>(planAddr, planArt.abi, "planHash"));
  console.log(`  ENS ${APPROVED_HASH_KEY} ${eq.ens}\n  RunwayPlan.planHash()  ${eq.contract}\n  -> ${eq.equal ? "EQUAL" : "MISMATCH"}`);
  if (!eq.equal) return 1;
  const logged = await agentLog({ network: cfg.network, d, mirror, agentId: env.AGENT_ID!, agentKey: env.AGENT_PRIVATE_KEY, topic: "plans", type: "plan-deployed", id: `plan-deployed-v${plan.version}-${h.slice(2, 14)}`, policyHash: plan.policyHash, planHash: h, payload: { version: plan.version, planId: dep.id, address: dep.address, ensApprovedHash: eq.ens, contractPlanHash: eq.contract, equal: true } });
  console.log(logged === "exists" ? "  [skip] plan-deployed already on HCS" : logged === "no-key" ? "  (no AGENT_PRIVATE_KEY: plan-deployed not logged)" : `  HCS plan-deployed #${logged.sequence}  ${hs("transaction", logged.tx)}`);

  console.log(`\nSaved ${relative(repoRoot, join(repoRoot, "packages/config/deployments", `${cfg.network}.json`))} and ${planFile} (commit both)`);
  console.log(`Next: pnpm plan go --plan-id ${dep.id}   (board allowance + scheduled activatePlan(hash) + arm), then pnpm plan supersede`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
