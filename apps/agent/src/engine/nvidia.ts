// NVIDIA API Catalog (build.nvidia.com; keys start with "nvapi-"): an OpenAI-compatible endpoint,
//   POST https://integrate.api.nvidia.com/v1/chat/completions, Authorization: Bearer <key>.
// Structured output: the hosted endpoint accepts OpenAI `response_format: {type: "json_schema", json_schema}`; it
// rejects `nvext.guided_json` (HTTP 400) but accepts `guided_json` at the top level, so a 400/422 on the first form
// retries once with the second. The text is parsed and validated by the caller as with every provider; a reply
// wrapped in ``` fences or preceded by <think>...</think> is unwrapped first.
import type { LlmOutcome } from "./engine.js";
import { parseProposal, PROPOSAL_JSON_SCHEMA, SYSTEM_PROMPT } from "./proposal.js";
import type { JsonCaller } from "./structured.js";

// meta/llama-3.3-70b-instruct was retired from the catalog (HTTP 410). When the configured model answers 404/410,
// the client lists GET /v1/models once and switches to the first available model from MODEL_PREFERENCE.
export const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
export const MODEL_PREFERENCE = [
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "mistralai/mistral-large-4-1t-a52b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "google/gemma-3-12b-it",
  "z-ai/glm-5.3-flash",
  "minimaxai/minimax-m3.1-flash",
];
const ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions";
const MODELS = "https://integrate.api.nvidia.com/v1/models";

/** First preferred model that the catalog lists and is not `exclude`; null when none. */
export function pickModel(available: readonly string[], exclude: readonly string[]): string | null {
  const have = new Set(available);
  return MODEL_PREFERENCE.find((m) => have.has(m) && !exclude.includes(m)) ?? null;
}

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
  let model = c.model ?? DEFAULT_NVIDIA_MODEL;
  const gone: string[] = [];
  const replace = async (): Promise<boolean> => {
    gone.push(model);
    try {
      const r = await doFetch(MODELS, { headers: { authorization: `Bearer ${c.apiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      const j = (await r.json()) as { data?: { id?: string }[] };
      const next = pickModel((j.data ?? []).map((d) => d.id ?? ""), gone);
      if (!next) return false;
      model = next;
      return true;
    } catch {
      return false;
    }
  };
  const once = async (req: Parameters<JsonCaller>[0]): Promise<Awaited<ReturnType<JsonCaller>> & { gone?: boolean }> => {
    const base = {
      model,
      messages: [
        { role: "system", content: `${req.system}\nAnswer with one JSON object only, matching this JSON schema: ${JSON.stringify(req.schema)}` },
        { role: "user", content: req.user },
      ],
      // Reasoning models (nemotron-3.5) spend most of the budget in <think> first: at 1200 every decision was cut off
      // ("finish_reason length") and the agent fell back to its baseline. 4096 leaves room for the JSON answer.
      max_tokens: Math.max(req.maxTokens ?? 4096, 4096),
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
      if (res.status === 404 || res.status === 410) return { kind: "error", error: `HTTP ${res.status} model ${model} unavailable`, gone: true };
      if (!res.ok) return { kind: "error", error: `HTTP ${res.status} ${(typeof j.error === "string" ? j.error : j.error?.message) ?? j.detail ?? ""}`.trim().slice(0, 200) };
      const ch = j.choices?.[0];
      if (ch?.finish_reason === "length") return { kind: "malformed", error: "finish_reason length" };
      const text = ch?.message?.content;
      if (typeof text !== "string" || !text.trim()) return { kind: "malformed", error: "empty content" };
      return { kind: "ok", text: unwrapJson(text) };
    }
    return { kind: "error", error: last || "no structured-output form accepted" };
  };
  return async (req) => {
    let r = await once(req);
    if (r.gone && (await replace())) r = await once(req);
    const { gone: _g, ...out } = r;
    return out as Awaited<ReturnType<JsonCaller>>;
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
