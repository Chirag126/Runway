// Data budget: what the agent may spend on purchased data, capped by the ENS `data-budget` record (USD per 30
// days). Spending is read back from the agent's own HCS purchase-receipts, so a restart never resets it.
// The payer is the agent's own account (x402 exact scheme: the buyer signs a transfer; the facilitator pays fees).
export const BUDGET_WINDOW_SEC = 30 * 86_400;

export interface Receipt {
  /** unix seconds */
  at: number;
  amountUsd6: bigint;
}

export function spentUsd6(receipts: readonly Receipt[], nowSec: number, windowSec = BUDGET_WINDOW_SEC): bigint {
  return receipts.filter((r) => r.at > nowSec - windowSec).reduce((a, r) => a + r.amountUsd6, 0n);
}

export function remainingUsd6(budgetUsd6: bigint, receipts: readonly Receipt[], nowSec: number): bigint {
  const left = budgetUsd6 - spentUsd6(receipts, nowSec);
  return left > 0n ? left : 0n;
}
