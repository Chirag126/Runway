// Phase 5: seed our own SaucerSwap V1 WHBAR/USDC pool on testnet at the Chainlink oracle price.
// Testnet has no WHBAR/USDC pool for 0.0.429274 (verify:network), so the demo needs one. DISCLOSED:
// on testnet nobody arbitrages this pool, so its price only moves with our own swaps.
//   pnpm dex:seed --dry-run           show fee, amounts, balances; send nothing
//   pnpm dex:seed --usdc 10           seed with 10 USDC + the matching HBAR (default 10)
//   pnpm dex:seed --stable usdc|test  force real USDC or Runway Test USD (default: auto)
//   pnpm dex:seed --gas 8000000       gas limit for addLiquidityETHNewPool (default 8M: creating the pair, its LP
//                                     token and the HTS associations used 3.9M of a 4M limit and reverted with
//                                     "Safe multiple associations failed!"; Hedera bills at least 80% of the limit)
// Auto stable switch (testnet only): if there is no real USDC pool and the operator holds less testnet USDC than
// the seed amount (Circle faucet down), the script creates "Runway Test USD" (rtUSD, 6 decimals), has the board
// associate the treasury with it, records deployments.stable, and seeds WHBAR/rtUSD instead. Disclosed.
// Idempotent: if the pair exists it reports reserves and the price gap to the oracle.
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment, stableToken } from "@runway/config";
import { MirrorClient } from "@runway/hedera";
import { createClient, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { boardSigners } from "./lib/board.js";
import { ensureTestUsd } from "./lib/stable.js";
import { decodeWords, encodeCall, jsonRpcEthCall, SELECTORS, tinycentsToTinybar, v1GetPair, v1GetReserves, v1HbarPriceE8, v1PairCreateFeeTinycents, type Hex } from "@runway/dex";
import { operatorEvm, WEIBAR_PER_TINYBAR } from "./lib/evm.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { fmtUsd, readHbarUsd } from "./lib/oracle.js";

const hbar = (tinybar: bigint) => `${(Number(tinybar) / 1e8).toFixed(4)} HBAR`;
const usdc = (u6: bigint) => `${(Number(u6) / 1e6).toFixed(6)} USDC`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args["dry-run"] === true;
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
  const call = jsonRpcEthCall(net.hedera.jsonRpcUrl);
  const whbar = hederaIdToEvmAddress(net.saucerswap.whbarToken) as Hex;
  const factory = hederaIdToEvmAddress(net.saucerswap.v1Factory) as Hex;
  const router = hederaIdToEvmAddress(net.saucerswap.v1Router) as Hex;
  const hs = (k: "contract" | "transaction" | "account" | "token", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);

  // ---- oracle ----
  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");
  const o = await readHbarUsd(call, net.oracle.hbarUsdFeed as Hex);
  console.log(`\nOracle HBAR/USD ${fmtUsd(o.priceE8)} (updated ${o.ageSec}s ago)`);
  if (o.ageSec > net.oracle.maxAgeSec) throw new Error(`oracle is stale (${o.ageSec}s > ${net.oracle.maxAgeSec}s); refusing to seed at an old price`);

  // ---- which stablecoin: real USDC, or (testnet, no USDC available) Runway Test USD ----
  const usd6 = BigInt(Math.round(Number(args.usdc ?? 10) * 1e6));
  let dep = loadDeployment(cfg.network);
  let stable = stableToken(cfg, dep);
  const forced = typeof args.stable === "string" ? args.stable : null;
  if (cfg.network === "testnet" && !env.USDC_TOKEN_ID && stable.kind === "usdc" && forced !== "usdc") {
    const realPair = await v1GetPair(call, factory, whbar, hederaIdToEvmAddress(stable.id) as Hex);
    const opReal = await mirror.isTokenAssociated(env.OPERATOR_ID!, stable.id);
    const short = opReal.balance < usd6;
    if (forced === "test" || (!realPair && short)) {
      const reason = forced === "test" ? "forced with --stable test" : `operator holds ${usdc(opReal.balance)} of testnet USDC ${stable.id}, needs ${usdc(usd6)}; no WHBAR/USDC pool exists`;
      console.log(`\nStable switch: ${reason}`);
      console.log("  -> using Runway Test USD (rtUSD), a testnet-only stand-in for USDC (disclosed); mainnet always uses USDC");
      if (dryRun) {
        console.log("[dry-run] would create rtUSD (if missing), associate the treasury (board-signed) and seed WHBAR/rtUSD; nothing sent.");
        return 0;
      }
      const client = createClient(cfg.network, env.OPERATOR_ID!, parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!));
      try {
        dep = await ensureTestUsd({
          client,
          d: dep,
          operatorId: env.OPERATOR_ID!,
          operatorKey: parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!),
          boardSigners: boardSigners(env, dep.treasury?.threshold ?? 2),
          mirror,
          reason,
        });
      } finally {
        client.close();
      }
      stable = stableToken(cfg, dep);
    }
  }
  console.log(`Stablecoin: ${stable.label} ${stable.id}`);
  const usdcAddr = hederaIdToEvmAddress(stable.id) as Hex;
  if (dep.pools?.whbarUsdcV1?.tokenId && dep.pools.whbarUsdcV1.tokenId !== stable.id) {
    throw new Error(`deployments already record a pool for ${dep.pools.whbarUsdcV1.tokenId}, not ${stable.id}; remove pools.whbarUsdcV1 deliberately before reseeding`);
  }

  // ---- already seeded? ----
  const existing = await v1GetPair(call, factory, whbar, usdcAddr);
  if (existing) {
    const r = await v1GetReserves(call, existing, whbar);
    const poolPrice = v1HbarPriceE8(r.reserveIn, r.reserveOut);
    const gapBps = ((poolPrice - o.priceE8) * 10_000n) / o.priceE8;
    console.log(`Pair exists: ${existing}`);
    console.log(`  reserves ${hbar(r.reserveIn)} / ${usdc(r.reserveOut)} -> pool price ${fmtUsd(poolPrice)} (${gapBps} bps vs oracle)`);
    const d = loadDeployment(cfg.network);
    if (!d.pools?.whbarUsdcV1 && !dryRun) {
      saveDeployment({ ...d, pools: { ...d.pools, whbarUsdcV1: { pair: existing, tx: null, at: new Date().toISOString(), seededAtPriceE8: null, tokenId: stable.id } } });
      console.log(`  recorded in packages/config/deployments/${cfg.network}.json`);
    }
    return 0;
  }

  // ---- amounts and fee ----
  const tinybar = (usd6 * 10_000_000_000n) / o.priceE8; // usd6 -> tinybar at the oracle price
  const feeTinycents = await v1PairCreateFeeTinycents(call, factory);
  const rate = await mirror.get<{ current_rate: { cent_equivalent: number; hbar_equivalent: number } }>("/api/v1/network/exchangerate");
  if (!rate) throw new Error("mirror exchange rate unavailable");
  const feeTinybar = tinycentsToTinybar(feeTinycents, BigInt(rate.current_rate.cent_equivalent), BigInt(rate.current_rate.hbar_equivalent));
  // No buffer: the router puts everything above its own fee conversion into the pool (a +5% +1 HBAR buffer became
  // 3.08 HBAR of extra liquidity and left the testnet pool 75 bps under the oracle). Rate drift only moves the HBAR
  // side by a fraction of a percent, inside amountETHMin (99%); pnpm dex:align corrects any leftover gap.
  const feeBuffer = 0n;
  const maxFee = BigInt(Math.round(Number(args["max-pool-fee-hbar"] ?? 300) * 1e8));
  console.log(`Pool creation fee: $${(Number(feeTinycents) / 1e10).toFixed(2)} = ${hbar(feeTinybar)} (SaucerSwap factory pairCreateFee)`);
  console.log(`Seed: ${usdc(usd6)} + ${hbar(tinybar)} at the oracle price`);
  if (feeTinybar > maxFee) throw new Error(`pool creation fee ${hbar(feeTinybar)} exceeds --max-pool-fee-hbar ${hbar(maxFee)}`);

  // ---- operator balances, association room for the LP token ----
  const { wallet, pub, account, mirrorAccount } = await operatorEvm({
    network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, operatorId: env.OPERATOR_ID!, operatorKey: env.OPERATOR_PRIVATE_KEY!, mirror,
  });
  const opHbar = BigInt(mirrorAccount?.balance?.balance ?? 0);
  const opUsdc = await mirror.isTokenAssociated(env.OPERATOR_ID!, stable.id);
  console.log(`Operator ${env.OPERATOR_ID}: ${hbar(opHbar)}, ${opUsdc.associated ? `${usdc(opUsdc.balance)} (${stable.label})` : `${stable.label} not associated`}`);
  const problems: string[] = [];
  if (opHbar < tinybar + feeTinybar + feeBuffer + 1_000_000_000n) problems.push(`needs ${hbar(tinybar + feeTinybar + feeBuffer + 1_000_000_000n)} incl. gas`);
  if (opUsdc.balance < usd6) {
    problems.push(
      stable.kind === "usdc"
        ? `needs ${usdc(usd6)} of ${stable.id}: get testnet USDC from https://faucet.circle.com (network: Hedera Testnet) to ${env.OPERATOR_ID} (${account.address})`
        : `needs ${usdc(usd6)} of ${stable.id} (rtUSD): the operator is its token treasury; check its balance on HashScan`,
    );
  }
  if (mirrorAccount && mirrorAccount.max_automatic_token_associations !== -1) {
    problems.push(`operator max_automatic_token_associations is ${mirrorAccount.max_automatic_token_associations}; the LP token needs a free slot (set it to -1 in HashPack/portal, or add one)`);
  }
  if (problems.length) {
    for (const p of problems) console.log(`  [BLOCKER] ${p}`);
    if (!dryRun) return 1;
  }
  if (dryRun) {
    console.log("\n[dry-run] would approve USDC to the router and call addLiquidityETHNewPool; nothing sent.");
    return problems.length ? 1 : 0;
  }

  // ---- approve router for USDC (HTS ERC-20 facade), then create the pool ----
  const allowance = decodeWords(await call(usdcAddr, encodeCall(SELECTORS.allowance, [{ t: "address", v: account.address }, { t: "address", v: router }])))[0]!;
  if (allowance < usd6) {
    const h = await wallet.sendTransaction({ to: usdcAddr, data: encodeCall(SELECTORS.approve, [{ t: "address", v: router }, { t: "uint", v: usd6 }]), gas: 1_000_000n });
    const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`USDC approve failed: ${h}`);
    console.log(`  approved router for ${usdc(usd6)}  tx ${h}`);
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const data = encodeCall(SELECTORS.addLiquidityETHNewPool, [
    { t: "address", v: usdcAddr },
    { t: "uint", v: usd6 },
    { t: "uint", v: (usd6 * 99n) / 100n },
    { t: "uint", v: (tinybar * 99n) / 100n },
    { t: "address", v: account.address },
    { t: "uint", v: deadline },
  ]);
  const value = (tinybar + feeTinybar + feeBuffer) * WEIBAR_PER_TINYBAR;
  console.log(`\nCreating the pool (value ${hbar(tinybar + feeTinybar + feeBuffer)} = seed + pool fee)…`);
  const gas = BigInt(Number(args.gas ?? 8_000_000));
  if (gas > 15_000_000n) throw new Error("--gas above Hedera's 15M per-transaction limit");
  const hash = await wallet.sendTransaction({ to: router, data, value, gas });
  const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rcpt.status !== "success") throw new Error(`addLiquidityETHNewPool failed: ${hash} (open it on HashScan for the revert reason)`);
  console.log(`  tx ${hash}, gas used ${rcpt.gasUsed}`);

  const pair = await v1GetPair(call, factory, whbar, usdcAddr);
  if (!pair) throw new Error("pool tx succeeded but getPair returns nothing yet; re-run in a minute");
  const r = await v1GetReserves(call, pair, whbar);
  const poolPrice = v1HbarPriceE8(r.reserveIn, r.reserveOut);
  console.log(`\n[done] pair ${pair}`);
  console.log(`  reserves ${hbar(r.reserveIn)} / ${usdc(r.reserveOut)} -> pool price ${fmtUsd(poolPrice)} vs oracle ${fmtUsd(o.priceE8)}`);
  const pairId = await mirror.get<{ contract_id: string }>(`/api/v1/contracts/${pair}`);
  if (pairId) console.log(`  ${hs("contract", pairId.contract_id)}`);
  const d = loadDeployment(cfg.network);
  saveDeployment({ ...d, pools: { ...d.pools, whbarUsdcV1: { pair, tx: hash, at: new Date().toISOString(), seededAtPriceE8: o.priceE8.toString(), tokenId: stable.id } } });
  console.log(`  saved to packages/config/deployments/${cfg.network}.json (commit it)`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
