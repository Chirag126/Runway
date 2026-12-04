import "server-only";
// Live runway from public chain reads only (Hedera mirror REST + Hedera JSON-RPC + the ENS policy): the same
// inputs the agent reads, fed to the same function (liveRunway from @runway/core). Used by the CCIP-Read gateway
// (live.<name>) and, read again independently, by the profile page to check the gateway's figure. Nothing here
// talks to the Runway agent, so both stay correct while it is down.
import { BURN_WINDOW_SEC, formatMonths, liveRunway, runwayInputs, type FeedReading, type LiveRunway, type MirrorTx, type Policy, type TreasuryObservation } from "@runway/core";
import { hederaIdToEvmAddress } from "@runway/config";
import { jsonRpcEthCall, v1GetPair, v1GetReserves, type Hex as DexHex } from "@runway/dex";
import { MirrorClient } from "@runway/hedera";
import { createPublicClient, http, type Address } from "viem";
import { cached, withTimeout } from "../result";
import { webConfig } from "./config";

const FEED_ABI = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

async function readFeed(): Promise<FeedReading | null> {
  const c = webConfig();
  const feed = c.constants.oracle.hbarUsdFeed as Address | null;
  if (!feed) return null;
  const hed = createPublicClient({ transport: http(c.constants.hedera.jsonRpcUrl, { timeout: 10_000 }) });
  try {
    const [decimals, round] = await Promise.all([
      hed.readContract({ address: feed, abi: FEED_ABI, functionName: "decimals" }),
      hed.readContract({ address: feed, abi: FEED_ABI, functionName: "latestRoundData" }),
    ]);
    const [roundId, answer, , updatedAt] = round;
    const d = Number(decimals);
    const answerE8 = d === 8 ? answer : d > 8 ? answer / 10n ** BigInt(d - 8) : answer * 10n ** BigInt(8 - d);
    return { answerE8, roundId, updatedAt: Number(updatedAt) };
  } catch {
    return null;
  }
}

async function readPool() {
  const c = webConfig();
  const ethCall = jsonRpcEthCall(c.constants.hedera.jsonRpcUrl);
  const A = (id: string) => hederaIdToEvmAddress(id) as DexHex;
  const whbar = A(c.constants.saucerswap.whbarToken);
  const pair = await v1GetPair(ethCall, A(c.constants.saucerswap.v1Factory), whbar, A(c.stable.id));
  if (!pair) return null;
  const r = await v1GetReserves(ethCall, pair, whbar);
  return r.reserveIn > 0n && r.reserveOut > 0n ? { reserveTinybar: r.reserveIn, reserveUsd6: r.reserveOut } : null;
}

async function readTreasuryTxs(m: MirrorClient, treasuryId: string, nowSec: number): Promise<{ txs: MirrorTx[]; complete: boolean }> {
  const txs: MirrorTx[] = [];
  let path: string | null = `/api/v1/transactions?account.id=${treasuryId}&timestamp=gte:${nowSec - BURN_WINDOW_SEC}&order=desc&limit=100`;
  for (let page = 0; path && page < 20; page++) {
    const r: { transactions: MirrorTx[]; links?: { next: string | null } } | null = await m.get(path);
    if (!r) break;
    txs.push(...r.transactions);
    path = r.links?.next ?? null;
  }
  return { txs, complete: path === null };
}

/** Every chain input of the runway, read now (no cache). Same reads as the agent's observeTreasury. */
export async function observeTreasury(nowSec: number): Promise<TreasuryObservation> {
  const c = webConfig();
  const t = c.deployment?.treasury;
  if (!t) throw new Error(c.deploymentError ?? "no treasury configured for this network");
  const m = new MirrorClient(c.constants.hedera.mirrorUrl);
  const [acct, stable, feed, pool, txs] = await Promise.all([
    m.getAccount(t.id),
    m.isTokenAssociated(t.id, c.stable.id),
    readFeed(),
    readPool().catch(() => null),
    readTreasuryTxs(m, t.id, nowSec).catch(() => ({ txs: [] as MirrorTx[], complete: false })),
  ]);
  if (!acct?.balance) throw new Error(`treasury ${t.id} not readable on the mirror`);
  const o = c.constants.oracle;
  return {
    treasuryId: t.id,
    usdcTokenId: c.stable.id,
    holdings: { tinybar: BigInt(acct.balance.balance), usd6: stable.balance },
    feed,
    pool,
    txs: txs.txs,
    txsComplete: txs.complete,
    guard: { maxAgeSec: o.maxAgeSec, maxMoveBps: o.maxMoveBps, recoveryReads: o.recoveryReads, dexBandBps: o.dexBandBps },
  };
}

export interface ComputedRunway {
  live: LiveRunway;
  observation: TreasuryObservation;
  /** "12.345 months", as served by live.<name> */
  runway: string;
  inputs: string;
}

export async function computeRunway(policy: Policy): Promise<ComputedRunway> {
  const nowSec = Math.floor(Date.now() / 1000);
  const observation = await withTimeout(observeTreasury(nowSec), 15_000, "chain reads");
  const live = liveRunway(policy, observation, nowSec);
  return { live, observation, runway: formatMonths(live.view.runwayMilliMonths), inputs: runwayInputs(observation, live) };
}

/** For the gateway: one shared computation per 20 s (each CCIP-Read lookup asks once per text record). */
export function gatewayRunway(policy: Policy, policyHash: string): Promise<ComputedRunway> {
  return cached(`gateway-runway:${policyHash}`, 20_000, () => computeRunway(policy));
}
