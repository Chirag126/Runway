// Competing sellers of the same product. The agent scores every seller from its own HCS purchase-receipts (so a
// restart never forgets), picks the best value among the sellers that answered with an acceptable offer, and
// publishes the scores to ENS (buy.sellers) so anyone can see why a seller won.
//   score (0..100) = 100 x usable-extraction rate
//                    - 50 x injection rate (instruction-like text in the body)
//                    - min(20, |reported vol - median of all sellers' latest| / 25 bps)   (disagreement with the market)
//                    - min(10, average settle latency / 1 s)
//   a seller with fewer than 2 purchases is "exploring": it is bought from before any known seller,
//   cheapest first, so every seller gets a fair trial; after that the highest score per USD wins.

export interface SellerReceipt {
  seller: string;
  product: string;
  at: number;
  ok: boolean;
  injection: boolean;
  /** the reported number (dailyVolBps for volatility), when ok */
  value: number | null;
  latencyMs: number | null;
}

export interface SellerScore {
  seller: string;
  buys: number;
  ok: number;
  injections: number;
  score: number;
  /** last reported value, when any */
  last: number | null;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

export function sellerScores(receipts: readonly SellerReceipt[], product: string): Map<string, SellerScore> {
  const rs = receipts.filter((r) => r.product === product);
  const by = new Map<string, SellerReceipt[]>();
  for (const r of rs) by.set(r.seller, [...(by.get(r.seller) ?? []), r]);
  const out = new Map<string, SellerScore>();
  for (const [seller, list] of by) {
    const ok = list.filter((r) => r.ok).length;
    const inj = list.filter((r) => r.injection).length;
    const last = [...list].reverse().find((r) => r.ok && r.value !== null)?.value ?? null;
    // the market: median of every seller's latest value (self included, so one outlier cannot drag the others)
    const all = [...by.values()].map((l) => [...l].reverse().find((r) => r.ok && r.value !== null)?.value).filter((v): v is number => typeof v === "number");
    const m = all.length >= 2 ? median(all) : null;
    const disagreement = last !== null && m !== null ? Math.min(20, Math.abs(last - m) / 25) : 0;
    const lat = list.map((r) => r.latencyMs).filter((v): v is number => typeof v === "number");
    const latency = lat.length ? Math.min(10, lat.reduce((a, b) => a + b, 0) / lat.length / 1000) : 0;
    const score = Math.max(0, Math.round((100 * ok) / list.length - (50 * inj) / list.length - disagreement - latency));
    out.set(seller, { seller, buys: list.length, ok, injections: inj, score, last });
  }
  return out;
}

export interface Candidate<T> {
  seller: string;
  priceUsd6: bigint;
  offer: T;
}

/** Explore sellers with < 2 purchases (cheapest first); otherwise the best score per USD (ties: cheaper). Score 0 never wins. */
export function pickSeller<T>(candidates: readonly Candidate<T>[], scores: Map<string, SellerScore>): { pick: Candidate<T>; why: string } | null {
  if (!candidates.length) return null;
  const byPrice = [...candidates].sort((a, b) => (a.priceUsd6 < b.priceUsd6 ? -1 : a.priceUsd6 > b.priceUsd6 ? 1 : 0));
  const explore = byPrice.find((c) => (scores.get(c.seller)?.buys ?? 0) < 2);
  if (explore) return { pick: explore, why: `exploring ${explore.seller} (${scores.get(explore.seller)?.buys ?? 0} purchases so far)` };
  const value = (c: Candidate<T>) => (scores.get(c.seller)!.score * 1e6) / Math.max(1, Number(c.priceUsd6));
  const ranked = byPrice.filter((c) => scores.get(c.seller)!.score > 0).sort((a, b) => value(b) - value(a));
  if (!ranked.length) return null;
  const p = ranked[0]!;
  return { pick: p, why: `best value: ${p.seller} score ${scores.get(p.seller)!.score} at ${p.priceUsd6} usd6` };
}

/** ENS buy.sellers record: deterministic JSON (sorted sellers, no timestamps), written only when it changes. */
export function scoresRecord(scores: Map<string, SellerScore>, product: string): string {
  const entries = [...scores.values()].sort((a, b) => a.seller.localeCompare(b.seller));
  return JSON.stringify({ product, sellers: Object.fromEntries(entries.map((s) => [s.seller, { score: s.score, buys: s.buys, ok: s.ok, injections: s.injections, last: s.last }])) });
}
