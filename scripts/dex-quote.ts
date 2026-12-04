// Phase 5 live quote test: for several sizes, the SaucerSwap V1 router quote must equal the
// constant-product maths on the pool's reserves (SaucerSwapAdapter throws otherwise), and the
// result is compared with the oracle. Also prints a depth-based split plan for a large order.
//   pnpm dex:quote
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, stableToken } from "@runway/config";
import { jsonRpcEthCall, oracleMinOut, planSplit, SaucerSwapAdapter, type Hex } from "@runway/dex";
import { loadRepoEnv } from "./lib/env.js";
import { fmtUsd, readHbarUsd } from "./lib/oracle.js";

async function main(): Promise<number> {
  loadRepoEnv();
  let cfg;
  try {
    cfg = loadConfig("verify");
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const net = cfg.constants;
  const call = jsonRpcEthCall(net.hedera.jsonRpcUrl);
  const A = (id: string) => hederaIdToEvmAddress(id) as Hex;
  const usdc = A(stableToken(cfg, loadDeployment(cfg.network)).id);
  const adapter = new SaucerSwapAdapter({
    call,
    whbar: A(net.saucerswap.whbarToken),
    v1Factory: A(net.saucerswap.v1Factory),
    v1Router: A(net.saucerswap.v1Router),
    v2Quoter: A(net.saucerswap.v2QuoterV2),
    v2FeeTiers: net.saucerswap.v2FeeTiers,
    allow: { routers: [A(net.saucerswap.v1Router)], whbar: A(net.saucerswap.whbarToken), tokens: [usdc] },
  });
  const o = await readHbarUsd(call, net.oracle.hbarUsdFeed as Hex);
  console.log(`Oracle HBAR/USD ${fmtUsd(o.priceE8)} (${o.ageSec}s old)\n`);

  let ok = true;
  let reserveIn = 0n;
  for (const hbar of [1, 10, 50]) {
    const amountIn = BigInt(hbar) * 100_000_000n;
    const quotes = await adapter.quotes("HBAR_TO_TOKEN", usdc, amountIn);
    const v1 = quotes.find((q) => q.venue === "saucerswap-v1");
    if (!v1) {
      console.log("No V1 WHBAR/USDC pool: run pnpm dex:seed first");
      return 1;
    }
    reserveIn = v1.reserves!.reserveIn;
    const oracleOut = oracleMinOut("HBAR_TO_TOKEN", amountIn, o.priceE8, 0);
    const gapBps = ((v1.amountOut - oracleOut) * 10_000n) / (oracleOut || 1n);
    console.log(
      `[PASS] ${String(hbar).padStart(3)} HBAR -> ${(Number(v1.amountOut) / 1e6).toFixed(6)} USDC  router == reserve maths; impact ${v1.impactBps} bps; vs oracle ${gapBps} bps` +
        (quotes.length > 1 ? `; other venues: ${quotes.filter((q) => q !== v1).map((q) => `${q.venue} ${(Number(q.amountOut) / 1e6).toFixed(6)}`).join(", ")}` : ""),
    );
    if (hbar === 1 && gapBps < -500n) ok = false; // drift check on the smallest size only (no impact)
  }

  const big = reserveIn / 5n; // an order worth 20% of the pool's HBAR side
  const plan = planSplit({ totalIn: big, reserveIn, maxSlippageBps: 100, minChildIn: 100_000_000n, maxChildren: 24, spacingSec: 300 });
  console.log(`\nSplit plan for ${(Number(big) / 1e8).toFixed(2)} HBAR at max slippage 1% (each child <= 0.5% impact):`);
  console.log(`  ${plan.children.length} children of ~${(Number(plan.children[0]?.amountIn ?? 0n) / 1e8).toFixed(2)} HBAR, every 300 s; depth limit ${(Number(plan.maxChildIn) / 1e8).toFixed(2)} HBAR${plan.capped ? " (CAPPED: order too large for this pool)" : ""}`);
  if (!ok) console.log("\nThe pool price (1 HBAR quote) is more than 5% below the oracle: the guard would refuse swaps until it is re-balanced.");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
