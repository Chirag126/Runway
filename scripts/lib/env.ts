// Shared by every local script: find the repo root and load its .env (names logged, never values).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "@runway/config";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadRepoEnv(): { found: boolean; names: string[] } {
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
  return { found: dot.found, names: dot.names };
}

/** Tiny argv parser: --flag, --key value, --key=value. */
export function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
    if (v !== undefined) out[k] = v;
    else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) out[k] = argv[++i]!;
    else out[k] = true;
  }
  return out;
}
