// Testnet only: move our seeded SaucerSwap V1 pool back to the oracle price with one operator swap, acting as the
// arbitrageur testnet does not have. DISCLOSED: on testnet the pool price only moves with our own swaps, so after
// seeding (and after demo trades) it can sit outside the 1% slippage band of the oracle, which makes every guarded
// swap refuse. The operator pays; the treasury is never touched.
//   pnpm dex:align --dry-run           show gap and the swap; send nothing
//   pnpm dex:align [--max-usd 2] [--max-hbar 100] [--tolerance-bps 10]
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment, stableToken } from "@runway/config";
import { alignSwap, decodeWords, encodeCall, jsonRpcEthCall, SELECTORS, v1GetPair, v1GetReserves, v1HbarPriceFromReserves, v1RouterQuote, type Hex } from "@runway/dex";
import { MirrorClient } from "@runway/hedera";
import { operatorEvm, WEIBAR_PER_TINYBAR } from "./lib/evm.js";
import { loadRepoEnv, parseArgs } from "./lib/env.js";
import { fmtUsd, readHbarUsd } from "./lib/oracle.js";

const hbar = (t: bigint) => `${(Number(t) / 1e8).toFixed(4)} HBAR`;
const usd = (u: bigint) => `${(Number(u) / 1e6).toFixed(6)}`;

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
  if (cfg.network !== "testnet") throw new Error("dex:align is testnet-only (mainnet pools have real arbitrage)");
  const env = cfg.env as Record<string, string | undefined>;
  const net = cfg.constants;
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const call = jsonRpcEthCall(net.hedera.jsonRpcUrl);
  const A = (id: string) => hederaIdToEvmAddress(id) as Hex;
  const stable = stableToken(cfg, loadDeployment(cfg.network));
  const token = A(stable.id);
  const whbar = A(net.saucerswap.whbarToken);
  const router = A(net.saucerswap.v1Router);

  if (!net.oracle.hbarUsdFeed) throw new Error("no HBAR/USD feed configured");
  const o = await readHbarUsd(call, net.oracle.hbarUsdFeed as Hex);
  if (o.ageSec > net.oracle.maxAgeSec) throw new Error(`oracle is stale (${o.ageSec}s); refusing to align to an old price`);
  const pair = await v1GetPair(call, A(net.saucerswap.v1Factory), whbar, token);
  if (!pair) throw new Error(`no WHBAR/${stable.label} pool: run pnpm dex:seed`);
  const r = await v1GetReserves(call, pair, whbar);
  const before = v1HbarPriceFromReserves(r.reserveIn, r.reserveOut);
  console.log(`\nPool ${pair}: ${hbar(r.reserveIn)} / ${usd(r.reserveOut)} ${stable.label} -> ${fmtUsd(before)}; oracle ${fmtUsd(o.priceE8)}`);

  const s = alignSwap(r.reserveIn, r.reserveOut, o.priceE8, Number(args["tolerance-bps"] ?? 10));
  if (!s) {
    console.log("  [ok] already within tolerance; nothing to do");
    return 0;
  }
  const maxUsd6 = BigInt(Math.round(Number(args["max-usd"] ?? 2) * 1e6));
  const maxTinybar = BigInt(Math.round(Number(args["max-hbar"] ?? 100) * 1e8));
  const buyHbar = s.direction === "TOKEN_TO_HBAR";
  console.log(`  gap ${s.gapBps} bps -> ${buyHbar ? `buy HBAR with ${usd(s.amountIn)} ${stable.label}` : `sell ${hbar(s.amountIn)} for ${stable.label}`}`);
  if (buyHbar ? s.amountIn > maxUsd6 : s.amountIn > maxTinybar) {
    throw new Error(`alignment swap exceeds the safety cap (--max-usd ${usd(maxUsd6)} / --max-hbar ${hbar(maxTinybar)}); check the pool and oracle first`);
  }
  const path = buyHbar ? [token, whbar] : [whbar, token];
  const quote = await v1RouterQuote(call, router, s.amountIn, path);
  const minOut = (quote * 99n) / 100n;
  if (dryRun) {
    console.log(`[dry-run] would swap ${buyHbar ? usd(s.amountIn) : hbar(s.amountIn)} for ~${buyHbar ? hbar(quote) : usd(quote)} (min ${buyHbar ? hbar(minOut) : usd(minOut)}); nothing sent.`);
    return 0;
  }

  const { wallet, pub, account } = await operatorEvm({ network: cfg.network, rpcUrl: net.hedera.jsonRpcUrl, operatorId: env.OPERATOR_ID!, operatorKey: env.OPERATOR_PRIVATE_KEY!, mirror });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  let hash: Hex;
  if (buyHbar) {
    const allowance = decodeWords(await call(token, encodeCall(SELECTORS.allowance, [{ t: "address", v: account.address }, { t: "address", v: router }])))[0]!;
    if (allowance < s.amountIn) {
      const h = await wallet.sendTransaction({ to: token, data: encodeCall(SELECTORS.approve, [{ t: "address", v: router }, { t: "uint", v: s.amountIn }]), gas: 1_000_000n });
      if ((await pub.waitForTransactionReceipt({ hash: h, timeout: 120_000 })).status !== "success") throw new Error(`approve failed: ${h}`);
    }
    hash = await wallet.sendTransaction({
      to: router,
      data: encodeCall(SELECTORS.swapExactTokensForETH, [{ t: "uint", v: s.amountIn }, { t: "uint", v: minOut }, { t: "address[]", v: path }, { t: "address", v: account.address }, { t: "uint", v: deadline }]),
      gas: 1_500_000n,
    });
  } else {
    hash = await wallet.sendTransaction({
      to: router,
      data: encodeCall(SELECTORS.swapExactETHForTokens, [{ t: "uint", v: minOut }, { t: "address[]", v: path }, { t: "address", v: account.address }, { t: "uint", v: deadline }]),
      value: s.amountIn * WEIBAR_PER_TINYBAR,
      gas: 1_500_000n,
    });
  }
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`alignment swap failed: ${hash} (see HashScan)`);
  const r2 = await v1GetReserves(call, pair, whbar);
  const after = v1HbarPriceFromReserves(r2.reserveIn, r2.reserveOut);
  const gapAfter = Number((((after > o.priceE8 ? after - o.priceE8 : o.priceE8 - after) * 10_000n) / o.priceE8));
  console.log(`  [done] tx ${hash}`);
  console.log(`  pool now ${hbar(r2.reserveIn)} / ${usd(r2.reserveOut)} -> ${fmtUsd(after)} (${gapAfter} bps from the oracle)`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
