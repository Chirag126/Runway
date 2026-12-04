// Provider-neutral structured-output call: the model must answer with JSON matching `schema`. Implemented by
// geminiJson (gemini.ts) and anthropicJson (llm.ts); callers parse and validate the text themselves.
export type JsonOutcome = { kind: "ok"; text: string } | { kind: "error"; error: string } | { kind: "malformed"; error: string };

export type JsonCaller = (req: { system: string; user: string; schema: Record<string, unknown>; maxTokens?: number }) => Promise<JsonOutcome>;
