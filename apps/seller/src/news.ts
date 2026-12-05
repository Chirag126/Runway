// The example seller's news product (news category): live HBAR/Hedera headlines from the GDELT DOC 2.0 API
// (https://api.gdeltproject.org/api/v2/doc/doc, free, no key; mode=ArtList, format=json, timespan, maxrecords,
// sort=datedesc, OR blocks in parentheses), reduced to NUMBERS ONLY: article count, a transparent lexicon
// sentiment over the titles, and a risk level. Headlines never leave the seller; buyers get a hash of them.
// Reference data for Runway, not investment advice (disclosed in the response).
import { keccak256 } from "@runway/core";

export const GDELT_URL = "https://api.gdeltproject.org/api/v2/doc/doc";
export const NEWS_QUERY = "(hedera OR hbar OR hashgraph)";

export interface Article {
  title: string;
  seendate?: string;
  domain?: string;
}

const NEG = ["hack", "hacked", "exploit", "exploited", "drain", "drained", "stolen", "theft", "lawsuit", "sued", "sec charges", "fraud", "crash", "crashes", "plunge", "plunges", "dump", "dumps", "selloff", "sell-off", "outage", "halt", "halted", "delist", "delisted", "bankrupt", "insolvent", "investigation", "probe", "ban", "banned", "vulnerability", "slump", "tumble", "tumbles", "liquidation", "liquidations"];
const POS = ["partnership", "partners", "launch", "launches", "launched", "approval", "approved", "etf", "integration", "integrates", "adopt", "adopts", "adoption", "surge", "surges", "rally", "rallies", "soar", "soars", "record high", "upgrade", "listing", "listed", "growth", "milestone", "expands", "breakout", "gains"];

function hits(title: string, words: readonly string[]): number {
  const t = ` ${title.toLowerCase().replace(/[^a-z0-9\- ]+/g, " ")} `;
  return words.reduce((n, w) => n + (t.includes(` ${w} `) ? 1 : 0), 0);
}

export interface NewsNumbers {
  product: "hbar-news";
  articles: number;
  negative: number;
  positive: number;
  /** (positive - negative) / max(1, articles), in bps: -10000..10000 */
  sentimentBps: number;
  /** extra HBAR shock a buyer should stress for: 0, 1000 (elevated) or 2000 (high), bps */
  riskBps: number;
  headlinesHash: string;
}

/**
 * Numbers-only digest of a GDELT ArtList answer. GDELT answers `{}` when nothing matched in the window: that is
 * a real answer (zero articles, no extra risk), not an error. Throws on any other answer without `articles`.
 */
export function digest(json: unknown): NewsNumbers {
  const empty = !!json && typeof json === "object" && !Array.isArray(json) && Object.keys(json).length === 0;
  const arts = empty ? [] : (json as { articles?: unknown })?.articles;
  if (!Array.isArray(arts)) throw new Error("GDELT answer has no articles array");
  const titles = arts.map((a) => (a && typeof (a as Article).title === "string" ? (a as Article).title : "")).filter(Boolean);
  let negative = 0;
  let positive = 0;
  for (const t of titles) {
    const n = hits(t, NEG);
    const p = hits(t, POS);
    if (n > p) negative++;
    else if (p > n) positive++;
  }
  const articles = titles.length;
  const sentimentBps = Math.round(((positive - negative) * 10_000) / Math.max(1, articles));
  const negShare = articles ? negative / articles : 0;
  const riskBps = articles >= 3 && negShare >= 0.4 ? 2000 : articles >= 3 && negShare >= 0.2 ? 1000 : 0;
  const headlinesHash = keccak256(titles.join("\n"));
  return { product: "hbar-news", articles, negative, positive, sentimentBps, riskBps, headlinesHash };
}

export function gdeltUrl(timespan = "24h", max = 75): string {
  const q = new URLSearchParams({ query: NEWS_QUERY, mode: "ArtList", format: "json", timespan, maxrecords: String(max), sort: "datedesc" });
  return `${GDELT_URL}?${q}`;
}
