// x402 buyer on Hedera (exact scheme) via a facilitator such as Blocky402. Verified against the x402 monorepo and
// docs.hedera.com/solutions/ai/x402:
//   client:  new x402Client().register("hedera:*", new ExactHederaScheme(createClientHederaSigner(id, key, { network })))
//   request: wrapFetchWithPayment(fetch, client)  (402 -> sign a TransferTransaction to payTo -> retry)
//   receipt: PAYMENT-RESPONSE header, decodePaymentResponseHeader(...)
// @x402/hedera pins its own @hiero-ledger/sdk and warns that mixing SDK instances breaks instanceof checks, so the
// signer's PrivateKey comes from @x402/hedera's re-exports, built from the raw key string.
// Spending guard (replaces the library's default-asset spendControls): onBeforePaymentCreation aborts unless the requirements equal the offer the VOI gate approved
// (same payee, network, HBAR, amount no higher), so a seller cannot raise the price between probe and payment.
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import type { Offer } from "./tick.js";

interface Requirements {
  scheme?: string;
  network?: string;
  amount?: string;
  maxAmountRequired?: string;
  asset?: string;
  payTo?: string;
}

/** Read the seller's 402 requirements without paying (x402 v2 PAYMENT-REQUIRED header, or a JSON body). */
export async function probeOffer(url: string, network: string, timeoutMs = 15_000): Promise<Offer | null> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
  if (res.status !== 402) return null;
  let doc: { accepts?: Requirements[] } | null = null;
  const header = res.headers.get("PAYMENT-REQUIRED") ?? res.headers.get("payment-required");
  try {
    doc = header ? (JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { accepts?: Requirements[] }) : ((await res.json()) as { accepts?: Requirements[] });
  } catch {
    return null;
  }
  const r = doc?.accepts?.find((a) => a.scheme === "exact" && a.network === network) ?? doc?.accepts?.[0];
  const amount = r?.amount ?? r?.maxAmountRequired;
  if (!r || !amount || !/^\d+$/.test(amount) || !r.payTo || !r.network || !r.asset) return null;
  return { amountTinybar: BigInt(amount), payTo: r.payTo, network: r.network, asset: r.asset };
}

export function x402Buyer(o: { accountId: string; rawPrivateKeyHex: string; network: string; url: string }) {
  const signer = createClientHederaSigner(o.accountId, PrivateKey.fromStringECDSA(o.rawPrivateKeyHex), { network: o.network });
  return async (offer: Offer): Promise<{ tx: string; amountTinybar: bigint; body: string }> => {
    // The library's generic spendControls allow only "default assets" and refused HBAR ("All payment requirements
    // were rejected by spendControls"). They are replaced by the stricter check below: exactly the approved payee,
    // network and asset, and no more than the approved amount. The VOI gate and the ENS data budget come first.
    const client = x402Client.fromConfig({ schemes: [{ network: o.network as `${string}:${string}`, client: new ExactHederaScheme(signer) }], spendControls: false });
    client.onBeforePaymentCreation(async (ctx: { selectedRequirements: Requirements }) => {
      const r = ctx.selectedRequirements;
      const amount = BigInt(r.amount ?? r.maxAmountRequired ?? "-1");
      if (r.network !== offer.network || r.asset !== offer.asset || r.payTo !== offer.payTo || amount < 0n || amount > offer.amountTinybar) {
        return { abort: true, reason: `requirements differ from the approved offer (${r.payTo} ${r.asset} ${amount})` };
      }
      return undefined;
    });
    const pay = wrapFetchWithPayment(fetch, client);
    const res = await pay(o.url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`seller answered HTTP ${res.status} after payment`);
    const body = await res.text();
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("payment-response");
    if (!header) throw new Error("no PAYMENT-RESPONSE header: settlement unconfirmed");
    const s = decodePaymentResponseHeader(header) as { success?: boolean; transaction?: string; transactionId?: string };
    const tx = s.transaction ?? s.transactionId;
    if (s.success === false || !tx) throw new Error("facilitator reported no settled transaction");
    return { tx, amountTinybar: offer.amountTinybar, body };
  };
}
