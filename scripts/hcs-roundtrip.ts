// Phase 2 test: the agent submits a versioned "selftest" message to an audit topic, we read it back
// from the mirror node and compare. Then we prove the submit key is enforced: the operator (not the
// agent) tries to submit and must be rejected with INVALID_SIGNATURE.
//   pnpm hedera:hcs-test                 (topic: decisions)
//   pnpm hedera:hcs-test --topic plans
import { randomUUID } from "node:crypto";
import { TopicId, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { ConfigError, loadConfig, loadDeployment, TOPIC_NAMES, type TopicNameConfig } from "@runway/config";
import { decodeMirrorMessage, encodeEnvelope, envelopeSchema, MirrorClient, type HcsEnvelope } from "@runway/hedera";
import { createClient, executeOk, hashscanUrl, parseEcdsaPrivateKey } from "@runway/hedera/sdk";
import { loadRepoEnv, parseArgs } from "./lib/env.js";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const topicName = String(args.topic ?? "decisions") as TopicNameConfig;
  if (!TOPIC_NAMES.includes(topicName)) throw new Error(`--topic must be one of ${TOPIC_NAMES.join(", ")}`);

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
  if (!env.AGENT_PRIVATE_KEY) throw new Error("AGENT_PRIVATE_KEY is required in your local .env for this test");
  const d = loadDeployment(cfg.network);
  const topicId = d.topics?.[topicName]?.id;
  if (!topicId) throw new Error(`topic ${topicName} not in deployments/${cfg.network}.json; run pnpm hedera:setup first`);

  const mirror = new MirrorClient(cfg.constants.hedera.mirrorUrl);
  const agentKey = parseEcdsaPrivateKey(env.AGENT_PRIVATE_KEY);
  const mirrorAgent = await mirror.getAccountKey(env.AGENT_ID!);
  if (mirrorAgent?.type !== "ecdsa_secp256k1" || mirrorAgent.hex !== agentKey.publicKey.toStringRaw().toLowerCase()) {
    throw new Error("AGENT_PRIVATE_KEY does not match AGENT_ID's key on the mirror node");
  }

  const sent: HcsEnvelope = envelopeSchema.parse({
    schema: "runway.hcs/1",
    network: cfg.network,
    topic: topicName,
    type: "selftest",
    id: `selftest-${randomUUID()}`,
    ts: new Date().toISOString(),
    agent: env.AGENT_ID!,
    policyHash: null,
    planHash: null,
    payload: { purpose: "HCS round-trip connectivity check (not a decision)" },
  });

  console.log(`\nHCS round-trip — runway.${topicName} ${topicId} (${cfg.network})`);
  const agentClient = createClient(cfg.network, env.AGENT_ID!, agentKey);
  let sequence: number;
  try {
    const tx = new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topicId)).setMessage(encodeEnvelope(sent));
    const r = await executeOk(tx, agentClient, "submit selftest");
    sequence = Number(r.receipt.topicSequenceNumber?.toString());
    console.log(`  submitted by agent ${env.AGENT_ID}: sequence #${sequence}  ${hashscanUrl(cfg.constants.hedera.hashscanUrl, "transaction", r.txId)}`);
  } finally {
    agentClient.close();
  }

  const m = await mirror.waitForTopicMessage(topicId, sequence);
  const got = decodeMirrorMessage(m.message);
  const same = got !== null && JSON.stringify(got) === JSON.stringify(sent);
  console.log(`  [${same ? "PASS" : "FAIL"}] mirror returned #${m.sequence_number} at ${m.consensus_timestamp}, payer ${m.payer_account_id}: ${same ? "identical to what was sent" : "differs"}`);

  // Submit-key enforcement: the operator must not be able to write.
  const opClient = createClient(cfg.network, env.OPERATOR_ID!, parseEcdsaPrivateKey(env.OPERATOR_PRIVATE_KEY!));
  let rejected = false;
  try {
    const tx = new TopicMessageSubmitTransaction()
      .setTopicId(TopicId.fromString(topicId))
      .setMessage(encodeEnvelope({ ...sent, id: `selftest-${randomUUID()}`, agent: env.OPERATOR_ID! }));
    await executeOk(tx, opClient, "operator submit");
  } catch (e) {
    rejected = /INVALID_SIGNATURE/.test(String(e));
    if (!rejected) console.log(`  unexpected error: ${String(e)}`);
  } finally {
    opClient.close();
  }
  console.log(`  [${rejected ? "PASS" : "FAIL"}] non-agent submit ${rejected ? "rejected with INVALID_SIGNATURE" : "was NOT rejected"}`);
  console.log(`  topic: ${hashscanUrl(cfg.constants.hedera.hashscanUrl, "topic", topicId)}`);
  return same && rejected ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
