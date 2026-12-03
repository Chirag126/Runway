// Phase 4 spike: deploy HssSwapSpike, start a chain of HIP-1215 scheduled calls, and watch the
// mirror node until both scheduled executions (and the SaucerSwap swap inside one) are on-chain.
//   cd contracts; forge build; cd ..
//   pnpm hedera:spike                       defaults: 2 ticks, 20 s apart, swap 1 HBAR on tick 2
//   pnpm hedera:spike --token 0.0.x         swap into this token (must have a WHBAR V1 pool)
//   pnpm hedera:spike --watch 0.0.x         only re-read results of an already deployed spike
//   --deploy-gas 2000000  --start-gas 6000000  --gas 5000000 (per scheduled tick)  --fund 25
// Writes .verify/hip1215-spike.md (paste into docs/EVIDENCE.md).
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, hederaIdToEvmAddress, loadConfig } from "@runway/config";
import { MirrorClient } from "@runway/hedera";
import { hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, createWalletClient, decodeEventLog, http, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hedera, hederaTestnet } from "viem/chains";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";

const pairAbi = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
] as const;
const factoryAbi = [
  { type: "function", name: "allPairsLength", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allPairs", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getPair", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "address" }] },
] as const;
const routerAbi = [
  { type: "function", name: "getAmountsOut", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address[]" }], outputs: [{ type: "uint256[]" }] },
] as const;

const ZERO = /^0x0{40}$/i;
const evmToId = (addr: string) => `0.0.${BigInt(addr)}`; // long-zero addresses only
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface LogRow { data: Hex; topics: Hex[]; timestamp: string; transaction_hash: string }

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
  const evm = createPublicClient({ transport: http(net.hedera.jsonRpcUrl, { timeout: 20_000 }) });
  const hs = (kind: Parameters<typeof hashscanUrl>[1], id: string) => hashscanUrl(net.hedera.hashscanUrl, kind, id);

  const artifactPath = join(repoRoot, "contracts", "out", "HssSwapSpike.sol", "HssSwapSpike.json");
  if (!existsSync(artifactPath)) throw new Error("contract not built: run  cd contracts; forge build; cd ..");
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as { abi: Abi; bytecode: { object: Hex } };

  const interval = Number(args.interval ?? 20);
  const ticks = Number(args.ticks ?? 2);
  const swapOnTick = Number(args["swap-on-tick"] ?? 2);
  const swapTinybar = BigInt(Math.round(Number(args["swap-hbar"] ?? 1) * 1e8));
  const slippageBps = Number(args["slippage-bps"] ?? 500);
  // Creating a schedule is paid in gas by the caller: on testnet the scheduleCall used all of
  // 846k gas and failed with INSUFFICIENT_GAS (mirror call trace). Unused gas is refunded, so
  // budgets are generous; the contract reports the measured cost in Scheduled.scheduleGasUsed.
  const gas = Number(args.gas ?? 5_000_000); // gas limit of each scheduled tick
  const startGas = Number(args["start-gas"] ?? 6_000_000);
  const fundHbar = Number(args.fund ?? 25);
  // Deployed through the JSON-RPC relay (EthereumTransaction): fees are gas only and unused gas is
  // refunded (HIP-1249). The File Service upload path is avoided: its storage fee made FileCreate /
  // FileAppend fail with INSUFFICIENT_TX_FEE at the SDK's default caps.
  const deployGas = Number(args["deploy-gas"] ?? 2_000_000);

  let contractId: string;
  const startedAt = new Date().toISOString();

  if (typeof args.watch === "string") {
    contractId = args.watch;
    console.log(`Watching existing spike ${contractId}`);
  } else {
    // ---- pick an output token with a WHBAR pool on SaucerSwap V1 ----
    const whbar = hederaIdToEvmAddress(net.saucerswap.whbarToken) as Address;
    const factory = hederaIdToEvmAddress(net.saucerswap.v1Factory) as Address;
    const router = hederaIdToEvmAddress(net.saucerswap.v1Router) as Address;
    let tokenOut: Address | undefined = typeof args.token === "string" ? (hederaIdToEvmAddress(args.token) as Address) : undefined;

    if (!tokenOut) {
      console.log("Looking for a SaucerSwap V1 pool with WHBAR liquidity (newest pairs first)…");
      const n = await evm.readContract({ address: factory, abi: factoryAbi, functionName: "allPairsLength" });
      let best: { token: Address; whbarReserve: bigint } | undefined;
      for (let i = n - 1n; i >= 0n && i >= n - 150n; i--) {
        const pair = await evm.readContract({ address: factory, abi: factoryAbi, functionName: "allPairs", args: [i] });
        const [t0, t1, res] = await Promise.all([
          evm.readContract({ address: pair, abi: pairAbi, functionName: "token0" }),
          evm.readContract({ address: pair, abi: pairAbi, functionName: "token1" }),
          evm.readContract({ address: pair, abi: pairAbi, functionName: "getReserves" }),
        ]);
        const isW0 = t0.toLowerCase() === whbar.toLowerCase();
        const isW1 = t1.toLowerCase() === whbar.toLowerCase();
        if (!isW0 && !isW1) continue;
        const whbarReserve = isW0 ? res[0] : res[1];
        if (whbarReserve >= 10_000_000_000n && (!best || whbarReserve > best.whbarReserve)) best = { token: isW0 ? t1 : t0, whbarReserve };
      }
      if (!best) throw new Error("no WHBAR V1 pool with >= 100 HBAR found among the newest 150 pairs; pass --token 0.0.x");
      tokenOut = best.token;
      console.log(`  using ${evmToId(tokenOut)} (pool WHBAR reserve ${best.whbarReserve / 100_000_000n} HBAR)`);
    }
    const pair = await evm.readContract({ address: factory, abi: factoryAbi, functionName: "getPair", args: [whbar, tokenOut] });
    if (ZERO.test(pair)) throw new Error(`no SaucerSwap V1 pair WHBAR/${evmToId(tokenOut)}`);
    const quote = await evm.readContract({ address: router, abi: routerAbi, functionName: "getAmountsOut", args: [swapTinybar, [whbar, tokenOut]] });
    console.log(`  quote: ${Number(swapTinybar) / 1e8} HBAR -> ${quote[1]} base units of ${evmToId(tokenOut)}`);

    // ---- recipient must be able to receive the token ----
    const recipientId = env.BOARD1_ID!;
    const recipient = env.BOARD1_EVM! as Address;
    const acct = await mirror.getAccount(recipientId);
    const assoc = await mirror.isTokenAssociated(recipientId, evmToId(tokenOut));
    if (!assoc.associated && acct?.max_automatic_token_associations !== -1) {
      throw new Error(`recipient ${recipientId} is not associated with ${evmToId(tokenOut)} and has limited auto-associations`);
    }
    console.log(`  swap output goes to Board-1 ${recipientId} (${assoc.associated ? "associated" : "auto-association"})`);

    // ---- deploy through the JSON-RPC relay, signed by the operator's ECDSA key ----
    const raw = parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!).toStringRaw().replace(/^0x/, "");
    const account = privateKeyToAccount(`0x${raw}`);
    const op = await mirror.getAccount(env.OPERATOR_ID!);
    if (op?.evm_address?.toLowerCase() !== account.address.toLowerCase()) {
      throw new Error(`OPERATOR_PRIVATE_KEY's EVM address ${account.address} is not the EVM alias of ${env.OPERATOR_ID} (${op?.evm_address})`);
    }
    const chain = cfg.network === "testnet" ? hederaTestnet : hedera;
    const wallet = createWalletClient({ account, chain, transport: http(net.hedera.jsonRpcUrl, { timeout: 60_000 }) });
    const pub = createPublicClient({ chain, transport: http(net.hedera.jsonRpcUrl, { timeout: 60_000 }) });
    const WEIBAR_PER_HBAR = 10n ** 18n; // the relay presents HBAR with 18 decimals; contracts see tinybar

    console.log(`\nDeploying HssSwapSpike via ${net.hedera.jsonRpcUrl} (funded with ${fundHbar} HBAR, gas ${deployGas})…`);
    const deployHash = await wallet.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: [router, whbar, tokenOut, recipient, BigInt(gas)],
      value: BigInt(fundHbar) * WEIBAR_PER_HBAR,
      gas: BigInt(deployGas),
    });
    const deployRcpt = await pub.waitForTransactionReceipt({ hash: deployHash, timeout: 120_000 });
    if (deployRcpt.status !== "success" || !deployRcpt.contractAddress) throw new Error(`deploy failed: ${deployHash}`);
    const address = deployRcpt.contractAddress;
    let found: { contract_id: string } | null = null;
    for (let i = 0; i < 20 && !found; i++) {
      found = await mirror.get<{ contract_id: string }>(`/api/v1/contracts/${address}`);
      if (!found) await sleep(3000);
    }
    if (!found) throw new Error(`contract ${address} not visible on the mirror node yet; re-run with --watch ${address}`);
    contractId = found.contract_id;
    console.log(`  contract ${contractId} (${address})  ${hs("contract", contractId)}`);
    console.log(`  deploy tx ${deployHash}, gas used ${deployRcpt.gasUsed}`);

    const startHash = await wallet.writeContract({
      address,
      abi: artifact.abi,
      functionName: "start",
      args: [BigInt(interval), BigInt(ticks), BigInt(swapOnTick), swapTinybar, BigInt(slippageBps)],
      gas: BigInt(startGas),
    });
    const startRcpt = await pub.waitForTransactionReceipt({ hash: startHash, timeout: 120_000 });
    if (startRcpt.status !== "success") throw new Error(`start() failed: ${startHash}`);
    console.log(`  start(): ${ticks} ticks every ${interval}s, swap ${Number(swapTinybar) / 1e8} HBAR on tick ${swapOnTick}  tx ${startHash}, gas used ${startRcpt.gasUsed}`);
  }

  // ---- watch the mirror node ----
  const deadline = Date.now() + (interval * ticks + 180) * 1000;
  const seen = new Map<string, { name: string; args: Record<string, unknown>; timestamp: string; tx: string }>();
  let done = false;
  console.log("\nWaiting for scheduled executions (mirror node)…");
  while (Date.now() < deadline && !done) {
    const res = await mirror.get<{ logs: LogRow[] }>(`/api/v1/contracts/${contractId}/results/logs?order=asc&limit=100`);
    for (const log of res?.logs ?? []) {
      const key = `${log.transaction_hash}:${log.topics.join()}:${log.data}`;
      if (seen.has(key)) continue;
      try {
        const ev = decodeEventLog({ abi: artifact.abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        const a = ev.args as unknown as Record<string, unknown>;
        seen.set(key, { name: ev.eventName ?? "?", args: a, timestamp: log.timestamp, tx: log.transaction_hash });
        const shown = { ...a };
        if (typeof shown.reason === "string" && shown.reason !== "0x") {
          const ascii = Buffer.from(String(shown.reason).slice(2), "hex").toString("latin1");
          if (/^[\x20-\x7e]+$/.test(ascii)) shown.reason = `${shown.reason} ("${ascii}")`;
        }
        console.log(`  ${log.timestamp}  ${ev.eventName}  ${JSON.stringify(shown, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      } catch {
        /* not ours */
      }
    }
    const events = [...seen.values()];
    const ticked = events.filter((e) => e.name === "TickExecuted").length;
    done = ticked >= ticks || events.some((e) => e.name === "ScheduleFailed");
    if (!done) await sleep(5000);
  }

  // ---- verdict ----
  const events = [...seen.values()];
  const tickEvents = events.filter((e) => e.name === "TickExecuted");
  const scheduled = events.filter((e) => e.name === "Scheduled");
  const swaps = events.filter((e) => e.name === "SwapAttempt");
  const failed = events.filter((e) => e.name === "ScheduleFailed");
  const swapOk = swaps.some((s) => s.args.ok === true);

  const rows: string[] = [];
  for (const s of scheduled) {
    rows.push(`| scheduleCall gas for tick ${s.args.tick} | ${s.args.scheduleGasUsed} gas | measured inside the contract | |`);
    const scheduleId = evmToId(String(s.args.scheduleAddress));
    const sched = await mirror.get<{ executed_timestamp: string | null; consensus_timestamp: string }>(`/api/v1/schedules/${scheduleId}`);
    rows.push(`| schedule for tick ${s.args.tick} | ${scheduleId} | created ${sched?.consensus_timestamp ?? "?"}, executed ${sched?.executed_timestamp ?? "not yet"} | ${hs("schedule", scheduleId)} |`);
  }
  for (const t of tickEvents) {
    const result = await mirror.get<{ gas_used?: number; gas_limit?: number; gas_consumed?: number; from?: string }>(`/api/v1/contracts/results/${t.tx}`);
    const gasNote = result ? `gas used ${result.gas_used ?? "?"} of limit ${result.gas_limit ?? "?"}` : "gas n/a";
    rows.push(`| tick ${t.args.tick} executed | sender ${t.args.sender} | at ${t.args.timestamp} (expected ${t.args.expectedAt}); ${gasNote} | ${hs("transaction", t.tx)} |`);
  }
  const bal = await mirror.get<{ balances: { balance: number }[] }>(`/api/v1/balances?account.id=${contractId}`);
  const left = bal?.balances?.[0]?.balance;
  if (left !== undefined) rows.push(`| contract balance after run | ${left / 1e8} HBAR | funded ${typeof args.watch === "string" ? "?" : fundHbar} HBAR (difference = scheduled-execution fees + swapped HBAR) | |`);
  for (const s of swaps) {
    rows.push(`| swap on tick ${s.args.tick} | ${s.args.ok ? "OK" : "FAILED"} | in ${s.args.amountIn} tinybar, out ${s.args.amountOut}, minOut ${s.args.minOut} | ${hs("transaction", s.tx)} |`);
  }
  const pass = tickEvents.length >= 2 && swapOk && failed.length === 0;
  const md = [
    `### HIP-1215 spike — ${cfg.network} — ${startedAt}`,
    "",
    `Contract ${contractId}: ${hs("contract", contractId!)}`,
    "",
    "| Item | ID / result | Detail | Link |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Verdict: **${pass ? "PASS" : "NOT YET"}** (${tickEvents.length} scheduled executions, swap ${swapOk ? "succeeded" : "did not succeed"}, ${failed.length} schedule failures)`,
  ].join("\n");
  console.log("\n" + md);
  mkdirSync(join(repoRoot, ".verify"), { recursive: true });
  writeFileSync(join(repoRoot, ".verify", "hip1215-spike.md"), md + "\n");
  console.log("\nSaved .verify/hip1215-spike.md (paste into docs/EVIDENCE.md)");
  if (!pass) {
    console.log("\nNot passed yet. If ticks are still pending, re-run later with:  pnpm hedera:spike --watch " + contractId);
    console.log("If the swap failed inside the scheduled call, keep the reason bytes above: Phase 7 then uses the V1-router or check/execute-split fallback.");
  }
  return pass ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
