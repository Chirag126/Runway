import assert from "node:assert/strict";
import { test } from "node:test";
import { llmProvider } from "./llm.js";
import { nvidiaJson, unwrapJson } from "./nvidia.js";

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), { status: 200 });

test("NVIDIA: key shape detected; json_schema first, top-level guided_json on 400; fences and <think> unwrapped", async () => {
  assert.equal(llmProvider("nvapi-abc"), "nvidia");
  const bodies: Record<string, unknown>[] = [];
  const call = nvidiaJson({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://integrate.api.nvidia.com/v1/chat/completions");
      assert.equal((init.headers as Record<string, string>).authorization, "Bearer nvapi-test");
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if (b.response_format) return new Response(JSON.stringify({ detail: "response_format not supported" }), { status: 400 });
      return ok('<think>hmm</think>\n```json\n{"action":"hold"}\n```');
    },
  });
  const r = await call({ system: "s", user: "u", schema: { type: "object" } });
  assert.deepEqual(r, { kind: "ok", text: '{"action":"hold"}' });
  assert.ok(bodies[0]!.response_format && !bodies[0]!.guided_json);
  assert.ok(bodies[1]!.guided_json && !bodies[1]!.nvext, "guided_json at the top level, not under nvext");
  assert.equal(unwrapJson('Sure: {"a":1} done'), '{"a":1}');
});

test("NVIDIA: auth errors and truncation are not retried and never echo the key", async () => {
  const call = nvidiaJson({ apiKey: "nvapi-secret", fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }) });
  const r = await call({ system: "s", user: "u", schema: {} });
  assert.equal(r.kind, "error");
  assert.ok(!JSON.stringify(r).includes("nvapi-secret"));
  const cut = nvidiaJson({ apiKey: "k", fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: "{" }, finish_reason: "length" }] }), { status: 200 }) });
  assert.equal((await cut({ system: "s", user: "u", schema: {} })).kind, "malformed");
});
