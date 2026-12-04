// Phase 14: the board's side of the scheduled swap path.
//   pnpm swap list                  pending swap schedules the agent created (mirror), with their HCS decision
//   pnpm swap approve <scheduleId>  inspect, re-check the signer match, then add the board signatures
// The agent creates the schedule (payer = treasury, BoardSwap.swapHbarForUsdc with the HBAR attached); it runs
// the moment the treasury's threshold has signed. Before signing, this script decodes the scheduled transaction
// itself (never trusting the memo): it must be a ContractExecute of BoardSwap.swapHbarForUsdc, payer = treasury,
// created by the agent, unexpired, and the ENS board binding must still match the treasury key.
// Board private keys come from the local .env only.
import { ContractExecuteTransaction, ScheduleId, ScheduleInfoQuery, ScheduleSignTransaction, TransactionReceiptQuery, type Client } from "@hiero-ledger/sdk";
import { ConfigError, hederaIdToEvmAddress, loadConfig, loadDeployment } from "@runway/config";
import { HEDERA_CHAIN_ID } from "@runway/ens";
import { ensReader, readBoardBinding, viemConsentChecks } from "@runway/ens/client";
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { createClient, executeOk, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { createPublicClient, decodeFunctionData, http, type Address, type Hex } from "viem";
import { sepolia, mainnet } from "viem/chains";
import { boardSigners } from "./lib/board.js";
import { loadRepoEnv } from "./lib/env.js";

const BOARD_SWAP_ABI = [
  {
    type: "function",
    name: "swapHbarForUsdc",
    stateMutability: "payable",
    inputs: [{ name: "ref", type: "bytes32" }, { name: "minOutFloor", type: "uint256" }, { name: "notAfter", type: "uint256" }],
    outputs: [{ name: "out", type: "uint256" }],
  },
] as const;
const SAFE_ABI = [{ type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

interface MirrorSchedule {
  schedule_id: string;
  creator_account_id: string;
  payer_account_id: string;
  memo: string;
  executed_timestamp: string | null;
  deleted: boolean;
  expiration_time: string | null;
  signatures: unknown[];
}

const hbar = (tinybar: bigint) => `${(Number(tinybar) / 1e8).toFixed(4)} HBAR`;

async function main(): Promise<number> {
  const [cmd, arg] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  loadRepoEnv();
  let cfg;
  try {
    cfg = loadConfig("scripts");
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const env = cfg.env as Record<string, string | undefined>;
  const net = cfg.constants;
  const d = loadDeployment(cfg.network);
  const T = d.treasury;
  const bs = d.guards?.boardSwap;
  if (!T || !bs) throw new Error("no treasury or BoardSwap in deployments: run pnpm guards:deploy");
  const mirror = new MirrorClient(net.hedera.mirrorUrl);
  const hs = (k: "schedule" | "transaction" | "contract", id: string) => hashscanUrl(net.hedera.hashscanUrl, k, id);
  const agentId = env.AGENT_ID!;

  // HCS: swap-scheduled records by schedule id, and decisions by key (the "why" behind each schedule)
  const decisionsTopic = d.topics?.decisions?.id;
  const scheduled = new Map<string, { decision: string; amountTinybar: string; notAfter: number }>();
  const decisions = new Map<string, Record<string, unknown>>();
  if (decisionsTopic) {
    for (const m of await mirror.listTopicMessages(decisionsTopic)) {
      const e = decodeMirrorMessage(m.message);
      if (!e || e.agent !== agentId) continue;
      if (e.type === "decision") decisions.set(e.id, e.payload);
      if (e.type === "swap-scheduled") {
        const p = e.payload as { scheduleId?: string; decision?: string; amountTinybar?: string; notAfter?: number };
        if (p.scheduleId && p.decision) scheduled.set(p.scheduleId, { decision: p.decision, amountTinybar: p.amountTinybar ?? "?", notAfter: p.notAfter ?? 0 });
      }
    }
  }

  if (cmd === "list" || !cmd) {
    console.log(`\nSwap schedules created by the agent ${agentId} (payer = treasury ${T.id})`);
    if (!scheduled.size) console.log("  none on HCS yet");
    for (const [id, s] of scheduled) {
      const m = await mirror.get<MirrorSchedule>(`/api/v1/schedules/${id}`);
      const state = !m ? "not on mirror" : m.executed_timestamp ? `EXECUTED ${m.executed_timestamp}` : m.deleted ? "deleted/expired" : `PENDING, ${m.signatures.length} signature(s)`;
      const dec = decisions.get(s.decision) as { status?: string; amountUsd6?: string; source?: string; note?: string } | undefined;
      console.log(`  ${id}  ${hbar(BigInt(s.amountTinybar))}  ${state}  ${hs("schedule", id)}`);
      console.log(`     decision ${s.decision}: ${dec?.status ?? "?"} by ${dec?.source ?? "?"}, ${Number(dec?.amountUsd6 ?? 0) / 1e6} USD; "${dec?.note ?? ""}"; approve before ${new Date(s.notAfter * 1000).toISOString()}`);
    }
    return 0;
  }
  if (cmd !== "approve" || !arg) {
    console.error("usage: pnpm swap list | pnpm swap approve <scheduleId>");
    return 2;
  }

  // ---------------------------------------------------------------- approve <scheduleId>
  const signers = boardSigners(env, T.threshold);
  let client: Client | null = null;
  try {
    client = createClient(cfg.network, env.OPERATOR_ID!, parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!));
    console.log(`\nBoard approval of swap schedule ${arg}  ${hs("schedule", arg)}`);

    // 1. what exactly would be signed: decoded from the network, not from the memo
    const info = await new ScheduleInfoQuery().setScheduleId(ScheduleId.fromString(arg)).execute(client);
    const problems: string[] = [];
    if (info.executed) problems.push("already executed");
    if (info.deleted) problems.push("deleted");
    if (info.payerAccountId?.toString() !== T.id) problems.push(`payer ${info.payerAccountId?.toString()} is not the treasury ${T.id}`);
    if (info.creatorAccountId?.toString() !== agentId) problems.push(`created by ${info.creatorAccountId?.toString()}, not the agent ${agentId}`);
    const inner = info.scheduledTransaction;
    if (!(inner instanceof ContractExecuteTransaction)) throw new Error("scheduled transaction is not a ContractExecute: refusing to sign");
    if (inner.contractId?.toString() !== bs.id) problems.push(`target ${inner.contractId?.toString()} is not BoardSwap ${bs.id}`);
    const params = inner.functionParameters;
    if (!params) throw new Error("no function parameters: refusing to sign");
    const call = decodeFunctionData({ abi: BOARD_SWAP_ABI, data: `0x${Buffer.from(params).toString("hex")}` as Hex });
    const [ref, floor, notAfter] = call.args;
    const amount = BigInt(inner.payableAmount?.toTinybars().toString() ?? "0");
    const nowSec = Math.floor(Date.now() / 1000);
    if (Number(notAfter) <= nowSec) problems.push(`approval window closed at ${new Date(Number(notAfter) * 1000).toISOString()}`);
    const hcs = scheduled.get(arg);
    const dec = hcs ? (decisions.get(hcs.decision) as { status?: string; amountUsd6?: string; source?: string; note?: string } | undefined) : undefined;
    console.log(`  1) BoardSwap.swapHbarForUsdc(${amount} tinybar = ${hbar(amount)}, floor ${floor} usd6, ref ${ref}), payer ${info.payerAccountId?.toString()}, creator ${info.creatorAccountId?.toString()}`);
    console.log(`     window until ${new Date(Number(notAfter) * 1000).toISOString()}; min output is set from the oracle when the last signature lands`);
    console.log(`     HCS: ${hcs ? `decision ${hcs.decision}: ${dec?.status ?? "?"} by ${dec?.source ?? "?"}, ${Number(dec?.amountUsd6 ?? 0) / 1e6} USD, "${dec?.note ?? ""}"` : "no swap-scheduled record for this schedule"}`);
    if (hcs && BigInt(hcs.amountTinybar) !== amount) problems.push(`amount differs from the agent's HCS record (${hcs.amountTinybar})`);
    if (!hcs) problems.push("no matching HCS record from the agent");
    if (problems.length) {
      for (const p of problems) console.error(`     REFUSED: ${p}`);
      return 1;
    }

    // 2. signer match: the ENS board binding must still match the treasury's threshold key
    const ensRpc = cfg.ensRpcUrl ?? net.ens.publicRpcUrl;
    const reader = ensReader({ rpcUrl: ensRpc, universalResolver: net.ens.universalResolverProxy as Address });
    const ensPub = createPublicClient({ chain: net.ens.chainName === "sepolia" ? sepolia : mainnet, transport: http(ensRpc) });
    const safe = d.ens?.safe as Address | undefined;
    if (!safe) throw new Error("no board Safe in deployments: run pnpm ens:setup");
    const threshold = Number(await ensPub.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" }));
    const binding = await readBoardBinding({
      reader,
      name: env.ENS_NAME!,
      nameChainId: BigInt(net.ens.chainId),
      accountChainId: HEDERA_CHAIN_ID[cfg.network],
      checks: viemConsentChecks(net.hedera.jsonRpcUrl),
      mirror,
      treasuryId: T.id,
      expectedThreshold: threshold,
    });
    console.log(`  2) signer match (ENS board vs treasury key): ${binding.match.code.toUpperCase()} - ${binding.match.reason}`);
    if (!binding.match.ok) {
      console.error("     REFUSED: signer mismatch; no signature added");
      return 1;
    }

    // 3. sign: each board key adds its signature; the network executes on the threshold
    console.log(`  3) adding ${signers.length} board signature(s) (BoardSwap address ${hederaIdToEvmAddress(bs.id)})`);
    for (let i = 0; i < signers.length; i++) {
      try {
        const t = await new ScheduleSignTransaction().setScheduleId(ScheduleId.fromString(arg)).freezeWith(client).sign(signers[i]!);
        const r = await executeOk(t, client, `ScheduleSign #${i + 1}`);
        console.log(`     signed by board member ${i + 1}  ${hs("transaction", r.txId)}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/NO_NEW_VALID_SIGNATURES/.test(msg)) console.log(`     board member ${i + 1} had already signed`);
        else throw e;
      }
    }
    let status = "unknown";
    if (info.scheduledTransactionId) {
      try {
        status = (await new TransactionReceiptQuery().setTransactionId(info.scheduledTransactionId).execute(client)).status.toString();
      } catch (e) {
        status = e instanceof Error ? (/([A-Z][A-Z0-9_]{5,})/.exec(e.message)?.[1] ?? e.message) : String(e);
      }
    }
    console.log(`  4) scheduled swap executed as the treasury: ${status}  ${hs("schedule", arg)}`);
    if (status !== "SUCCESS") {
      console.error("     the swap did not succeed (BoardSwap reverts on a bad oracle, thin pool, cap or late approval: see HashScan)");
      return 1;
    }
    return 0;
  } finally {
    client?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
