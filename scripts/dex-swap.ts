// Phase 5 manual swap: HBAR -> USDC on SaucerSwap V1 through the guarded builder. The OUTPUT GOES
// TO THE TREASURY; minOut comes from the oracle minus max slippage; the operator pays the HBAR.
//   pnpm dex:swap --hbar 1 --slippage-bps 300
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, stableToken } from "@runway/config";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl } from "@runway/hedera/sdk";
import { jsonRpcEthCall, SaucerSwapAdapter, type Hex } from "@runway/dex";
import { operatorEvm, WEIBAR_PER_TINYBAR } from "./lib/evm.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { fmtUsd, readHbarUsd } from "./lib/oracle.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  const d = loadDeployment(cfg.network);
  if (!d.treasury) throw new Error("no treasury in deployments; run pnpm hedera:setup");
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const call = jsonRpcEthCall(net.hedera.jsonRpcUrl);
  const A = (id: string) => hederaIdToEvmAddress(id) as Hex;
  const stableId = stableToken(cfg, d).id;
  const usdc = A(stableId);
  const treasury = A(d.treasury.id); // treasury is a key-list account: long-zero address
  const adapter = new SaucerSwapAdapter({
    call,
    whbar: A(net.saucerswap.whbarToken),
    v1Factory: A(net.saucerswap.v1Factory),
    v1Router: A(net.saucerswap.v1Router),
    v2Quoter: A(net.saucerswap.v2QuoterV2),
    v2FeeTiers: [],
    allow: { routers: [A(net.saucerswap.v1Router)], whbar: A(net.saucerswap.whbarToken), tokens: [usdc] },
  });

  const amountIn = BigInt(Math.round(Number(args.hbar ?? 1) * 1e8));
  const slippage = Number(args["slippage-bps"] ?? 300);
  const o = await readHbarUsd(call, net.oracle.hbarUsdFeed as Hex);
  if (o.ageSec > net.oracle.maxAgeSec) throw new Error(`oracle stale (${o.ageSec}s)`);
  const [q] = await adapter.quotes("HBAR_TO_TOKEN", usdc, amountIn);
  if (!q) throw new Error("no V1 pool; run pnpm dex:seed");

  const swap = adapter.buildSwap({
    token: usdc, direction: "HBAR_TO_TOKEN", amountIn, oraclePriceE8: o.priceE8, maxSlippageBps: slippage,
    treasury, recipient: treasury, poolQuoteOut: q.amountOut, deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
  });
  console.log(`\nSwap ${Number(amountIn) / 1e8} HBAR -> USDC to treasury ${d.treasury.id}`);
  console.log(`  oracle ${fmtUsd(o.priceE8)}; pool quote ${(Number(q.amountOut) / 1e6).toFixed(6)} USDC; minOut (oracle - ${slippage} bps) ${(Number(swap.minOut) / 1e6).toFixed(6)} USDC`);

  const before = await mirror.isTokenAssociated(d.treasury.id, stableId);
  if (!before.associated) throw new Error("treasury is not associated with USDC");
  const { wallet, pub } = await operatorEvm({ network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, operatorId: env.OPERATOR_ID!, operatorKey: env.OPERATOR_PRIVATE_KEY!, mirror });
  const hash = await wallet.sendTransaction({ to: swap.to, data: swap.data, value: swap.valueTinybar * WEIBAR_PER_TINYBAR, gas: 2_000_000n });
  const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rcpt.status !== "success") throw new Error(`swap reverted: ${hash}`);
  console.log(`  tx ${hash}, gas used ${rcpt.gasUsed}`);

  let after = before;
  for (let i = 0; i < 15 && after.balance === before.balance; i++) {
    await sleep(3000);
    after = await mirror.isTokenAssociated(d.treasury.id, stableId);
  }
  const received = after.balance - before.balance;
  const pass = received >= swap.minOut;
  console.log(`  [${pass ? "PASS" : "FAIL"}] treasury USDC +${(Number(received) / 1e6).toFixed(6)} (minOut ${(Number(swap.minOut) / 1e6).toFixed(6)})`);
  console.log(`  ${hashscanUrl(net.hedera.hashscanUrl, "account", d.treasury.id)}`);
  return pass ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
