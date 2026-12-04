// Guarded price snapshot: the TS twin of OracleGuardLib (Phase 6). A price is usable for decisions only if
//   - the Chainlink HBAR/USD feed answered with a positive value, not from the future and at most maxAgeSec old;
//   - when a SaucerSwap V1 pool exists, the pool mid price is within dexBandBps of the feed;
//   - it moved at most maxMoveBps from the last accepted price, OR the move is confirmed by `recoveryReads`
//     consecutive fresh readings from distinct feed rounds that agree with each other (within dexBandBps).
// The agent is stateless: "last accepted" and the recent readings come from its own HCS decision log.
// Without a pool the price is still usable for valuation and runway, but every swap is refused later
// (NO_LIQUIDITY), because nothing can be quoted or executed.

export interface FeedReading {
  answerE8: bigint;
  roundId: bigint;
  /** unix seconds */
  updatedAt: number;
}

/** A reading recorded in an earlier decision (HCS). */
export interface PastReading {
  priceE8: bigint;
  roundId: bigint;
  ok: boolean;
  /** rejection code when !ok */
  code?: string;
}

export interface Pool {
  /** WHBAR side, tinybar */
  reserveTinybar: bigint;
  /** USDC side, usd6 */
  reserveUsd6: bigint;
}

export interface GuardConfig {
  maxAgeSec: number;
  maxMoveBps: number;
  recoveryReads: number;
  dexBandBps: number;
}

export type PriceCode = "NO_FEED" | "NON_POSITIVE" | "FUTURE" | "STALE" | "DEX_BAND" | "MAX_MOVE";

export type PriceSnapshot =
  | {
      ok: true;
      priceE8: bigint;
      roundId: bigint;
      ageSec: number;
      poolPriceE8: bigint | null;
      /** move from the last accepted price, bps (null when there is no reference) */
      moveBps: number | null;
      /** true when a large move was accepted through recovery reads */
      recovered: boolean;
    }
  | { ok: false; code: PriceCode; detail: string; priceE8: bigint | null; roundId: bigint | null };

/** Pool mid price in USD per HBAR, e8: usd6 * 10^10 / tinybar. */
export function poolPriceE8(p: Pool): bigint {
  if (p.reserveTinybar <= 0n || p.reserveUsd6 <= 0n) throw new Error("empty pool");
  return (p.reserveUsd6 * 10_000_000_000n) / p.reserveTinybar;
}

/** |a - b| / b in bps, rounded up (conservative). */
export function diffBps(a: bigint, b: bigint): number {
  if (b <= 0n) return Number.MAX_SAFE_INTEGER;
  const d = a > b ? a - b : b - a;
  return Number((d * 10_000n + b - 1n) / b);
}

export function guardPrice(feed: FeedReading | null, pool: Pool | null, history: readonly PastReading[], cfg: GuardConfig, nowSec: number): PriceSnapshot {
  if (!feed) return { ok: false, code: "NO_FEED", detail: "Chainlink feed did not answer", priceE8: null, roundId: null };
  const bad = (code: PriceCode, detail: string): PriceSnapshot => ({ ok: false, code, detail, priceE8: feed.answerE8, roundId: feed.roundId });
  if (feed.answerE8 <= 0n) return bad("NON_POSITIVE", `feed answer ${feed.answerE8}`);
  if (feed.updatedAt > nowSec + 5) return bad("FUTURE", `updatedAt ${feed.updatedAt} is after now ${nowSec}`);
  const ageSec = nowSec - feed.updatedAt;
  if (ageSec > cfg.maxAgeSec) return bad("STALE", `${ageSec}s old (max ${cfg.maxAgeSec}s)`);

  let pp: bigint | null = null;
  if (pool) {
    pp = poolPriceE8(pool);
    const band = diffBps(pp, feed.answerE8);
    if (band > cfg.dexBandBps) return bad("DEX_BAND", `pool ${pp} vs feed ${feed.answerE8}: ${band} bps (max ${cfg.dexBandBps})`);
  }

  const ref = [...history].reverse().find((h) => h.ok);
  if (!ref) return { ok: true, priceE8: feed.answerE8, roundId: feed.roundId, ageSec, poolPriceE8: pp, moveBps: null, recovered: false };
  const move = diffBps(feed.answerE8, ref.priceE8);
  if (move <= cfg.maxMoveBps) return { ok: true, priceE8: feed.answerE8, roundId: feed.roundId, ageSec, poolPriceE8: pp, moveBps: move, recovered: false };

  // Large move: needs recoveryReads consecutive readings (this one included) from distinct rounds that agree.
  // Only the MAX_MOVE readings logged right before this one count.
  const need = cfg.recoveryReads - 1;
  const since: PastReading[] = [];
  for (let i = history.length - 1; i >= 0 && since.length < need; i--) {
    const h = history[i]!;
    if (h.ok || h.code !== "MAX_MOVE") break; // any other failed read resets the streak, as on-chain
    since.unshift(h);
  }
  const streak = [...since, { priceE8: feed.answerE8, roundId: feed.roundId, ok: true }];
  const distinct = new Set(streak.map((s) => s.roundId.toString())).size === streak.length;
  const agree = streak.every((s) => diffBps(s.priceE8, feed.answerE8) <= cfg.dexBandBps);
  if (streak.length >= cfg.recoveryReads && distinct && agree) {
    return { ok: true, priceE8: feed.answerE8, roundId: feed.roundId, ageSec, poolPriceE8: pp, moveBps: move, recovered: true };
  }
  return bad("MAX_MOVE", `${move} bps from last accepted ${ref.priceE8} (max ${cfg.maxMoveBps}); confirmations ${streak.length}/${cfg.recoveryReads}`);
}
