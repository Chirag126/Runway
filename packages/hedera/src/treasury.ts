// Read-only checks of the treasury and audit topics against the mirror node.
// Used by the setup script after each run and by `pnpm verify:network`.
import { describeKey, isThresholdOf, mirrorKeyToNode, type KeyNode } from "./keys.js";
import type { MirrorClient } from "./mirror.js";

export type CheckStatus = "pass" | "warn" | "fail";
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface TreasuryExpectation {
  treasuryId: string;
  threshold: number;
  boardIds: string[];
  usdcTokenId: string;
  agentId: string;
  topics: Partial<Record<"decisions" | "plans" | "governance", string>>;
}

async function ecdsaHexOf(mirror: MirrorClient, id: string): Promise<string | null> {
  const k = await mirror.getAccountKey(id);
  return k?.type === "ecdsa_secp256k1" ? k.hex : null;
}

const sameKey = (a: KeyNode | null, b: KeyNode | null) => JSON.stringify(a) === JSON.stringify(b);

export async function checkTreasury(mirror: MirrorClient, exp: TreasuryExpectation): Promise<Check[]> {
  const out: Check[] = [];

  // Board keys as the mirror node reports them for each board account.
  const boardHex: string[] = [];
  for (const id of exp.boardIds) {
    const hex = await ecdsaHexOf(mirror, id);
    if (!hex) out.push({ name: `board ${id} key`, status: "fail", detail: "not a single ECDSA key (or account missing)" });
    else boardHex.push(hex);
  }

  const acct = await mirror.getAccount(exp.treasuryId);
  if (!acct) {
    out.push({ name: `treasury ${exp.treasuryId}`, status: "fail", detail: "account not found on mirror" });
    return out;
  }
  const tKey = mirrorKeyToNode(acct.key);
  const thr = isThresholdOf(tKey, exp.threshold, boardHex);
  out.push({
    name: `treasury ${exp.treasuryId} key`,
    status: thr.ok && boardHex.length === exp.boardIds.length ? "pass" : "fail",
    detail: `${thr.reason}: ${describeKey(tKey)}`,
  });

  const usdc = await mirror.isTokenAssociated(exp.treasuryId, exp.usdcTokenId);
  out.push({
    name: `treasury USDC ${exp.usdcTokenId}`,
    status: usdc.associated ? "pass" : "fail",
    detail: usdc.associated ? `associated, balance ${usdc.balance} (6-dec units)` : "not associated",
  });

  const agentHex = await ecdsaHexOf(mirror, exp.agentId);
  const agentNode: KeyNode | null = agentHex ? { type: "ecdsa_secp256k1", hex: agentHex } : null;
  for (const [name, id] of Object.entries(exp.topics)) {
    if (!id) {
      out.push({ name: `topic runway.${name}`, status: "fail", detail: "not created" });
      continue;
    }
    const t = await mirror.getTopic(id);
    if (!t || t.deleted) {
      out.push({ name: `topic runway.${name} ${id}`, status: "fail", detail: t ? "deleted" : "not found" });
      continue;
    }
    const submit = mirrorKeyToNode(t.submit_key);
    const admin = mirrorKeyToNode(t.admin_key);
    const submitOk = agentNode !== null && sameKey(submit, agentNode);
    const adminCheck = admin ? isThresholdOf(admin, exp.threshold, boardHex) : null;
    out.push({
      name: `topic runway.${name} ${id}`,
      status: !submitOk ? "fail" : adminCheck && !adminCheck.ok ? "fail" : "pass",
      detail: `submit key ${submitOk ? "= agent" : `≠ agent (${describeKey(submit)})`}; admin ${adminCheck ? (adminCheck.ok ? "= board 2-of-3" : adminCheck.reason) : "none (immutable)"}; memo "${t.memo}"`,
    });
  }
  return out;
}
