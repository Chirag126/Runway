// Phase 5: seed our own SaucerSwap V1 WHBAR/USDC pool on testnet at the Chainlink oracle price.
// Testnet has no WHBAR/USDC pool for 0.0.429274 (verify:network), so the demo needs one. DISCLOSED:
// on testnet nobody arbitrages this pool, so its price only moves with our own swaps.
//   pnpm dex:seed --dry-run           show fee, amounts, balances; send nothing
//   pnpm dex:seed --usdc 10           seed with 10 USDC + the matching HBAR (default 10)
// Idempotent: if the pair exists it reports reserves and the price gap to the oracle.
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, saveDeployment } from "@runway/config";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl } from "@runway/hedera/sdk";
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
  const usdcAddr = hederaIdToEvmAddress(net.tokens.usdc.id) as Hex;
  const factory = hederaIdToEvmAddress(net.saucerswap.v1Factory) as Hex;
  const router = hederaIdToEvmAddress(net.saucerswap.v1Router) as Hex;
  const hs = (k: "contract" | "transaction" | "account" | "token", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);

  // ---- oracle ----
  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");
  const o = await readHbarUsd(call, net.oracle.hbarUsdFeed as Hex);
  console.log(`\nOracle HBAR/USD ${fmtUsd(o.priceE8)} (updated ${o.ageSec}s ago)`);
  if (o.ageSec > net.oracle.maxAgeSec) throw new Error(`oracle is stale (${o.ageSec}s > ${net.oracle.maxAgeSec}s); refusing to seed at an old price`);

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
      saveDeployment({ ...d, pools: { ...d.pools, whbarUsdcV1: { pair: existing, tx: null, at: new Date().toISOString(), seededAtPriceE8: null } } });
      console.log(`  recorded in packages/config/deployments/${cfg.network}.json`);
    }
    return 0;
  }

  // ---- amounts and fee ----
  const usd6 = BigInt(Math.round(Number(args.usdc ?? 10) * 1e6));
  const tinybar = (usd6 * 10_000_000_000n) / o.priceE8; // usd6 -> tinybar at the oracle price
  const feeTinycents = await v1PairCreateFeeTinycents(call, factory);
  const rate = await mirror.get<{ current_rate: { cent_equivalent: number; hbar_equivalent: number } }>("/api/v1/network/exchangerate");
  if (!rate) throw new Error("mirror exchange rate unavailable");
  const feeTinybar = tinycentsToTinybar(feeTinycents, BigInt(rate.current_rate.cent_equivalent), BigInt(rate.current_rate.hbar_equivalent));
  const feeBuffer = feeTinybar / 20n + 100_000_000n; // +5% +1 HBAR for rate drift; the router refunds excess
  const maxFee = BigInt(Math.round(Number(args["max-pool-fee-hbar"] ?? 300) * 1e8));
  console.log(`Pool creation fee: $${(Number(feeTinycents) / 1e10).toFixed(2)} = ${hbar(feeTinybar)} (SaucerSwap factory pairCreateFee)`);
  console.log(`Seed: ${usdc(usd6)} + ${hbar(tinybar)} at the oracle price`);
  if (feeTinybar > maxFee) throw new Error(`pool creation fee ${hbar(feeTinybar)} exceeds --max-pool-fee-hbar ${hbar(maxFee)}`);

  // ---- operator balances, association room for the LP token ----
  const { wallet, pub, account, mirrorAccount } = await operatorEvm({
    network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, operatorId: env.OPERATOR_ID!, operatorKey: env.OPERATOR_PRIVATE_KEY!, mirror,
  });
  const opHbar = BigInt(mirrorAccount?.balance?.balance ?? 0);
  const opUsdc = await mirror.isTokenAssociated(env.OPERATOR_ID!, net.tokens.usdc.id);
  console.log(`Operator ${env.OPERATOR_ID}: ${hbar(opHbar)}, ${opUsdc.associated ? usdc(opUsdc.balance) : "USDC not associated"}`);
  const problems: string[] = [];
  if (opHbar < tinybar + feeTinybar + feeBuffer + 1_000_000_000n) problems.push(`needs ${hbar(tinybar + feeTinybar + feeBuffer + 1_000_000_000n)} incl. gas`);
  if (opUsdc.balance < usd6) {
    problems.push(`needs ${usdc(usd6)} of ${net.tokens.usdc.id}: get testnet USDC from https://faucet.circle.com (network: Hedera Testnet) to ${env.OPERATOR_ID} (${account.address})`);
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
  console.log(`\nCreating the pool (value ${hbar(tinybar + feeTinybar + feeBuffer)}, excess refunded)…`);
  const hash = await wallet.sendTransaction({ to: router, data, value, gas: 4_000_000n });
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
  saveDeployment({ ...d, pools: { ...d.pools, whbarUsdcV1: { pair, tx: hash, at: new Date().toISOString(), seededAtPriceE8: o.priceE8.toString() } } });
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
