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

test("NVIDIA: a retired model (410) switches once to the first listed preferred model", async () => {
  const seen: string[] = [];
  const call = nvidiaJson({
    apiKey: "nvapi-test",
    model: "meta/llama-3.3-70b-instruct",
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "google/gemma-3-12b-it" }, { id: "mistralai/mistral-large-4-1t-a52b" }] }), { status: 200 });
      const b = JSON.parse(String(init.body)) as { model: string };
      seen.push(b.model);
      if (b.model === "meta/llama-3.3-70b-instruct") return new Response(JSON.stringify({ detail: "The model has reached its end of life" }), { status: 410 });
      return ok('{"action":"hold"}');
    },
  });
  const r = await call({ system: "s", user: "u", schema: {} });
  assert.deepEqual(r, { kind: "ok", text: '{"action":"hold"}' });
  assert.deepEqual(seen, ["meta/llama-3.3-70b-instruct", "mistralai/mistral-large-4-1t-a52b"]);
});

test("NVIDIA: pickModel skips models already gone", async () => {
  const { pickModel } = await import("./nvidia.js");
  assert.equal(pickModel(["nvidia/nemotron-3.5-lightning-30b-a3b", "google/gemma-3-12b-it"], ["nvidia/nemotron-3.5-lightning-30b-a3b"]), "google/gemma-3-12b-it");
  assert.equal(pickModel(["x/y"], []), null);
});
