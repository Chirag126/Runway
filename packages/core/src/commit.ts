// Commit-to-execute (Phase 17). A crisis plan reaches Hedera only through this chain of equal hashes:
//   planner   publishes plan.draft-hash + plan.draft on ENS (agent key)
//   board     approves: writes plan.approved-hash via the Safe, only if the draft file, the ENS draft, the ENS
//             draft hash and the passing stress report all name the same hash, and the plan matches the policy
//   deploy    RunwayPlan is deployed only if planHash(plan file) == plan.approved-hash, read live from ENS
//   activate  the board's scheduled activatePlan(hash) (the contract checks it against its own planHash)
//   verify    plan.approved-hash (ENS, live) == RunwayPlan.planHash() (Hedera, live)
// The agent can never write plan.approved-hash: it holds per-key roles only for report.*, buy.*, plan.draft*.
import { hashCanonical, isHex32, type Hex32 } from "./hash.js";
import { checkPlanAgainstPolicy, planHash, type Plan } from "./plan.js";

export const APPROVED_HASH_KEY = "plan.approved-hash";
export const APPROVED_VERSION_KEY = "plan.approved-version";

const norm = (h: string | null | undefined) => (h ?? "").trim().toLowerCase();

/** Board pre-approval checks. Empty list = safe to approve. */
export function approvalProblems(o: {
  plan: Plan;
  ensDraftHash: string | null;
  ensDraftJson: string | null;
  stress: { planHash?: unknown; pass?: unknown } | null;
  policy: { heartbeatTimeoutSec: number; maxSlippageBps: number };
  policyHash: Hex32;
}): string[] {
  const out: string[] = [];
  const h = planHash(o.plan);
  if (norm(o.ensDraftHash) !== h) out.push(`ENS plan.draft-hash ${o.ensDraftHash || "(empty)"} is not the file's hash ${h}`);
  if (!o.ensDraftJson) out.push("ENS plan.draft is empty");
  else {
    try {
      const ensHash = hashCanonical(JSON.parse(o.ensDraftJson));
      if (ensHash !== h) out.push(`ENS plan.draft hashes to ${ensHash}, not ${h}: the published plan differs from the file`);
    } catch {
      out.push("ENS plan.draft is not JSON");
    }
  }
  if (!o.stress) out.push("no stress report for this plan");
  else {
    if (norm(String(o.stress.planHash ?? "")) !== h) out.push(`stress report is for ${String(o.stress.planHash)}, not ${h}`);
    if (o.stress.pass !== true) out.push("stress report did not pass");
  }
  out.push(...checkPlanAgainstPolicy(o.plan, o.policy, o.policyHash));
  return out;
}

export type DeployGate = { ok: true; hash: Hex32 } | { ok: false; hash: Hex32; reason: string };

/** The deploy gate: the plan file's hash must equal the board's approved hash read live from ENS. */
export function deployGate(plan: Plan, approvedHash: string | null): DeployGate {
  const h = planHash(plan);
  const a = norm(approvedHash);
  if (!a) return { ok: false, hash: h, reason: "the board has not approved any plan hash (ENS plan.approved-hash is empty)" };
  if (!isHex32(a)) return { ok: false, hash: h, reason: `ENS plan.approved-hash "${approvedHash}" is not a 32-byte hex` };
  if (a !== h) return { ok: false, hash: h, reason: `hash mismatch: plan ${h} != board-approved ${a}` };
  return { ok: true, hash: h };
}

/** The phase's done-when, read live on both chains. */
export function liveEquality(approvedHash: string | null, contractPlanHash: string | null): { equal: boolean; ens: string; contract: string } {
  const ens = norm(approvedHash);
  const contract = norm(contractPlanHash);
  return { equal: !!ens && ens === contract, ens, contract };
}
