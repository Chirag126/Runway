import "server-only";
// One page of an HCS topic from the mirror node (newest first, `sequencenumber=lt:<before>` for older pages).
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { decodePage, FILTERS, type Filter, type LogEntry, type RawMessage } from "../log";
import { cached, empty, failed, ok, withTimeout, type Loaded } from "../result";
import { webConfig } from "./config";

export const TOPICS = ["decisions", "plans", "governance"] as const;
export type TopicName = (typeof TOPICS)[number];
export const PAGE_SIZE = 50;
const SCAN_PAGES = 8;

/** Topic a filter's messages are written to (the agent logs decisions, purchases, swaps and DCA to `decisions`). */
export function topicFor(filter: Filter, asked: TopicName): TopicName {
  if (filter === "plans") return "plans";
  if (filter === "all") return asked;
  return "decisions";
}

export interface LogPage {
  topic: TopicName;
  topicId: string;
  entries: LogEntry[];
  skipped: number;
  nextBefore: number | null;
  before: number | null;
}

export async function getLogPage(topic: TopicName, filter: Filter, before: number | null): Promise<Loaded<LogPage>> {
  const c = webConfig();
  const id = c.deployment?.topics?.[topic]?.id;
  if (!id) return empty(`No ${topic} topic configured`);
  try {
    return await cached(`log:${topic}:${filter}:${before ?? "head"}`, 15_000, () =>
      withTimeout(
        (async () => {
          const m = new MirrorClient(c.constants.hedera.mirrorUrl);
          const types = FILTERS[filter] ?? null;
          // "all" reads one page. A filter scans up to SCAN_PAGES pages of 100 (heartbeats outnumber everything
          // else, so the latest 50 messages often hold no swap or purchase) until it has PAGE_SIZE matches.
          const entries: LogPage["entries"] = [];
          let skipped = 0;
          let cursor = before;
          let nextBefore: number | null = null;
          for (let i = 0; i < (types ? SCAN_PAGES : 1); i++) {
            const limit = types ? 100 : PAGE_SIZE;
            const path = `/api/v1/topics/${id}/messages?order=desc&limit=${limit}${cursor ? `&sequencenumber=lt:${cursor}` : ""}`;
            const r = await m.get<{ messages: RawMessage[] }>(path);
            const raw = r?.messages ?? [];
            const pg = decodePage(raw, (b) => decodeMirrorMessage(b) as never, types, limit);
            entries.push(...pg.entries);
            skipped += pg.skipped;
            nextBefore = pg.nextBefore;
            if (nextBefore === null || entries.length >= PAGE_SIZE) break;
            cursor = nextBefore;
          }
          const page = { entries: entries.slice(0, PAGE_SIZE), skipped, nextBefore: entries.length > PAGE_SIZE ? entries[PAGE_SIZE - 1]!.sequence : nextBefore };
          return ok({ topic, topicId: id, before, ...page });
        })(),
        20_000,
        "HCS log",
      ),
    );
  } catch (e) {
    return failed(e);
  }
}
