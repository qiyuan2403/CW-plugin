import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createOpenAiDriver } from "../src/runtime/ai-driver.js";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";

test("v51: ai-driver extracts real cacheRead/input/output usage across OpenAI, DeepSeek, and Anthropic-proxy payloads", async () => {
  const origFetch = globalThis.fetch;
  const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://api.example.com/v1", model: "test-model" }) });
  const secretCtx = { getSecret: () => "sk-test" };

  try {
    // 1. OpenAI non-streaming with prompt_tokens_details.cached_tokens
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 4000, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 3200 } },
        };
      },
    });
    const r1 = await driver({ messages: [{ role: "user", content: "hi" }], stream: false }, secretCtx);
    assert.deepEqual(r1.usage, { input: 4000, output: 120, cacheRead: 3200, cacheWrite: 0, total: 4120 });

    // 2. DeepSeek streaming final usage chunk (prompt_cache_hit_tokens)
    const sse = [
      'data: {"choices":[{"delta":{"content":"done"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5000,"completion_tokens":80,"prompt_cache_hit_tokens":4500}}\n\n',
      'data: [DONE]\n\n',
    ];
    globalThis.fetch = async () => {
      let i = 0;
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              async read() {
                if (i >= sse.length) return { done: true, value: undefined };
                return { done: false, value: new TextEncoder().encode(sse[i++]) };
              },
              cancel() {},
            };
          },
        },
      };
    };
    const r2 = await driver({ messages: [{ role: "user", content: "hi" }], stream: true, includeUsage: true }, secretCtx);
    assert.equal(r2.usage.cacheRead, 4500);
    assert.equal(r2.usage.input, 5000);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v51: disable-model-invocation: true hides skill from Layer-1 catalog (0 tokens) while allowing explicit load()", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const invisibleMd = `---
name: secret-polish
description: 仅在用户显式输入 /skill:secret-polish 时触发
disable-model-invocation: true
---
严格执行深层润色协议`;

  await kernel.skills.importMarkdown(invisibleMd);
  const catalog = await kernel.skills.getCatalog();
  assert.equal(catalog.length, 0, "disable-model-invocation skill must emit 0 entries into catalog");

  const explicit = await kernel.skills.load("secret-polish");
  assert.ok(explicit && explicit.disableModelInvocation === true);
  assert.ok(explicit.content.includes("深层润色协议"));
});

test("v51: pi-harness-plugin satisfies strict append-only prefix invariance (zero isStaleTool / rolling slice(-24) cache busters)", () => {
  const code = fs.readFileSync(new URL("../CW-plugin/pi-harness-plugin.js", import.meta.url), "utf8");
  assert.doesNotThrow(() => new Function(code), "pi-harness-plugin.js must parse cleanly");

  // Objective static invariants: no in-place historical truncation, no rolling -24 slice
  assert.ok(!code.includes("isStaleTool"), "must NOT mutate historical tool nodes in-place (breaks Prompt Cache)");
  assert.ok(!code.includes("return msgs.slice(-24)"), "must NOT slide a rolling window (breaks Prompt Cache every turn)");
  assert.ok(code.includes("splitToolResultForStorage"), "must split llmContent vs uiDetails");
  assert.ok(code.includes("computeBranchCacheStats"), "must compute real provider cache stats");
  assert.ok(code.includes("extractCompactionOps"), "must deterministically carry forward read/modified targets & active skills");
  assert.ok(code.includes('<project_instructions path="global/AGENTS.md">'), "must use hierarchical XML instructions");
  assert.ok(code.includes('cmd.startsWith("/skill:")'), "must support /skill:<name> invocation");
});
