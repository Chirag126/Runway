// Read-only check of every external dependency Runway relies on, for the selected NETWORK.
//   pnpm verify:network            (reads .env at the repo root)
// Writes .verify/<network>-latest.md (paste into docs/EVIDENCE.md) and exits 1 if anything FAILs.
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, loadDotEnv } from "@runway/config";
import { checkEns, checkHedera, checkNpm, checkOracle, checkSaucerSwap, checkTokensAndAccounts, checkX402 } from "./verify/checks.js";
import { renderConsole, renderMarkdown, summarize, type CheckResult } from "./verify/report.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<number> {
  const envFile = join(repoRoot, ".env");
  const dot = loadDotEnv(envFile);
  if (dot.found) {
    console.log(`.env: ${envFile} (${dot.encoding}, ${dot.names.length} variables)`);
    if (dot.skipped.length) console.log(`  already set in your shell, kept: ${dot.skipped.join(", ")}`);
  } else {
    console.error(`.env not found at ${envFile}`);
    for (const alt of [".env.txt", ".env.example.txt", "env"]) {
      if (existsSync(join(repoRoot, alt))) console.error(`  found ${alt} instead: rename it to .env (Windows may hide the .txt extension)`);
    }
    console.error("  create it with:  Copy-Item .env.example .env   then fill in the values");
  }

  let cfg;
  try {
    cfg = loadConfig("verify");
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      if (e.missing.includes("NETWORK") && dot.found && !dot.names.includes("NETWORK")) {
        console.error(`  ${envFile} has no NETWORK line. Add:  NETWORK=testnet`);
      }
      return 2;
    }
    throw e;
  }

  const at = new Date().toISOString();
  console.log(`Runway verify — network ${cfg.network} — ${at}`);
  const results: CheckResult[] = [];
  // Sequential on purpose: gentle on public endpoints, deterministic output order.
  await checkHedera(cfg, results);
  await checkOracle(cfg, results);
  await checkSaucerSwap(cfg, results);
  await checkTokensAndAccounts(cfg, results);
  await checkX402(cfg, results);
  await checkEns(cfg, results);
  await checkNpm(repoRoot, results);

  console.log(renderConsole(results));
  const s = summarize(results);
  console.log(`\nSummary: ${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.pending} pending`);

  const dir = join(repoRoot, ".verify");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${cfg.network}-latest.md`), renderMarkdown(results, { network: cfg.network, at }));
  writeFileSync(join(dir, `${cfg.network}-latest.json`), JSON.stringify({ network: cfg.network, at, results }, null, 2));
  console.log(`Report: .verify/${cfg.network}-latest.md (paste into docs/EVIDENCE.md)`);
  return s.fail > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
