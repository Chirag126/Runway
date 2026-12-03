// Pure helpers for scripts/verify-network: result model, ABI word decoding, report rendering.
// No network or third-party imports, so it is unit-tested directly.

export type Status = "pass" | "warn" | "fail" | "pending";

export interface CheckResult {
  group: string;
  name: string;
  status: Status;
  detail: string;
  /** What we do instead if this is not green. */
  fallback?: string;
}

export const ICON: Record<Status, string> = { pass: "PASS", warn: "WARN", fail: "FAIL", pending: "TODO" };

export function summarize(results: CheckResult[]): Record<Status, number> {
  const s: Record<Status, number> = { pass: 0, warn: 0, fail: 0, pending: 0 };
  for (const r of results) s[r.status]++;
  return s;
}

export function renderConsole(results: CheckResult[]): string {
  const lines: string[] = [];
  let group = "";
  for (const r of results) {
    if (r.group !== group) {
      group = r.group;
      lines.push("", `== ${group}`);
    }
    lines.push(`  [${ICON[r.status]}] ${r.name}: ${r.detail}`);
    if (r.fallback && r.status !== "pass") lines.push(`         fallback: ${r.fallback}`);
  }
  return lines.join("\n");
}

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderMarkdown(results: CheckResult[], meta: { network: string; at: string }): string {
  const s = summarize(results);
  const out = [
    `### Verify run — ${meta.network} — ${meta.at}`,
    "",
    `Summary: ${s.pass} pass · ${s.warn} warn · ${s.fail} fail · ${s.pending} pending`,
    "",
    "| Group | Check | Status | Detail | Fallback |",
    "|---|---|---|---|---|",
    ...results.map(
      (r) => `| ${mdCell(r.group)} | ${mdCell(r.name)} | ${ICON[r.status]} | ${mdCell(r.detail)} | ${mdCell(r.status === "pass" ? "" : (r.fallback ?? ""))} |`,
    ),
  ];
  return out.join("\n") + "\n";
}

// ---- minimal ABI helpers (static types only) ----

export function pad32(hexNo0x: string): string {
  if (hexNo0x.length > 64) throw new Error("value wider than 32 bytes");
  return hexNo0x.padStart(64, "0");
}

export function encodeAddress(addr: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error(`bad address ${addr}`);
  return pad32(addr.slice(2).toLowerCase());
}

export function encodeUint(n: bigint | number): string {
  const v = BigInt(n);
  if (v < 0n) throw new Error("negative uint");
  return pad32(v.toString(16));
}

/** Split 0x-prefixed return data into 32-byte words as unsigned bigints. */
export function words(data: string): bigint[] {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (hex.length % 64 !== 0) throw new Error(`return data not word-aligned (${hex.length / 2} bytes)`);
  const out: bigint[] = [];
  for (let i = 0; i < hex.length; i += 64) out.push(BigInt("0x" + hex.slice(i, i + 64)));
  return out;
}

export function toInt256(u: bigint): bigint {
  return u >= 1n << 255n ? u - (1n << 256n) : u;
}

export function wordToAddress(w: bigint): string {
  return "0x" + w.toString(16).padStart(40, "0").slice(-40);
}

export interface RoundData {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
}

export function decodeLatestRoundData(data: string): RoundData {
  const w = words(data);
  if (w.length < 5) throw new Error("latestRoundData: expected 5 words");
  return { roundId: w[0]!, answer: toInt256(w[1]!), startedAt: w[2]!, updatedAt: w[3]!, answeredInRound: w[4]! };
}

/** Decode a single dynamic `string` return value. */
export function decodeString(data: string): string {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  const offset = Number(BigInt("0x" + hex.slice(0, 64)));
  const len = Number(BigInt("0x" + hex.slice(offset * 2, offset * 2 + 64)));
  const start = offset * 2 + 64;
  return Buffer.from(hex.slice(start, start + len * 2), "hex").toString("utf8");
}

/** Format an integer price with `decimals` into a fixed-point string (no floats). */
export function formatFixed(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${v / base}${decimals ? "." + frac : ""}`;
}

export function freshnessStatus(ageSec: number, maxAgeSec: number): Status {
  if (ageSec < 0) return "warn"; // clock skew
  return ageSec <= maxAgeSec ? "pass" : "warn";
}

export function humanAge(sec: number): string {
  if (sec < 120) return `${Math.round(sec)} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  if (sec < 172_800) return `${(sec / 3600).toFixed(1)} h`;
  return `${(sec / 86_400).toFixed(1)} d`;
}

/** Major version of a semver range like "^4.1.0" or "4.x"; null for workspace/other protocols. */
export function rangeMajor(range: string): number | null {
  const m = /^[\^~>=<\s]*v?(\d+)/.exec(range);
  return m ? Number(m[1]) : null;
}

/** Does a facilitator /supported response advertise the exact scheme on our CAIP-2 network? */
export function supportsNetwork(body: unknown, caip2: string): { ok: boolean; schemes: string[] } {
  const kinds = (body as { kinds?: { scheme?: string; network?: string }[] })?.kinds;
  if (!Array.isArray(kinds)) return { ok: false, schemes: [] };
  const matching = kinds.filter((k) => k.network === caip2);
  return { ok: matching.some((k) => k.scheme === "exact"), schemes: matching.map((k) => String(k.scheme)) };
}
