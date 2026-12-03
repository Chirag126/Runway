#!/usr/bin/env node
// Dependency-free secret scanner used by the pre-commit hook and CI.
//   node scripts/secret-scan.mjs --staged   scan files staged for commit (hook)
//   node scripts/secret-scan.mjs --all      scan every tracked file
//   node scripts/secret-scan.mjs <files..>  scan given files
// Matched values are never printed. A line can opt out with the marker
// `secret-scan:allow` (use only for documented, non-secret test data).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOW_MARKER = "secret-scan:allow";

/** Files that must never be committed, whatever they contain. */
const FORBIDDEN_FILE_RULES = [
  { id: "env-file", test: (name) => /^\.env(\..+)?$/.test(name) && name !== ".env.example" },
  { id: "key-file", test: (name) => /\.(pem|key|p12|pfx)$/i.test(name) || /^id_(rsa|ed25519|ecdsa)$/.test(name) },
];

/** Content rules. Each regex runs per line. */
const CONTENT_RULES = [
  // DER-encoded Hedera private keys (ECDSA secp256k1 and ED25519).
  { id: "der-ecdsa-private-key", re: /3030020100300706052b8104000a04220420[0-9a-f]{64}/i },
  { id: "der-ed25519-private-key", re: /302e020100300506032b657004220420[0-9a-f]{64}/i },
  // 32-byte hex assigned to something that looks like a key or secret.
  {
    id: "hex-private-key-assignment",
    re: /(private[_-]?key|priv[_-]?key|secret|mnemonic|seed|signer[_-]?key)["']?\s*[:=]\s*["']?(0x)?[0-9a-f]{64}(?![0-9a-f])/i,
  },
  { id: "pem-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "llm-api-key", re: /\bsk-(ant-)?[A-Za-z0-9_-]{24,}/ },
  { id: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { id: "alchemy-url-with-key", re: /alchemy\.com\/v2\/[A-Za-z0-9_-]{20,}/i },
  // Any *_KEY / *_PAT / *_TOKEN / *_SECRET env-style assignment with a long value.
  {
    id: "env-secret-assignment",
    re: /^\s*(export\s+)?[A-Z0-9_]*(PRIVATE_KEY|API_KEY|_PAT|_TOKEN|_SECRET)\s*=\s*["']?[^\s"'#]{16,}/,
  },
];

/**
 * Scan one file's text. Returns findings without the matched value.
 * @param {string} text
 * @param {string} path
 * @returns {{path: string, line: number, rule: string}[]}
 */
export function scanText(text, path) {
  const findings = [];
  const name = basename(path);
  for (const rule of FORBIDDEN_FILE_RULES) {
    if (rule.test(name)) findings.push({ path, line: 0, rule: rule.id });
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((lineText, i) => {
    if (lineText.includes(ALLOW_MARKER)) return;
    for (const rule of CONTENT_RULES) {
      if (rule.re.test(lineText)) findings.push({ path, line: i + 1, rule: rule.id });
    }
  });
  return findings;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function isProbablyBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function listTargets(argv) {
  if (argv.includes("--staged")) {
    const out = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]);
    return { mode: "staged", files: out.split("\0").filter(Boolean) };
  }
  if (argv.includes("--all")) {
    const out = git(["ls-files", "-z"]);
    return { mode: "all", files: out.split("\0").filter(Boolean) };
  }
  return { mode: "files", files: argv.filter((a) => !a.startsWith("--")) };
}

function readTarget(mode, file) {
  if (mode === "staged") {
    // Scan the staged blob, not the working copy.
    return execFileSync("git", ["show", `:${file}`], { maxBuffer: 64 * 1024 * 1024 });
  }
  return readFileSync(file);
}

function main() {
  const { mode, files } = listTargets(process.argv.slice(2));
  const findings = [];
  for (const file of files) {
    let buf;
    try {
      buf = readTarget(mode, file);
    } catch {
      continue; // deleted or unreadable
    }
    if (isProbablyBinary(buf)) {
      findings.push(...scanText("", file)); // still apply file-name rules
      continue;
    }
    findings.push(...scanText(buf.toString("utf8"), file));
  }
  if (findings.length === 0) {
    console.log(`secret-scan: ${files.length} file(s) clean`);
    return 0;
  }
  console.error("secret-scan: BLOCKED. Possible secrets found (values not shown):");
  for (const f of findings) {
    console.error(`  ${f.path}${f.line ? `:${f.line}` : ""}  [${f.rule}]`);
  }
  console.error("Move secrets to .env (git-ignored). If this is non-secret test data, add `secret-scan:allow` on that line.");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
