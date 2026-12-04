// Smart DCA sizing for "Runway for your wallet" (pure). One buy per user per day, sized from the user's weekly
// budget, then tilted by price and volatility, and always clipped to the user's on-chain caps (DcaVault enforces
// them again):
//   base    = weekly budget / 7
//   price   = accumulate HBAR: x (recent average / price)   (buy more when HBAR is cheaper than its recent average)
//             move to USDC:    x (price / recent average)   (sell more when HBAR is richer)
//             clamped to 0.5x .. 2x
//   vol     = daily volatility above 6% halves the buy (spread entries out when the market is wild)
//   clip    = min(max per buy, what is left of this week's budget); below 1% of max per buy -> skip
export const SELL_HBAR = 0;
export const BUY_HBAR = 1;

export interface DcaInput {
  direction: 0 | 1;
  weeklyBudget: bigint;
  maxPerBuy: bigint;
  remainingThisWeek: bigint;
  priceE8: bigint;
  /** recent average price, e8 (null: no tilt) */
  avgE8: bigint | null;
  /** fresh daily volatility, bps (null: unknown) */
  dailyVolBps: number | null;
}

export type DcaSize = { amount: bigint; why: string } | { amount: 0n; skip: string; why: string };

export function dcaSize(i: DcaInput): DcaSize {
  if (i.remainingThisWeek <= 0n) return { amount: 0n, skip: "BUDGET_USED", why: "this week's budget is used" };
  let amt = i.weeklyBudget / 7n;
  const notes: string[] = [`base ${amt} (budget/7)`];
  if (i.avgE8 && i.avgE8 > 0n && i.priceE8 > 0n) {
    // ratio in bps, clamped 5000..20000
    const raw = i.direction === BUY_HBAR ? (i.avgE8 * 10_000n) / i.priceE8 : (i.priceE8 * 10_000n) / i.avgE8;
    const r = raw < 5000n ? 5000n : raw > 20_000n ? 20_000n : raw;
    amt = (amt * r) / 10_000n;
    notes.push(`price tilt x${(Number(r) / 10_000).toFixed(2)}`);
  }
  if (i.dailyVolBps !== null && i.dailyVolBps > 600) {
    amt /= 2n;
    notes.push(`vol ${i.dailyVolBps} bps > 600: half size`);
  }
  if (amt > i.maxPerBuy) {
    amt = i.maxPerBuy;
    notes.push("max per buy");
  }
  if (amt > i.remainingThisWeek) {
    amt = i.remainingThisWeek;
    notes.push("week remainder");
  }
  if (amt * 100n < i.maxPerBuy) return { amount: 0n, skip: "TOO_SMALL", why: `${notes.join(", ")} -> ${amt} below 1% of max per buy` };
  return { amount: amt, why: notes.join(", ") };
}
