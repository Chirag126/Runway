// Value-of-information gate: buy only when knowing the answer is worth clearly more than it costs.
//   VOI = HBAR exposure x stress (the loss the volatility signal helps size) x uncertainty it resolves
//   uncertainty resolved = 1 with no fresh signal, 0 while the last purchased one is still fresh
//   buy  iff  VOI >= VOI_MULTIPLE x price, price <= remaining data budget, price <= per-purchase cap
// Otherwise skip, with the reason logged to HCS. All integer USD6.
import { hbarValueUsd6 } from "@runway/core";
import { STRESS_DROP_BPS } from "../engine/engine.js";
import { isFresh, type VolSignal } from "./signal.js";

export const VOI_MULTIPLE = 10n;

export interface VoiInput {
  nowSec: number;
  hbarTinybar: bigint;
  priceE8: bigint | null;
  latest: VolSignal | null;
  offerUsd6: bigint;
  remainingUsd6: bigint;
  maxPerPurchaseUsd6: bigint;
}

export type VoiDecision =
  | { buy: true; voiUsd6: bigint; reason: string }
  | { buy: false; voiUsd6: bigint; code: "PRICE_INVALID" | "FRESH" | "BUDGET_EXHAUSTED" | "OVER_CAP" | "LOW_VALUE"; reason: string };

export function voiGate(i: VoiInput): VoiDecision {
  if (i.priceE8 === null) return { buy: false, voiUsd6: 0n, code: "PRICE_INVALID", reason: "no usable HBAR price to value the exposure" };
  const exposure = hbarValueUsd6(i.hbarTinybar, i.priceE8);
  const fresh = isFresh(i.latest, i.nowSec);
  const voi = fresh ? 0n : (exposure * BigInt(STRESS_DROP_BPS)) / 10_000n;
  if (fresh) return { buy: false, voiUsd6: 0n, code: "FRESH", reason: `last signal still fresh until ${new Date((i.latest!.asOf + i.latest!.validForSec) * 1000).toISOString()}` };
  if (i.offerUsd6 > i.remainingUsd6) return { buy: false, voiUsd6: voi, code: "BUDGET_EXHAUSTED", reason: `price ${i.offerUsd6} usd6 > data budget left ${i.remainingUsd6} usd6` };
  if (i.offerUsd6 > i.maxPerPurchaseUsd6) return { buy: false, voiUsd6: voi, code: "OVER_CAP", reason: `price ${i.offerUsd6} usd6 > per-purchase cap ${i.maxPerPurchaseUsd6} usd6` };
  if (voi < VOI_MULTIPLE * i.offerUsd6) return { buy: false, voiUsd6: voi, code: "LOW_VALUE", reason: `VOI ${voi} usd6 < ${VOI_MULTIPLE}x price ${i.offerUsd6} usd6` };
  return { buy: true, voiUsd6: voi, reason: `VOI ${voi} usd6 >= ${VOI_MULTIPLE}x price ${i.offerUsd6} usd6; no fresh signal` };
}
