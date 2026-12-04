// Stress scenarios, all expressed relative to the current guarded price p0 (so a plan is tested where it will run):
//   synthetic: gap -30% and hold, slow bleed -50% over 14 days, crash -40% in 6 h and V-recovery, sideways chop
//              +-10%, crash -35% with the agent dead (FALLBACK rules), and a crash with a 6 h oracle gap.
//   historical: the worst 14-day drawdown of HBAR/USD in the past 365 days from CoinGecko (Demo API: daily data
//              for the year, hourly for the window), rescaled so its first price equals p0. DISCLOSED: one window,
//              chosen by drawdown, past 365 days only (Demo plan limit), CoinGecko aggregate price, not the oracle.
import type { PricePoint } from "./sim.js";

export interface Scenario {
  id: string;
  title: string;
  /**
   * crash: the plan must sell, within its slippage allowance vs holding; recovery: selling near the low is the cost of
   * insurance, so only bounded regret is required; chop: the plan must not overtrade.
   */
  kind: "crash" | "recovery" | "chop";
  agentAlive: boolean;
  path: PricePoint[];
  source: "synthetic" | "coingecko";
}

const H = 3600;
const D = 86_400;
const at = (p0: bigint, ratioBps: number) => (p0 * BigInt(Math.round(ratioBps))) / 10_000n;

/** Linear segments between (t, ratio bps) knots, sampled every `step` seconds. */
function piecewise(p0: bigint, knots: [number, number][], step = H): PricePoint[] {
  const out: PricePoint[] = [];
  for (let i = 1; i < knots.length; i++) {
    const [t0, r0] = knots[i - 1]!;
    const [t1, r1] = knots[i]!;
    for (let t = t0; t < t1; t += step) out.push({ t, priceE8: at(p0, r0 + ((r1 - r0) * (t - t0)) / (t1 - t0)) });
  }
  const [tl, rl] = knots[knots.length - 1]!;
  out.push({ t: tl, priceE8: at(p0, rl) });
  return out;
}

export function syntheticScenarios(p0: bigint): Scenario[] {
  const gapDown = piecewise(p0, [[0, 10_000], [H, 10_000], [H + 1, 7_000], [3 * D, 7_000]]);
  const bleed = piecewise(p0, [[0, 10_000], [14 * D, 5_000]]);
  const vShape = piecewise(p0, [[0, 10_000], [6 * H, 6_000], [30 * H, 9_500], [3 * D, 9_500]]);
  const chop: PricePoint[] = [];
  for (let t = 0; t <= 7 * D; t += H) chop.push({ t, priceE8: at(p0, 10_000 + 1_000 * Math.sin((2 * Math.PI * t) / D)) });
  const dead = piecewise(p0, [[0, 10_000], [12 * H, 6_500], [3 * D, 6_500]]);
  const gap = piecewise(p0, [[0, 10_000], [6 * H, 6_500], [3 * D, 6_500]]).map((p) => ({ ...p, ...(p.t >= 2 * H && p.t < 8 * H ? { invalid: true } : {}) }));
  return [
    { id: "gap-30", title: "Gap down 30% and hold 3 days", kind: "crash", agentAlive: true, path: gapDown, source: "synthetic" },
    { id: "bleed-50", title: "Slow bleed to -50% over 14 days", kind: "crash", agentAlive: true, path: bleed, source: "synthetic" },
    { id: "v-40", title: "Crash -40% in 6 h, recover to -5% within a day", kind: "recovery", agentAlive: true, path: vShape, source: "synthetic" },
    { id: "chop-10", title: "Sideways chop +-10% for 7 days", kind: "chop", agentAlive: true, path: chop, source: "synthetic" },
    { id: "dead-35", title: "Crash -35% while the agent is silent (fallback)", kind: "crash", agentAlive: false, path: dead, source: "synthetic" },
    { id: "oracle-gap", title: "Crash -35% with a 6 h oracle outage", kind: "crash", agentAlive: true, path: gap, source: "synthetic" },
  ];
}

/** CoinGecko [ms, price] pairs -> the worst `windowDays` drawdown window start (ms). Pure. */
export function worstWindow(daily: readonly [number, number][], windowDays = 14): { startMs: number; endMs: number; drawdownBps: number } {
  if (daily.length < windowDays + 1) throw new Error("not enough daily prices");
  let best = { startMs: daily[0]![0], endMs: daily[windowDays]![0], drawdownBps: 0 };
  for (let i = 0; i + windowDays < daily.length; i++) {
    const start = daily[i]![1];
    let min = start;
    for (let j = i; j <= i + windowDays; j++) min = Math.min(min, daily[j]![1]);
    const dd = Math.round(((start - min) / start) * 10_000);
    if (dd > best.drawdownBps) best = { startMs: daily[i]![0], endMs: daily[i + windowDays]![0], drawdownBps: dd };
  }
  return best;
}

/** Hourly CoinGecko prices for the window -> a path rescaled to start at p0. Pure. */
export function historicalScenario(p0: bigint, hourly: readonly [number, number][], w: { startMs: number; endMs: number; drawdownBps: number }): Scenario {
  const pts = hourly.filter(([ms]) => ms >= w.startMs && ms <= w.endMs);
  if (pts.length < 24) throw new Error("not enough hourly prices in the window");
  const first = pts[0]![1];
  const t0 = pts[0]![0];
  const path = pts.map(([ms, px]) => ({ t: Math.round((ms - t0) / 1000), priceE8: at(p0, (px / first) * 10_000) }));
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return {
    id: "hist-worst-14d",
    title: `HBAR ${day(w.startMs)}..${day(w.endMs)} (worst 14-day drawdown in the past year: -${(w.drawdownBps / 100).toFixed(1)}%, CoinGecko, rescaled)`,
    // ended well below where it started -> a crash to protect against; otherwise a dip that recovered
    kind: pts[pts.length - 1]![1] <= first * 0.85 ? "crash" : "recovery",
    agentAlive: true,
    path,
    source: "coingecko",
  };
}

type GetJson = (url: string, headers: Record<string, string>) => Promise<unknown>;

/** Fetch the historical scenario from the CoinGecko Demo API (daily for 365 days, then hourly for the window). */
export async function fetchHistorical(p0: bigint, apiKey: string, nowSec: number, getJson: GetJson): Promise<Scenario> {
  const base = "https://api.coingecko.com/api/v3/coins/hedera-hashgraph/market_chart/range?vs_currency=usd";
  const headers = { "x-cg-demo-api-key": apiKey, accept: "application/json" };
  const from = nowSec - 364 * D;
  const daily = (await getJson(`${base}&from=${from}&to=${nowSec}&interval=daily`, headers)) as { prices?: [number, number][] };
  if (!daily.prices?.length) throw new Error("CoinGecko returned no daily prices");
  const w = worstWindow(daily.prices);
  const hourly = (await getJson(`${base}&from=${Math.floor(w.startMs / 1000)}&to=${Math.floor(w.endMs / 1000)}&interval=hourly`, headers)) as { prices?: [number, number][] };
  if (!hourly.prices?.length) throw new Error("CoinGecko returned no hourly prices");
  return historicalScenario(p0, hourly.prices, w);
}
