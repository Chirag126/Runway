// Anthropic Messages API with structured output (docs: platform.claude.com/docs/en/build-with-claude/structured-outputs):
//   POST /v1/messages, headers x-api-key + anthropic-version, body.output_config.format = { type: "json_schema", schema }.
//   The JSON arrives as the text content block. stop_reason "refusal" or "max_tokens" means the text may not
//   match the schema, so both are treated as malformed. No SDK: one fetch, injectable for tests.
import type { LlmOutcome } from "./engine.js";
import { parseProposal, PROPOSAL_JSON_SCHEMA, SYSTEM_PROMPT } from "./proposal.js";
import type { JsonCaller } from "./structured.js";

export const DEFAULT_LLM_MODEL = "claude-haiku-5-5";
const ENDPOINT = "https://api.anthropic.com/v1/messages";

export interface LlmConfig {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

interface MessagesResponse {
  stop_reason?: string;
  content?: { type: string; text?: string }[];
  error?: { type?: string; message?: string };
}

/** Generic structured-JSON call (any schema). The proposer and the planner both use it. */
export function anthropicJson(c: LlmConfig): JsonCaller {
  const doFetch = c.fetchImpl ?? ((u, i) => fetch(u, i));
  const model = c.model ?? DEFAULT_LLM_MODEL;
  return async (req) => {
    let res: Response;
    try {
      res = await doFetch(ENDPOINT, {
        method: "POST",
        headers: { "x-api-key": c.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens ?? 400,
          system: req.system,
          messages: [{ role: "user", content: req.user }],
          output_config: { format: { type: "json_schema", schema: req.schema } },
        }),
        signal: AbortSignal.timeout(c.timeoutMs ?? 30_000),
      });
    } catch (e) {
      return { kind: "error", error: `request failed: ${e instanceof Error ? e.name : "unknown"}` };
    }
    let body: MessagesResponse;
    try {
      body = (await res.json()) as MessagesResponse;
    } catch {
      return { kind: "error", error: `HTTP ${res.status}, body is not JSON` };
    }
    // Never echo the key; error messages from the API do not contain it.
    if (!res.ok) return { kind: "error", error: `HTTP ${res.status} ${body.error?.type ?? ""}`.trim() };
    if (body.stop_reason === "refusal" || body.stop_reason === "max_tokens") return { kind: "malformed", error: `stop_reason ${body.stop_reason}` };
    const text = body.content?.find((b) => b.type === "text")?.text;
    if (typeof text !== "string") return { kind: "malformed", error: "no text block" };
    return { kind: "ok", text };
  };
}

export function anthropicProposer(c: LlmConfig): (context: unknown) => Promise<LlmOutcome> {
  const call = anthropicJson(c);
  return async (context) => {
    const r = await call({ system: SYSTEM_PROMPT, user: `Treasury state (JSON):\n${JSON.stringify(context)}\n\nPropose one action.`, schema: PROPOSAL_JSON_SCHEMA as unknown as Record<string, unknown> });
    if (r.kind !== "ok") return r;
    const p = parseProposal(r.text);
    return p.ok ? { kind: "ok", proposal: p.proposal } : { kind: "malformed", error: p.error };
  };
}

/** Provider from the key's shape: Google AI Studio "AIza…", NVIDIA API Catalog "nvapi-…"; anything else is Anthropic. */
export function llmProvider(apiKey: string): "gemini" | "anthropic" | "nvidia" {
  return apiKey.startsWith("AIza") ? "gemini" : apiKey.startsWith("nvapi-") ? "nvidia" : "anthropic";
}
