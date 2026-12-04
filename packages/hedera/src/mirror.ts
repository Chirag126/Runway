// Minimal typed mirror node REST client (read-only, free). Only the fields Runway uses are typed.
import { mirrorKeyToNode, type KeyNode, type MirrorKey } from "./keys.js";

export interface MirrorAccount {
  account: string;
  evm_address: string | null;
  key: MirrorKey | null;
  balance: { balance: number; timestamp: string } | null;
  deleted: boolean;
  memo: string;
  max_automatic_token_associations: number;
}

export interface MirrorTopic {
  topic_id: string;
  memo: string;
  admin_key: MirrorKey | null;
  submit_key: MirrorKey | null;
  deleted: boolean;
  created_timestamp: string;
}

export interface MirrorTopicMessage {
  consensus_timestamp: string;
  message: string; // base64
  payer_account_id: string;
  sequence_number: number;
  topic_id: string;
  running_hash: string;
  chunk_info: { number: number; total: number } | null;
}

export class MirrorError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`mirror ${path}: HTTP ${status}`);
    this.name = "MirrorError";
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class MirrorClient {
  constructor(
    readonly baseUrl: string,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
    private readonly timeoutMs = 15_000,
  ) {}

  /** GET a mirror path. Returns null on 404, throws MirrorError on other non-200 codes. */
  async get<T>(path: string): Promise<T | null> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new MirrorError(res.status, path);
    return (await res.json()) as T;
  }

  getAccount(id: string) {
    return this.get<MirrorAccount>(`/api/v1/accounts/${id}`);
  }

  async getAccountKey(id: string): Promise<KeyNode | null> {
    const a = await this.getAccount(id);
    return a ? mirrorKeyToNode(a.key) : null;
  }

  getTopic(id: string) {
    return this.get<MirrorTopic>(`/api/v1/topics/${id}`);
  }

  getTopicMessage(topicId: string, sequence: number) {
    return this.get<MirrorTopicMessage>(`/api/v1/topics/${topicId}/messages/${sequence}`);
  }

  async isTokenAssociated(accountId: string, tokenId: string): Promise<{ associated: boolean; balance: bigint }> {
    const r = await this.get<{ tokens: { token_id: string; balance: number }[] }>(
      `/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`,
    );
    const t = r?.tokens.find((x) => x.token_id === tokenId);
    return { associated: !!t, balance: BigInt(t?.balance ?? 0) };
  }

  /** Poll until a topic message exists (mirror lags consensus by a few seconds). */
  /**
   * Every message on a topic after `afterSequence`, oldest first (paginated; bounded by maxPages x 100).
   * Used by the agent to rebuild its state from its own audit log on every start.
   */
  async listTopicMessages(topicId: string, afterSequence = 0, maxPages = 50): Promise<MirrorTopicMessage[]> {
    const out: MirrorTopicMessage[] = [];
    let path: string | null = `/api/v1/topics/${topicId}/messages?order=asc&limit=100&sequencenumber=gte:${afterSequence + 1}`;
    for (let page = 0; path && page < maxPages; page++) {
      const r: { messages: MirrorTopicMessage[]; links?: { next: string | null } } | null = await this.get(path);
      if (!r) break;
      out.push(...r.messages);
      path = r.links?.next ?? null;
    }
    return out;
  }

  async waitForTopicMessage(topicId: string, sequence: number, timeoutMs = 60_000, intervalMs = 2_000): Promise<MirrorTopicMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.getTopicMessage(topicId, sequence);
      if (m) return m;
      if (Date.now() > deadline) throw new Error(`topic ${topicId} message #${sequence} not on mirror after ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}
