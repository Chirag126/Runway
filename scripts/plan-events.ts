// Readable on-chain events of any RunwayPlan (HashScan shows them as raw hex: the contracts are not verified).
//   pnpm plan:events --plan 0x0d37...94a0 [--limit 10]
// Reads the plan's logs from the mirror node and decodes them with the RunwayPlan ABI: CheckRan (with each
// rule's reason code, e.g. HEARTBEAT_FRESH while the agent is alive), Executed, SwapFailed, CheckScheduled.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@runway/config";
import { PLAN_REASON_CODES } from "@runway/core";
import { decodeEventLog, type Abi, type Hex } from "viem";
import { loadRepoEnv, parseArgs, repoRoot } from "./lib/env.js";

const args = parseArgs(process.argv.slice(2));
loadRepoEnv();
const cfg = loadConfig("scripts");
const plan = String(args.plan ?? "");
if (!/^0x[0-9a-fA-F]{40}$/.test(plan) && !/^0\.0\.\d+$/.test(plan)) {
  console.error("usage: pnpm plan:events --plan <0x address or 0.0.x> [--limit 10]");
  process.exit(2);
}
const abi = (JSON.parse(readFileSync(join(repoRoot, "contracts", "out", "RunwayPlan.sol", "RunwayPlan.json"), "utf8")) as { abi: Abi }).abi;
const mirror = cfg.constants.hedera.mirrorUrl.replace(/\/$/, "");
const limit = Number(args.limit ?? 10);
const r = await fetch(`${mirror}/api/v1/contracts/${plan}/results/logs?order=desc&limit=${limit}`);
if (!r.ok) {
  console.error(`mirror answered HTTP ${r.status}`);
  process.exit(1);
}
const { logs } = (await r.json()) as { logs: { timestamp: string; data: Hex; topics: Hex[]; transaction_hash: string }[] };
const usd = (e8: unknown) => `$${(Number(e8) / 1e8).toFixed(5)}`;
console.log(`\nRunwayPlan ${plan}: last ${logs.length} event(s), newest first\n`);
for (const l of logs) {
  const at = new Date(Number(l.timestamp.split(".")[0]) * 1000).toISOString().replace(".000Z", "Z");
  let line = "(unknown event)";
  try {
    const ev = decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
    const a = ev.args as Record<string, unknown>;
    if (ev.eventName === "CheckRan") {
      const codes = (a.ruleCodes as readonly number[]).map((c) => PLAN_REASON_CODES[Number(c)] ?? String(c));
      line = `CheckRan #${a.checkNo}  price ${a.priceValid ? usd(a.priceE8) : "INVALID"}  rules: ${codes.join(", ")}`;
    } else if (ev.eventName === "Executed") {
      line = `EXECUTED #${a.checkNo}  sold ${(Number(a.amountInTinybar) / 1e8).toFixed(4)} HBAR -> ${(Number(a.amountOutUsd6) / 1e6).toFixed(4)} USD  (tranche ${a.tranche})`;
    } else if (ev.eventName === "CheckScheduled") {
      line = `CheckScheduled #${a.checkNo}  next at ${new Date(Number(a.expirySecond) * 1000).toISOString().replace(".000Z", "Z")}`;
    } else {
      line = `${ev.eventName} ${JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`.slice(0, 200);
    }
  } catch {
    /* not in the RunwayPlan ABI */
  }
  console.log(`  ${at}  ${line}`);
}
console.log(`\n  HashScan: ${cfg.constants.hedera.hashscanUrl}/contract/${plan}`);
