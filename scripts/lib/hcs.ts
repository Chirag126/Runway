// Agent-signed HCS log entries from local scripts (the topics' submit key is the agent's, so only the agent key can
// write; it comes from the local .env). Idempotent: an id already on the topic is not written again.
import { TopicId, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import type { Deployment, NetworkName } from "@runway/config";
import { decodeMirrorMessage, encodeEnvelope, type HcsEnvelope, type MirrorClient } from "@runway/hedera";
import { createClient, executeOk, parseEcdsaPrivateKey } from "@runway/hedera/sdk";

export async function agentLog(o: {
  network: NetworkName;
  d: Deployment;
  mirror: MirrorClient;
  agentId: string;
  agentKey: string | undefined;
  topic: HcsEnvelope["topic"];
  type: string;
  id: string;
  policyHash: string | null;
  planHash: string | null;
  payload: Record<string, unknown>;
}): Promise<{ sequence: number; tx: string } | "exists" | "no-key"> {
  const topicId = o.d.topics?.[o.topic]?.id;
  if (!topicId) throw new Error(`no ${o.topic} topic in deployments`);
  for (const m of await o.mirror.listTopicMessages(topicId)) if (decodeMirrorMessage(m.message)?.id === o.id) return "exists";
  if (!o.agentKey) return "no-key";
  const msg = encodeEnvelope({
    schema: "runway.hcs/1",
    network: o.network,
    topic: o.topic,
    type: o.type,
    id: o.id,
    ts: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    agent: o.agentId,
    policyHash: o.policyHash,
    planHash: o.planHash,
    payload: o.payload,
  } as HcsEnvelope);
  const client = createClient(o.network, o.agentId, parseEcdsaPrivateKey(o.agentKey));
  try {
    const r = await executeOk(new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topicId)).setMessage(msg), client, `HCS ${o.type}`);
    return { sequence: Number(r.receipt.topicSequenceNumber?.toString() ?? 0), tx: r.txId };
  } finally {
    client.close();
  }
}
