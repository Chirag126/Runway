// Board binding: the accounts that signed ENSIP-28 consents on the treasury's ENS name must be exactly the
// members of the Hedera treasury's threshold key (read from the mirror), with the expected threshold (the
// board Safe's threshold on the ENS chain). Anything else -> "signer-mismatch": the agent refuses to act.
import type { KeyNode } from "@runway/hedera";
import type { Hex } from "./abi.js";
import { evmAddressOfPublicKey } from "./secp256k1.js";

export interface SignerMatch {
  ok: boolean;
  code: "ok" | "signer-mismatch";
  reason: string;
  missing: Hex[];
  extra: Hex[];
  keyThreshold: number | null;
  expectedThreshold: number;
}

export function signerMatch(o: { consented: string[]; treasuryKey: KeyNode | null; expectedThreshold: number }): SignerMatch {
  const fail = (reason: string, missing: Hex[] = [], extra: Hex[] = [], keyThreshold: number | null = null): SignerMatch => ({
    ok: false,
    code: "signer-mismatch",
    reason,
    missing,
    extra,
    keyThreshold,
    expectedThreshold: o.expectedThreshold,
  });
  const k = o.treasuryKey;
  if (!k) return fail("treasury key not readable");
  if (k.type !== "threshold") return fail(`treasury key is ${k.type}, expected a threshold key`);
  const members: Hex[] = [];
  for (const m of k.keys) {
    if (m.type !== "ecdsa_secp256k1") return fail(`treasury key member is ${m.type}; only ECDSA board keys can consent`, [], [], k.threshold);
    members.push(evmAddressOfPublicKey(m.hex).toLowerCase() as Hex);
  }
  const consented = [...new Set(o.consented.map((a) => a.toLowerCase() as Hex))];
  const missing = members.filter((m) => !consented.includes(m));
  const extra = consented.filter((c) => !members.includes(c));
  if (k.threshold !== o.expectedThreshold) {
    return fail(`wrong threshold: treasury key is ${k.threshold}-of-${members.length}, board requires ${o.expectedThreshold}`, missing, extra, k.threshold);
  }
  if (missing.length || extra.length) {
    return fail(`signers differ: ${missing.length} key member(s) without a verified consent, ${extra.length} consenting account(s) not in the key`, missing, extra, k.threshold);
  }
  return { ok: true, code: "ok", reason: `${k.threshold}-of-${members.length}: every key member consented, no extra signers`, missing, extra, keyThreshold: k.threshold, expectedThreshold: o.expectedThreshold };
}
