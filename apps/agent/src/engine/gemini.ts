// Google Gemini API (AI Studio key) with structured output (docs: ai.google.dev/gemini-api/docs/structured-output):
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent, header x-goog-api-key,
//   body.generationConfig.responseFormat.text = { mimeType: "application/json", schema }.
//   If that returns HTTP 400, one retry uses the older (deprecated, still served) responseMimeType + responseSchema
//   form (OpenAPI subset: no additionalProperties; the zod parser rejects extra keys anyway). Google's error message
//   (which names the offending field; it never contains the key) is kept in the outcome for /health and HCS.
//   The JSON is the text of candidates[0].content.parts. A blocked prompt (promptFeedback.blockReason) or any
//   finishReason other than STOP may not match the schema, so both are treated as malformed. No SDK: one fetch.
import type { LlmOutcome } from "./engine.js";
import { parseProposal, PROPOSAL_JSON_SCHEMA, SYSTEM_PROMPT } from "./proposal.js";
import type { JsonCaller, JsonOutcome } from "./structured.js";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";
const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export interface GeminiConfig {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

interface GenerateResponse {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; status?: string; message?: string };
}

/** OpenAPI-subset form for the legacy responseSchema field: additionalProperties removed at every level. */
function legacySchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(legacySchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) if (k !== "additionalProperties") out[k] = legacySchema(v);
  return out;
}

/** Generic structured-JSON call (any schema). The proposer and the planner both use it. */
export function geminiJson(c: GeminiConfig): JsonCaller {
  const doFetch = c.fetchImpl ?? ((u, i) => fetch(u, i));
  const model = c.model ?? DEFAULT_GEMINI_MODEL;
  return async (req) => {
    const call = async (legacy: boolean): Promise<{ res: Response; body: GenerateResponse } | JsonOutcome> => {
      let res: Response;
      try {
        res = await doFetch(`${BASE}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": c.apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: req.system }] },
            contents: [{ role: "user", parts: [{ text: req.user }] }],
            generationConfig: {
              // Generous: thinking models count reasoning tokens against this limit.
              maxOutputTokens: req.maxTokens ?? 2048,
              ...(legacy
                ? { responseMimeType: "application/json", responseSchema: legacySchema(req.schema) }
                : { responseFormat: { text: { mimeType: "application/json", schema: req.schema } } }),
            },
          }),
          signal: AbortSignal.timeout(c.timeoutMs ?? 30_000),
        });
      } catch (e) {
        return { kind: "error", error: `request failed: ${e instanceof Error ? e.name : "unknown"}` };
      }
      try {
        return { res, body: (await res.json()) as GenerateResponse };
      } catch {
        return { kind: "error", error: `HTTP ${res.status}, body is not JSON` };
      }
    };
    // The key travels in a header, never in the URL, so error text cannot contain it.
    const httpError = (r: { res: Response; body: GenerateResponse }) =>
      `HTTP ${r.res.status} ${r.body.error?.status ?? ""}: ${(r.body.error?.message ?? "").replace(/\s+/g, " ").slice(0, 160)}`.trim();

    let r = await call(false);
    if ("kind" in r) return r;
    if (r.res.status === 400) {
      const first = httpError(r);
      const retry = await call(true);
      if ("kind" in retry) return retry;
      if (!retry.res.ok) return { kind: "error", error: `${first} | legacy: ${httpError(retry)}` };
      r = retry;
    }
    if (!r.res.ok) return { kind: "error", error: httpError(r) };
    const body = r.body;
    if (body.promptFeedback?.blockReason) return { kind: "malformed", error: `blocked ${body.promptFeedback.blockReason}` };
    const cand = body.candidates?.[0];
    if (!cand) return { kind: "malformed", error: "no candidates" };
    if (cand.finishReason && cand.finishReason !== "STOP") return { kind: "malformed", error: `finishReason ${cand.finishReason}` };
    const text = (cand.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === "string").map((p) => p.text).join("");
    if (!text) return { kind: "malformed", error: "no text part" };
    return { kind: "ok", text };
  };
}

export function geminiProposer(c: GeminiConfig): (context: unknown) => Promise<LlmOutcome> {
  const call = geminiJson(c);
  return async (context) => {
    const r = await call({ system: SYSTEM_PROMPT, user: `Treasury state (JSON):\n${JSON.stringify(context)}\n\nPropose one action.`, schema: PROPOSAL_JSON_SCHEMA as unknown as Record<string, unknown> });
    if (r.kind !== "ok") return r;
    const p = parseProposal(r.text);
    return p.ok ? { kind: "ok", proposal: p.proposal } : { kind: "malformed", error: p.error };
  };
}
