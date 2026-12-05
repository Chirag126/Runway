// NVIDIA API Catalog (build.nvidia.com; keys start with "nvapi-"): an OpenAI-compatible endpoint,
//   POST https://integrate.api.nvidia.com/v1/chat/completions, Authorization: Bearer <key>.
// Structured output: the hosted endpoint accepts OpenAI `response_format: {type: "json_schema", json_schema}`; it
// rejects `nvext.guided_json` (HTTP 400) but accepts `guided_json` at the top level, so a 400/422 on the first form
// retries once with the second. The text is parsed and validated by the caller as with every provider; a reply
// wrapped in ``` fences or preceded by <think>...</think> is unwrapped first.
import type { LlmOutcome } from "./engine.js";
import { parseProposal, PROPOSAL_JSON_SCHEMA, SYSTEM_PROMPT } from "./proposal.js";
import type { JsonCaller } from "./structured.js";

export const DEFAULT_NVIDIA_MODEL = "meta/llama-3.3-70b-instruct";
const ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions";

export interface NvidiaConfig {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  error?: { message?: string } | string;
  detail?: string;
}

/** Strip a leading <think>…</think> block and ``` fences; return the JSON object text. */
export function unwrapJson(text: string): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) t = fence[1]!.trim();
  if (!t.startsWith("{")) {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a >= 0 && b > a) t = t.slice(a, b + 1);
  }
  return t;
}

export function nvidiaJson(c: NvidiaConfig): JsonCaller {
  const doFetch = c.fetchImpl ?? ((u, i) => fetch(u, i));
  const model = c.model ?? DEFAULT_NVIDIA_MODEL;
  return async (req) => {
    const base = {
      model,
      messages: [
        { role: "system", content: `${req.system}\nAnswer with one JSON object only, matching this JSON schema: ${JSON.stringify(req.schema)}` },
        { role: "user", content: req.user },
      ],
      max_tokens: Math.max(req.maxTokens ?? 600, 600),
      temperature: 0.2,
      stream: false,
    };
    const forms = [{ ...base, response_format: { type: "json_schema", json_schema: { name: "answer", schema: req.schema } } }, { ...base, guided_json: req.schema }];
    let last = "";
    for (const body of forms) {
      let res: Response;
      try {
        res = await doFetch(ENDPOINT, {
          method: "POST",
          headers: { authorization: `Bearer ${c.apiKey}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(c.timeoutMs ?? 45_000),
        });
      } catch (e) {
        return { kind: "error", error: `request failed: ${e instanceof Error ? e.name : "unknown"}` };
      }
      let j: ChatResponse;
      try {
        j = (await res.json()) as ChatResponse;
      } catch {
        return { kind: "error", error: `HTTP ${res.status}, body is not JSON` };
      }
      if (res.status === 400 || res.status === 422) {
        last = `HTTP ${res.status} ${(typeof j.error === "string" ? j.error : j.error?.message) ?? j.detail ?? ""}`.trim().slice(0, 200);
        continue; // try the other structured-output form
      }
      if (!res.ok) return { kind: "error", error: `HTTP ${res.status} ${(typeof j.error === "string" ? j.error : j.error?.message) ?? j.detail ?? ""}`.trim().slice(0, 200) };
      const ch = j.choices?.[0];
      if (ch?.finish_reason === "length") return { kind: "malformed", error: "finish_reason length" };
      const text = ch?.message?.content;
      if (typeof text !== "string" || !text.trim()) return { kind: "malformed", error: "empty content" };
      return { kind: "ok", text: unwrapJson(text) };
    }
    return { kind: "error", error: last || "no structured-output form accepted" };
  };
}

export function nvidiaProposer(c: NvidiaConfig): (context: unknown) => Promise<LlmOutcome> {
  const call = nvidiaJson(c);
  return async (context) => {
    const r = await call({ system: SYSTEM_PROMPT, user: `Treasury state (JSON):\n${JSON.stringify(context)}\n\nPropose one action.`, schema: PROPOSAL_JSON_SCHEMA as unknown as Record<string, unknown> });
    if (r.kind !== "ok") return r;
    const p = parseProposal(r.text);
    return p.ok ? { kind: "ok", proposal: p.proposal } : { kind: "malformed", error: p.error };
  };
}
