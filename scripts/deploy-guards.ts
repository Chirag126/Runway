// Phase 6: deploy OracleGuard + SwapGuard, wire them, let the board grant SwapGuard an HBAR allowance
// on the treasury, and prove (on testnet) whether a contract can spend that allowance directly.
//   cd contracts; forge build; cd ..
//   pnpm guards:deploy                    deploy (idempotent: skips what deployments/<net>.json has)
//   pnpm guards:deploy --allowance-hbar 5 --probe-hbar 1 [--board-max-per-swap-hbar 5000]
// Idempotent: re-run after pnpm dex:seed to set the pool on OracleGuard and BoardSwap (Phase 14).
// Outcome is recorded in deployments: allowance.outcome = "direct" | "agent-pull-fallback".
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { AccountAllowanceApproveTransaction, AccountId, Hbar } from "@hiero-ledger/sdk";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment, stableToken, type Deployment } from "@runway/config";
import { MirrorClient } from "@runway/hedera";
import { createClient, executeOk, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { decodeEventLog, type Abi, type Address, type Hex } from "viem";
import { evmWalletFor } from "./lib/evm.js";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";

const REASONS = ["OK", "FEED_ERROR", "NON_POSITIVE", "STALE", "FUTURE", "NO_DEX", "DEX_ERROR", "BAND", "JUMP_UNCONFIRMED"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

function artifact(name: string): { abi: Abi; bytecode: { object: Hex } } {
  const p = join(repoRoot, "contracts", "out", `${name}.sol`, `${name}.json`);
  if (!existsSync(p)) throw new Error(`contract ${name} not built: run  cd contracts; forge build; cd ..`);
  return JSON.parse(readFileSync(p, "utf8"));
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
  const hs = (k: "contract" | "transaction" | "account", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);
  let d: Deployment = loadDeployment(cfg.network);
  if (!d.treasury) throw new Error("no treasury: run pnpm hedera:setup first");
  const T = d.treasury;
  if (!env.AGENT_PRIVATE_KEY) throw new Error("AGENT_PRIVATE_KEY is needed locally: the agent is SwapGuard's operator and runs the probe");
  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");

  const A = (id: string) => hederaIdToEvmAddress(id) as Address;
  const treasury = A(T.id);
  const whbar = A(net.saucerswap.whbarToken);
  const stable = stableToken(cfg, d);
  const usdc = A(stable.id);
  const router = A(net.saucerswap.v1Router);
  const maxSlippageBps = Number(args["max-slippage-bps"] ?? 100);
  const maxPerSwap = BigInt(Math.round(Number(args["max-per-swap-hbar"] ?? 50) * 1e8));

  const base = { network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, mirror };
  const op = await evmWalletFor({ ...base, accountId: env.OPERATOR_ID!, key: env.OPERATOR_PRIVATE_KEY!, label: "OPERATOR" });
  const agent = await evmWalletFor({ ...base, accountId: env.AGENT_ID!, key: env.AGENT_PRIVATE_KEY, label: "AGENT" });

  const oracleArt = artifact("OracleGuard");
  const swapArt = artifact("SwapGuard");

  async function deploy(art: { abi: Abi; bytecode: { object: Hex } }, args_: unknown[], label: string) {
    const hash = await op.wallet.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: args_, gas: 3_000_000n });
    const r = await op.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${label} deploy failed: ${hash}`);
    let info: { contract_id: string } | null = null;
    for (let i = 0; i < 20 && !info; i++) {
      info = await mirror.get<{ contract_id: string }>(`/api/v1/contracts/${r.contractAddress}`);
      if (!info) await sleep(3000);
    }
    if (!info) throw new Error(`${label} ${r.contractAddress} not on mirror yet`);
    console.log(`  ${label}: ${info.contract_id} (${r.contractAddress})  ${hs("contract", info.contract_id)}  gas ${r.gasUsed}`);
    return { address: r.contractAddress, id: info.contract_id, tx: hash, at: now() };
  }
  async function send(w: typeof op, to: Address, abi: Abi, fn: string, a: unknown[], label: string) {
    const hash = await w.wallet.writeContract({ address: to, abi, functionName: fn, args: a, gas: 1_500_000n });
    const r = await w.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`${label} failed: ${hash} (open on HashScan for the revert reason)`);
    return { hash, receipt: r };
  }

  console.log(`\nRunway guards — ${cfg.network}; stablecoin ${stable.label} ${stable.id}`);
  // Guards bake the stablecoin into immutables: if the stable switched (e.g. to rtUSD on testnet), redeploy them.
  // OracleGuard goes with SwapGuard (its consumer is set once). The old allowance to the old SwapGuard stays
  // on the treasury until the board revokes it; the old contracts can no longer be reached by the agent.
  const tokenOf = async (address: string, abi: Abi) => ((await op.pub.readContract({ address: address as Address, abi, functionName: "usdc" })) as Address).toLowerCase();
  if (d.guards?.swapGuard && (await tokenOf(d.guards.swapGuard.address, artifact("SwapGuard").abi)) !== usdc.toLowerCase()) {
    console.log(`  SwapGuard ${d.guards.swapGuard.id} targets another stablecoin: redeploying OracleGuard + SwapGuard for ${stable.id}`);
    const { oracleGuard: _o, swapGuard: _s, allowance: _a, ...rest } = d.guards;
    d = { ...d, guards: rest };
  }
  if (d.guards?.boardSwap && (await tokenOf(d.guards.boardSwap.address, artifact("BoardSwap").abi)) !== usdc.toLowerCase()) {
    console.log(`  BoardSwap ${d.guards.boardSwap.id} targets another stablecoin: redeploying it for ${stable.id}`);
    const { boardSwap: _b, ...rest } = d.guards;
    d = { ...d, guards: rest };
  }
  // ---- 1. OracleGuard ----
  const o = net.oracle;
  if (!d.guards?.oracleGuard) {
    const dep = await deploy(oracleArt, [o.hbarUsdFeed, o.maxAgeSec, o.maxMoveBps, o.recoveryReads, o.dexBandBps, whbar], "OracleGuard");
    d = { ...d, guards: { ...d.guards, oracleGuard: dep } };
    saveDeployment(d);
  } else console.log(`  [skip] OracleGuard ${d.guards.oracleGuard.id}`);
  const oracleAddr = d.guards!.oracleGuard!.address as Address;

  // ---- 2. SwapGuard (operator = agent) ----
  if (!d.guards?.swapGuard) {
    const dep = await deploy(swapArt, [treasury, agent.account.address, router, whbar, usdc, oracleAddr, maxSlippageBps, maxPerSwap], "SwapGuard");
    d = { ...d, guards: { ...d.guards, swapGuard: dep } };
    saveDeployment(d);
  } else console.log(`  [skip] SwapGuard ${d.guards.swapGuard.id}`);
  const swapAddr = d.guards!.swapGuard!.address as Address;
  const swapId = d.guards!.swapGuard!.id;

  // ---- 3. wire: consumer once; pair once the pool exists ----
  const consumer = (await op.pub.readContract({ address: oracleAddr, abi: oracleArt.abi, functionName: "consumer" })) as Address;
  if (/^0x0{40}$/i.test(consumer)) {
    await send(op, oracleAddr, oracleArt.abi, "setConsumer", [swapAddr], "setConsumer");
    console.log("  OracleGuard consumer -> SwapGuard");
  }
  const poolRec = d.pools?.whbarUsdcV1;
  if (poolRec?.tokenId && poolRec.tokenId !== stable.id) throw new Error(`the recorded pool is for ${poolRec.tokenId}, not the stablecoin ${stable.id}`);
  const pool = poolRec?.pair as Address | undefined;
  const cfgNow = (await op.pub.readContract({ address: oracleAddr, abi: oracleArt.abi, functionName: "config" })) as { pair: Address };
  if (pool && /^0x0{40}$/i.test(cfgNow.pair)) {
    await send(op, oracleAddr, oracleArt.abi, "setPair", [pool], "setPair");
    console.log(`  OracleGuard pair -> ${pool}`);
  } else if (!pool) console.log("  OracleGuard pair: not set yet (no seeded pool; every check returns NO_DEX until pnpm dex:seed, then re-run)");

  // ---- 3b. BoardSwap (Phase 14): scheduled, board-approved swaps; callable only by the treasury ----
  const boardArt = artifact("BoardSwap");
  const boardMaxPerSwap = BigInt(Math.round(Number(args["board-max-per-swap-hbar"] ?? 5000) * 1e8));
  if (!d.guards?.boardSwap) {
    const dep = await deploy(boardArt, [treasury, router, whbar, usdc, o.hbarUsdFeed, o.maxAgeSec, o.maxMoveBps, o.recoveryReads, o.dexBandBps, maxSlippageBps, boardMaxPerSwap], "BoardSwap");
    d = { ...d, guards: { ...d.guards, boardSwap: dep } };
    saveDeployment(d);
  } else console.log(`  [skip] BoardSwap ${d.guards.boardSwap.id}`);
  const boardAddr = d.guards!.boardSwap!.address as Address;
  const boardCfg = (await op.pub.readContract({ address: boardAddr, abi: boardArt.abi, functionName: "config" })) as { pair: Address };
  if (pool && /^0x0{40}$/i.test(boardCfg.pair)) {
    await send(op, boardAddr, boardArt.abi, "setPair", [pool], "BoardSwap.setPair");
    console.log(`  BoardSwap pair -> ${pool}`);
  } else if (!pool) console.log("  BoardSwap pair: not set yet (no seeded pool)");

  // ---- 4. board grants SwapGuard an HBAR allowance on the treasury ----
  const allowanceHbar = Number(args["allowance-hbar"] ?? 5);
  const signers = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v).slice(0, T.threshold);
  if (signers.length < T.threshold) throw new Error(`the allowance needs ${T.threshold} board keys in .env`);
  const client = createClient(cfg.network, env.OPERATOR_ID!, parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!));
  try {
    const tx = new AccountAllowanceApproveTransaction()
      .approveHbarAllowance(AccountId.fromString(T.id), AccountId.fromString(swapId), new Hbar(allowanceHbar))
      .freezeWith(client);
    for (const k of signers) await tx.sign(parseEcdsaPrivateKey(k));
    const r = await executeOk(tx, client, "approve HBAR allowance");
    console.log(`  board approved ${allowanceHbar} HBAR allowance: treasury ${T.id} -> SwapGuard ${swapId}  ${hs("transaction", r.txId)}`);
  } finally {
    client.close();
  }

  // ---- 5. probe: agent asks SwapGuard to pull 1 HBAR via the allowance and return it ----
  const probe = BigInt(Math.round(Number(args["probe-hbar"] ?? 1) * 1e8));
  const p = await send(agent, swapAddr, swapArt.abi, "probeAllowance", [probe], "probeAllowance");
  let pullRc = -1;
  let returnRc = -1;
  for (const log of p.receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: swapArt.abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "AllowanceProbe") {
        const a = ev.args as unknown as { pullResponse: bigint; returnResponse: bigint };
        pullRc = Number(a.pullResponse);
        returnRc = Number(a.returnResponse);
      }
    } catch {
      /* other logs */
    }
  }
  const outcome = pullRc === 22 && returnRc === 22 ? "direct" : "agent-pull-fallback";
  console.log(`  probe tx ${p.hash}: pull rc ${pullRc}, return rc ${returnRc} (22 = SUCCESS)`);
  console.log(`  ALLOWANCE OUTCOME: ${outcome === "direct" ? "DIRECT: SwapGuard spends the treasury allowance itself" : "FALLBACK: agent pulls within its allowance, then calls swapAttached (disclosed)"}`);
  d = { ...d, guards: { ...d.guards, allowance: { outcome, pullRc, returnRc, tx: p.hash, at: now() } } };
  saveDeployment(d);

  // ---- 6. oracle preview ----
  const pv = (await op.pub.readContract({ address: oracleAddr, abi: oracleArt.abi, functionName: "preview" })) as [boolean, number, bigint, bigint, boolean];
  console.log(`  OracleGuard.preview: ${pv[0] ? "OK" : REASONS[Number(pv[1])]}, oracle ${Number(pv[2]) / 1e8}, dex ${Number(pv[3]) / 1e8}${pv[4] ? " (large move pending confirmation)" : ""}`);
  console.log(`\nSaved packages/config/deployments/${cfg.network}.json (commit it)`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
