import "server-only";
// One page of an HCS topic from the mirror node (newest first, `sequencenumber=lt:<before>` for older pages).
import { decodeMirrorMessage, MirrorClient } from "@runway/hedera";
import { decodePage, FILTERS, type Filter, type LogEntry, type RawMessage } from "../log";
import { cached, empty, failed, ok, withTimeout, type Loaded } from "../result";
import { webConfig } from "./config";

export const TOPICS = ["decisions", "plans", "governance"] as const;
export type TopicName = (typeof TOPICS)[number];
export const PAGE_SIZE = 50;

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
          const path = `/api/v1/topics/${id}/messages?order=desc&limit=${PAGE_SIZE}${before ? `&sequencenumber=lt:${before}` : ""}`;
          const r = await m.get<{ messages: RawMessage[] }>(path);
          const raw = r?.messages ?? [];
          const page = decodePage(raw, (b) => decodeMirrorMessage(b) as never, FILTERS[filter] ?? null, PAGE_SIZE);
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
