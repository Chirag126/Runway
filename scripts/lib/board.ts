// Board actions as native Hedera scheduled transactions (HIP-423): the treasury (2-of-3 threshold key) is the
// scheduled payer, so a scheduled ContractExecute runs with msg.sender = the treasury. Board member 1 creates
// the schedule and signs it; the remaining members add signatures with ScheduleSign; the network executes it
// the moment the threshold is met. Board private keys live only in the local .env (never on Render).
import {
  AccountId,
  ScheduleCreateTransaction,
  ScheduleSignTransaction,
  TransactionReceiptQuery,
  type Client,
  type PrivateKey,
  type Transaction,
} from "@hiero-ledger/sdk";
import { executeOk, parseEcdsaPrivateKey } from "@runway/hedera/sdk";

export interface BoardScheduleResult {
  scheduleId: string;
  scheduledTxId: string;
  createTx: string;
  signTxs: string[];
  /** Status of the executed inner transaction, e.g. SUCCESS or CONTRACT_REVERT_EXECUTED. */
  status: string;
}

/** The first `threshold` board keys from .env, in order; throws (before spending anything) if too few. */
export function boardSigners(env: Record<string, string | undefined>, threshold: number): PrivateKey[] {
  const keys = ["BOARD1_PRIVATE_KEY", "BOARD2_PRIVATE_KEY", "BOARD3_PRIVATE_KEY"].map((k) => env[k]).filter((v): v is string => !!v);
  if (keys.length < threshold) throw new Error(`board actions need ${threshold} board keys in .env (found ${keys.length})`);
  return keys.slice(0, threshold).map(parseEcdsaPrivateKey);
}

function statusFromError(e: unknown): string {
  const m = /([A-Z][A-Z0-9_]{5,})/.exec(e instanceof Error ? e.message : String(e));
  return m ? m[1]! : `UNKNOWN (${e instanceof Error ? e.message : String(e)})`;
}

export async function boardSchedule(
  client: Client,
  inner: Transaction,
  o: { treasuryId: string; signers: PrivateKey[]; memo: string; label: string; log?: (s: string) => void },
): Promise<BoardScheduleResult> {
  const log = o.log ?? console.log;
  const create = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner)
    .setPayerAccountId(AccountId.fromString(o.treasuryId))
    .setScheduleMemo(o.memo.slice(0, 100))
    .freezeWith(client);
  await create.sign(o.signers[0]!);
  const c = await executeOk(create, client, `${o.label}: ScheduleCreate`);
  const scheduleId = c.receipt.scheduleId;
  const scheduledTxId = c.receipt.scheduledTransactionId;
  if (!scheduleId || !scheduledTxId) throw new Error(`${o.label}: ScheduleCreate receipt has no schedule id`);
  log(`    schedule ${scheduleId.toString()} created + signed by board member 1  (tx ${c.txId})`);

  const signTxs: string[] = [];
  for (let i = 1; i < o.signers.length; i++) {
    const t = await new ScheduleSignTransaction().setScheduleId(scheduleId).freezeWith(client).sign(o.signers[i]!);
    const r = await executeOk(t, client, `${o.label}: ScheduleSign #${i + 1}`);
    signTxs.push(r.txId);
    log(`    signed by board member ${i + 1}  (tx ${r.txId})`);
  }

  let status: string;
  try {
    const r = await new TransactionReceiptQuery().setTransactionId(scheduledTxId).execute(client);
    status = r.status.toString();
  } catch (e) {
    status = statusFromError(e);
  }
  return { scheduleId: scheduleId.toString(), scheduledTxId: scheduledTxId.toString(), createTx: c.txId, signTxs, status };
}
