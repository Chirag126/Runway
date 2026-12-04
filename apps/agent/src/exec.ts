// Execution paths for a validated decision (Phase 14).
//   allowance path: status "execute" (within auto-approve-limit), within SwapGuard's per-swap cap and the HBAR
//                   allowance the board granted it -> the agent calls SwapGuard.swapFromAllowance right away.
//   scheduled path: status "needs-approval", or too big / allowance exhausted -> the agent creates a native
//                   Hedera schedule of BoardSwap.swapHbarForUsdc (payer = treasury, HBAR attached); it runs only
//                   once the board's threshold has signed, and takes minOut from the oracle at execution time.
//   refused:        signer mismatch (the ENS board binding no longer matches the treasury key), no path for the
//                   action (USDC -> HBAR has none yet), or over every cap.
// The signer match is re-read every tick, so it is checked right before every schedule and every swap.
import { keccak256, type Hex32 } from "@runway/core";
import type { Decision } from "./engine/engine.js";

export interface ExecLimits {
  /** SwapGuard deployed and its allowance outcome is "direct" */
  swapGuard: boolean;
  /** SwapGuard.maxPerSwapTinybar */
  allowanceCapTinybar: bigint;
  /** HBAR allowance treasury -> SwapGuard still unspent (mirror) */
  allowanceRemainingTinybar: bigint;
  /** BoardSwap.maxPerSwapTinybar; null when BoardSwap is not deployed */
  boardSwapCapTinybar: bigint | null;
}

export type Route =
  | { path: "allowance"; amountTinybar: bigint }
  | { path: "schedule"; amountTinybar: bigint; why: string }
  | { path: "refused"; reason: string };

/** null: nothing to execute (hold). */
export function routeSwap(d: Decision, board: { ok: boolean; reason: string } | null, l: ExecLimits): Route | null {
  if (d.status === "hold" || d.chosen.action === "hold") return null;
  if (d.chosen.action !== "derisk") return { path: "refused", reason: `no execution path for ${d.chosen.action} yet` };
  if (!board) return { path: "refused", reason: "board-unknown: board binding not readable" };
  if (!board.ok) return { path: "refused", reason: `signer-mismatch: ${board.reason}` };
  const amt = d.validation.amountIn ?? 0n;
  if (amt <= 0n) return { path: "refused", reason: "no amount" };
  const fitsAllowance = l.swapGuard && amt <= l.allowanceCapTinybar && amt <= l.allowanceRemainingTinybar;
  if (d.status === "execute" && fitsAllowance) return { path: "allowance", amountTinybar: amt };
  const why =
    d.status === "needs-approval" ? "above auto-approve-limit" : !l.swapGuard ? "no allowance path" : amt > l.allowanceCapTinybar ? "above SwapGuard per-swap cap" : "allowance exhausted";
  if (l.boardSwapCapTinybar !== null && amt <= l.boardSwapCapTinybar) return { path: "schedule", amountTinybar: amt, why };
  return { path: "refused", reason: l.boardSwapCapTinybar === null ? `${why}; BoardSwap not deployed` : `${why}; above BoardSwap per-swap cap` };
}

/** Idempotency keys derived from the decision key (dec-t<treasury>-<bucket>). */
export const swapKey = (decisionKey: string) => decisionKey.replace(/^dec-/, "swp-");
export const swapIntentKey = (decisionKey: string) => decisionKey.replace(/^dec-/, "swpi-");
/** On-chain reference linking a BoardSwap execution to its HCS decision. */
export const decisionRef = (decisionKey: string): Hex32 => keccak256(decisionKey);

/** Scheduled approvals expire after this long (BoardSwap refuses later executions; the schedule expires too). */
export const APPROVAL_WINDOW_SEC = 24 * 3600;
