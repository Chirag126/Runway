// Read-only check of every external dependency Runway relies on, for the selected NETWORK.
//   pnpm verify:network            (reads .env at the repo root)
// Writes .verify/<network>-latest.md (paste into docs/EVIDENCE.md) and exits 1 if anything FAILs.
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "@runway/config";
import { checkEns, checkHedera, checkNpm, checkOracle, checkSaucerSwap, checkTokensAndAccounts, checkX402 } from "./verify/checks.js";
import { renderConsole, renderMarkdown, summarize, type CheckResult } from "./verify/report.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<number> {
  const envFile = join(repoRoot, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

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
