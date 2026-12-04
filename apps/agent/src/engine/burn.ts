// Observed burn from the mirror node: what actually left the treasury over a trailing window.
// Per transaction, the treasury's net HBAR and USDC changes are valued together at the current price; only
// transactions with a net negative value count. So a swap (HBAR out, USDC in) counts only its slippage and
// fees, while payments, transfers out and the gas the treasury pays for scheduled plan checks count in full.
// Failed transactions still charge a fee, which the mirror reports in `transfers`, so they count too.
import { hbarValueUsd6 } from "@runway/core";

export interface MirrorTx {
  consensus_timestamp: string;
  result: string;
  transfers: { account: string; amount: number }[];
  token_transfers: { token_id: string; account: string; amount: number }[];
}

export interface ObservedBurn {
  /** outflow scaled to 30 days, usd6 */
  monthlyUsd6: bigint;
  /** raw outflow inside the window, usd6 */
  outflowUsd6: bigint;
  outflowTxs: number;
  windowSec: number;
  /** false when the mirror page cap was hit (the figure is a lower bound) */
  complete: boolean;
}

export const BURN_WINDOW_SEC = 30 * 86_400;

/** Signed USD value (6-dec) of a signed tinybar amount. */
function signedHbarUsd6(tinybar: bigint, priceE8: bigint): bigint {
  return tinybar < 0n ? -hbarValueUsd6(-tinybar, priceE8) : hbarValueUsd6(tinybar, priceE8);
}

export function observedBurn(txs: readonly MirrorTx[], treasuryId: string, usdcTokenId: string, priceE8: bigint, nowSec: number, complete = true, windowSec = BURN_WINDOW_SEC): ObservedBurn {
  const from = nowSec - windowSec;
  let outflow = 0n;
  let n = 0;
  const seen = new Set<string>();
  for (const tx of txs) {
    if (seen.has(tx.consensus_timestamp)) continue; // mirror pages can overlap
    seen.add(tx.consensus_timestamp);
    if (Number(tx.consensus_timestamp.split(".")[0]) < from) continue;
    let hbar = 0n;
    let usd6 = 0n;
    for (const t of tx.transfers ?? []) if (t.account === treasuryId) hbar += BigInt(t.amount);
    for (const t of tx.token_transfers ?? []) if (t.account === treasuryId && t.token_id === usdcTokenId) usd6 += BigInt(t.amount);
    const net = usd6 + signedHbarUsd6(hbar, priceE8);
    if (net < 0n) {
      outflow += -net;
      n++;
    }
  }
  return { monthlyUsd6: (outflow * BigInt(BURN_WINDOW_SEC)) / BigInt(windowSec), outflowUsd6: outflow, outflowTxs: n, windowSec, complete };
}
