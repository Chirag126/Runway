// HCS message formats for Runway's three audit topics. Versioned JSON, one message per HCS
// transaction (≤ 1024 bytes, so mirror readers never have to reassemble chunks). Large content
// (full plans) lives in ENS; HCS carries its hash.
import { z } from "zod";
import { TOPIC_NAMES } from "@runway/config";

export const TOPICS = TOPIC_NAMES;
export type TopicName = (typeof TOPICS)[number];

/** Which message types may appear on which topic. "selftest" is a labelled connectivity check. */
export const TOPIC_TYPES = {
  decisions: ["decision", "swap-intent", "swap-executed", "swap-scheduled", "swap-refused", "purchase-intent", "purchase-receipt", "purchase-skipped", "dca-intent", "dca-executed", "dca-skipped", "selftest"],
  plans: ["plan-drafted", "plan-approved", "plan-deployed", "plan-activated", "plan-superseded", "plan-executed", "heartbeat-sent", "heartbeat-withheld", "heartbeat-missed", "fallback-armed", "plan-rearmed", "selftest"],
  governance: ["signer-mismatch", "policy-changed", "selftest"],
} as const satisfies Record<TopicName, readonly string[]>;

export type MessageType = (typeof TOPIC_TYPES)[TopicName][number];

export const HCS_SCHEMA = "runway.hcs/1" as const;
export const HCS_MAX_BYTES = 1024;

const hash32 = z.string().regex(/^0x[0-9a-f]{64}$/, "expected 0x-prefixed 32-byte lowercase hex");

export const envelopeSchema = z
  .object({
    schema: z.literal(HCS_SCHEMA),
    network: z.enum(["testnet", "mainnet"]),
    topic: z.enum(TOPICS),
    type: z.string(),
    /** Idempotency key: the same id is never written twice. */
    id: z.string().min(8).max(80),
    /** UTC ISO-8601 timestamp of when the agent produced the message. */
    ts: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/),
    /** Hedera account that produced the message (the topic's submit key holder). */
    agent: z.string().regex(/^\d+\.\d+\.\d+$/),
    policyHash: hash32.nullable(),
    planHash: hash32.nullable(),
    payload: z.record(z.string(), z.unknown()),
  })
  .superRefine((m, ctx) => {
    const allowed = TOPIC_TYPES[m.topic] as readonly string[];
    if (!allowed.includes(m.type)) {
      ctx.addIssue({ code: "custom", message: `type "${m.type}" not allowed on topic ${m.topic}` });
    }
  });

export type HcsEnvelope = z.infer<typeof envelopeSchema>;

/** Validate and serialize an envelope; throws if invalid or larger than one HCS chunk. */
export function encodeEnvelope(msg: HcsEnvelope): Uint8Array {
  const parsed = envelopeSchema.parse(msg);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed));
  if (bytes.length > HCS_MAX_BYTES) {
    throw new Error(`HCS message is ${bytes.length} bytes; limit ${HCS_MAX_BYTES}. Put large content in ENS and log its hash.`);
  }
  return bytes;
}

/** Parse a message as returned by the mirror node (base64). Returns null for non-Runway messages. */
export function decodeMirrorMessage(base64: string): HcsEnvelope | null {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
  } catch {
    return null;
  }
  const r = envelopeSchema.safeParse(json);
  return r.success ? r.data : null;
}
