// Phase 12 evidence: read the agent's HCS log back from the mirror and prove there are no duplicates.
//   pnpm agent:audit            every message the agent wrote, grouped by idempotency key
// A duplicate = two messages with the same envelope id (the idempotency key). Exit 1 if any.
import { ConfigError, loadConfig, loadDeployment } from "@runway/config";
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { loadRepoEnv } from "./lib/env.js";

async function main(): Promise<number> {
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
  const agentId = (cfg.env as Record<string, string | undefined>).AGENT_ID!;
  const d = loadDeployment(cfg.network);
  const mirror = new MirrorClient(cfg.constants.hedera.mirrorUrl);
  console.log(`\nAgent ${agentId} HCS audit (${cfg.network})`);
  const seen = new Map<string, { topic: string; seq: number; type: string; ts: string }[]>();
  for (const [name, t] of Object.entries(d.topics ?? {})) {
    if (!t?.id) continue;
    const msgs = await mirror.listTopicMessages(t.id);
    let mine = 0;
    for (const m of msgs) {
      const e = decodeMirrorMessage(m.message);
      if (!e || e.agent !== agentId) continue;
      mine++;
      const list = seen.get(e.id) ?? [];
      list.push({ topic: name, seq: m.sequence_number, type: e.type, ts: e.ts });
      seen.set(e.id, list);
    }
    console.log(`  ${name.padEnd(10)} ${t.id}: ${msgs.length} message(s), ${mine} from the agent`);
  }
  const byType = new Map<string, number>();
  for (const [, l] of seen) byType.set(l[0]!.type, (byType.get(l[0]!.type) ?? 0) + 1);
  for (const [t, n] of byType) console.log(`    ${t}: ${n} unique key(s)`);
  const dupes = [...seen].filter(([, l]) => l.length > 1);
  for (const [id, l] of dupes) console.error(`  DUPLICATE ${id}: ${l.map((x) => `${x.topic}#${x.seq}`).join(", ")}`);
  console.log(dupes.length ? `\n  FAILED: ${dupes.length} duplicated key(s)` : `\n  OK: ${seen.size} key(s), no duplicates`);
  return dupes.length ? 1 : 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
