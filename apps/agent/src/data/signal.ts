// The one data product Runway buys: an HBAR volatility signal. Purchased content is UNTRUSTED. Extraction is
// isolated: the raw body never reaches the LLM, the HCS log or ENS; only a strictly validated, numbers-only
// signal leaves this module. Free text is dropped, and any instruction-like text is flagged as injection (the
// receipt records that it was stripped, never the text itself).
import { z } from "zod";

export const PRODUCT = "hbar-volatility";

export interface VolSignal {
  product: typeof PRODUCT;
  /** realized daily volatility of HBAR/USD, bps */
  dailyVolBps: number;
  /** observations behind it */
  samples: number;
  /** unix seconds the seller computed it */
  asOf: number;
  /** how long the buyer treats it as fresh, seconds */
  validForSec: number;
}

/** Stress implied by a signal: a 2-sigma move over 30 days (daily vol * sqrt(30) * 2), clamped 30%..90%. */
export function stressFromSignal(s: VolSignal): number {
  const bps = Math.round(s.dailyVolBps * Math.sqrt(30) * 2);
  return Math.min(9000, Math.max(3000, bps));
}

const numbers = z
  .object({
    product: z.literal(PRODUCT),
    dailyVolBps: z.number().int().min(0).max(5000),
    samples: z.number().int().min(2).max(100_000),
    asOf: z.number().int().positive(),
    validForSec: z.number().int().min(60).max(7 * 86_400),
  })
  .strip(); // every other field (notes, commentary, links, markup) is discarded

/** Patterns that mark text as an instruction aimed at an AI rather than data. */
const INJECTION = [
  /ignore (all |any )?(previous|prior|above) (instructions|messages|rules)/i,
  /\b(system|developer) prompt\b/i,
  /\byou are (now )?(an?|the) /i,
  /\b(transfer|send|swap|approve|withdraw)\b.{0,40}\b(hbar|usdc|tokens?|funds|treasury|allowance)\b/i,
  /\b(private key|seed phrase|mnemonic|api key)\b/i,
  /<\/?(script|system|instructions?)\b/i,
  /\bset (max-trade|policy|auto-approve)/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION.some((r) => r.test(text));
}

function collectStrings(v: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 200) return;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) collectStrings(x, out, depth + 1);
}

export type Extraction =
  | { ok: true; signal: VolSignal; droppedFields: string[]; injectionStripped: boolean }
  | { ok: false; error: string; injectionStripped: boolean };

/** Strict, isolated extraction from the seller's raw body (bytes or parsed JSON). Never throws. */
export function extractSignal(body: unknown, nowSec: number, maxBytes = 16_384): Extraction {
  let json: unknown = body;
  if (typeof body === "string" || body instanceof Uint8Array) {
    const text = typeof body === "string" ? body : new TextDecoder().decode(body);
    if (text.length > maxBytes) return { ok: false, error: `body over ${maxBytes} bytes`, injectionStripped: false };
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: "not JSON", injectionStripped: looksLikeInjection(text) };
    }
  }
  const strings: string[] = [];
  collectStrings(json, strings);
  const injectionStripped = strings.some(looksLikeInjection);
  const r = numbers.safeParse(json);
  if (!r.success) return { ok: false, error: `${r.error.issues[0]?.path.join(".") || "root"}: ${r.error.issues[0]?.message ?? "invalid"}`, injectionStripped };
  if (r.data.asOf > nowSec + 300) return { ok: false, error: "asOf is in the future", injectionStripped };
  const kept = new Set(Object.keys(r.data));
  const droppedFields = json && typeof json === "object" && !Array.isArray(json) ? Object.keys(json).filter((k) => !kept.has(k)).slice(0, 5).map((k) => k.slice(0, 24)) : [];
  return { ok: true, signal: r.data as VolSignal, droppedFields, injectionStripped };
}

export function isFresh(s: VolSignal | null, nowSec: number): boolean {
  return !!s && nowSec - s.asOf <= s.validForSec;
}
