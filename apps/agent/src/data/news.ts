// The news product (news category), bought with x402 like the volatility signal. Same isolation rules: the raw
// body never reaches the LLM, HCS or ENS; only these validated numbers leave this module, and any instruction-like
// text in the body is flagged (and dropped). News can only make the decision MORE cautious: its riskBps is added to
// the default -30% stress, never subtracted.
import { z } from "zod";
import { looksLikeInjection } from "./signal.js";
import { STRESS_DROP_BPS } from "@runway/core";

export const NEWS_PRODUCT = "hbar-news";

export interface NewsSignal {
  product: typeof NEWS_PRODUCT;
  articles: number;
  sentimentBps: number;
  /** extra HBAR shock to stress for, bps (0..3000) */
  riskBps: number;
  asOf: number;
  validForSec: number;
}

const numbers = z
  .object({
    product: z.literal(NEWS_PRODUCT),
    articles: z.number().int().min(0).max(1000),
    sentimentBps: z.number().int().min(-10_000).max(10_000),
    riskBps: z.number().int().min(0).max(3000),
    asOf: z.number().int().positive(),
    validForSec: z.number().int().min(60).max(86_400),
  })
  .strip();

function strings(v: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 200) return;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out, depth + 1);
}

export type NewsExtraction = { ok: true; signal: NewsSignal; injectionStripped: boolean } | { ok: false; error: string; injectionStripped: boolean };

export function extractNews(body: unknown, nowSec: number, maxBytes = 16_384): NewsExtraction {
  let json: unknown = body;
  if (typeof body === "string") {
    if (body.length > maxBytes) return { ok: false, error: `body over ${maxBytes} bytes`, injectionStripped: false };
    try {
      json = JSON.parse(body);
    } catch {
      return { ok: false, error: "not JSON", injectionStripped: looksLikeInjection(body) };
    }
  }
  const all: string[] = [];
  strings(json, all);
  const injectionStripped = all.some(looksLikeInjection);
  const r = numbers.safeParse(json);
  if (!r.success) return { ok: false, error: `${r.error.issues[0]?.path.join(".") || "root"}: ${r.error.issues[0]?.message ?? "invalid"}`, injectionStripped };
  if (r.data.asOf > nowSec + 300) return { ok: false, error: "asOf is in the future", injectionStripped };
  return { ok: true, signal: r.data as NewsSignal, injectionStripped };
}

export function newsFresh(s: NewsSignal | null, nowSec: number): boolean {
  return !!s && nowSec - s.asOf <= s.validForSec;
}

/** Stress for the decision: the volatility stress (or -30%), raised by fresh news risk. Never below -30%, max -90%. */
export function combinedStress(volStressBps: number | undefined, news: NewsSignal | null, nowSec: number): number | undefined {
  const fresh = newsFresh(news, nowSec) ? news!.riskBps : 0;
  if (volStressBps === undefined && fresh === 0) return undefined;
  return Math.min(9000, Math.max(volStressBps ?? STRESS_DROP_BPS, STRESS_DROP_BPS + fresh));
}

/** What the LLM sees about the news: numbers only. */
export function newsContext(news: NewsSignal | null, nowSec: number) {
  if (!newsFresh(news, nowSec)) return { news: "none fresh" };
  const n = news!;
  return { news: { articles_recent: n.articles, sentiment_pct: n.sentimentBps / 100, extra_stress_pct: n.riskBps / 100, as_of: new Date(n.asOf * 1000).toISOString() } };
}
