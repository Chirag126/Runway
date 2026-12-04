// The example seller's product: realized daily volatility of HBAR/USD from the Hedera mirror node's public
// network exchange rate (the hourly HBAR/USD rate the network uses for fees), sampled once per day. Real data,
// no API key; a reference implementation of a seller, not investment-grade data (disclosed in the response).

export interface RatePoint {
  /** unix seconds */
  at: number;
  /** USD cents per HBAR, as cent_equivalent / hbar_equivalent */
  centsPerHbar: number;
}

/** Standard deviation of daily log returns, in bps (rounded). Needs at least 3 points. */
export function dailyVolBps(points: readonly RatePoint[]): number {
  const p = [...points].sort((a, b) => a.at - b.at).filter((x) => x.centsPerHbar > 0);
  if (p.length < 3) throw new Error("need at least 3 daily rates");
  const r: number[] = [];
  for (let i = 1; i < p.length; i++) r.push(Math.log(p[i]!.centsPerHbar / p[i - 1]!.centsPerHbar));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.round(Math.sqrt(variance) * 10_000);
}

type FetchJson = (url: string) => Promise<unknown>;

/** Daily samples over the last `days` days from GET /api/v1/network/exchangerate?timestamp=<sec>. */
export async function fetchDailyRates(mirrorUrl: string, nowSec: number, days = 8, getJson: FetchJson = async (u) => (await fetch(u, { signal: AbortSignal.timeout(10_000) })).json()): Promise<RatePoint[]> {
  const out: RatePoint[] = [];
  for (let d = days - 1; d >= 0; d--) {
    const ts = nowSec - d * 86_400;
    const j = (await getJson(`${mirrorUrl}/api/v1/network/exchangerate?timestamp=${ts}`)) as { current_rate?: { cent_equivalent?: number; hbar_equivalent?: number } };
    const c = j.current_rate;
    if (c?.cent_equivalent && c.hbar_equivalent) out.push({ at: ts, centsPerHbar: c.cent_equivalent / c.hbar_equivalent });
  }
  return out;
}
