import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export type DotEnvEncoding = "utf-8" | "utf-8 with BOM" | "utf-16le" | "utf-16be";

export interface DotEnvResult {
  path: string;
  found: boolean;
  encoding?: DotEnvEncoding;
  /** Variable names read from the file (never values). */
  names: string[];
  /** Names that were already set in the process environment and therefore not overwritten. */
  skipped: string[];
}

/** Decode a .env file saved by any common Windows editor (UTF-8 with/without BOM, UTF-16 from PowerShell 5). */
export function decodeEnvFile(buf: Buffer): { text: string; encoding: DotEnvEncoding } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf16le"), encoding: "utf-16le" };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return { text: swapped.toString("utf16le"), encoding: "utf-16be" };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString("utf8"), encoding: "utf-8 with BOM" };
  }
  return { text: buf.toString("utf8"), encoding: "utf-8" };
}

/** Parse .env text into name/value pairs. Tolerates CRLF line endings and stray BOMs. */
export function parseEnvText(text: string): Record<string, string> {
  const clean = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const parsed = parseEnv(clean) as Record<string, string>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) out[k.replace(/^﻿/, "").trim()] = v;
  return out;
}

/**
 * Load a .env file into `target` (default process.env) without overwriting variables that are
 * already set to a non-empty value. Returns names only, so callers can log safely.
 */
export function loadDotEnv(path: string, target: Record<string, string | undefined> = process.env): DotEnvResult {
  if (!existsSync(path)) return { path, found: false, names: [], skipped: [] };
  const { text, encoding } = decodeEnvFile(readFileSync(path));
  const vars = parseEnvText(text);
  const skipped: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    const current = target[k];
    if (current !== undefined && current.trim() !== "") {
      skipped.push(k);
      continue;
    }
    target[k] = v;
  }
  return { path, found: true, encoding, names: Object.keys(vars), skipped };
}
