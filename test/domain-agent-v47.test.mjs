import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createOpenAiDriver } from "../src/runtime/ai-driver.js";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

test("v47: ai-driver supports non-streaming & streaming native OpenAI tool_calls", async () => {
  const seenBodies = [];
  const origFetch = globalThis.fetch;

  try {
    // 1. Non-streaming tool_calls with empty content
    globalThis.fetch = async (url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: "",
                  reasoning_content: "先检索角色卡再校验",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "verify_card", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          };
        },
      };
    };

    const driver = createOpenAiDriver({
      getConfig: () => ({ baseUrl: "https://api.example.com/v1", model: "gpt-test" }),
    });
    const secretCtx = { getSecret: () => "sk-test" };

    const r1 = await driver({
      messages: [{ role: "user", content: "检查这张卡" }],
      stream: false,
      tools: [{ type: "function", function: { name: "verify_card", parameters: { type: "object", properties: {} } } }],
      tool_choice: "auto",
    }, secretCtx);
    assert.equal(seenBodies[0].tools.length, 1);
    assert.equal(seenBodies[0].tool_choice, "auto");
    assert.equal(r1.toolCalls.length, 1);
    assert.equal(r1.toolCalls[0].name, "verify_card");
    assert.deepEqual(r1.toolCalls[0].args, {});
    assert.equal(r1.think, "先检索角色卡再校验");

    // 2. Streaming split delta.tool_calls chunks
    const sseChunks = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"search_card","arguments":"{\\"query\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"学院\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"verify_card","arguments":"{}"}}]}}]}\n\n',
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
                if (i >= sseChunks.length) return { done: true, value: undefined };
                return { done: false, value: new TextEncoder().encode(sseChunks[i++]) };
              },
              cancel() {},
            };
          },
        },
      };
    };

    const r2 = await driver({
      messages: [{ role: "user", content: "搜学院并校验" }],
      stream: true,
      tools: [{ type: "function", function: { name: "search_card", parameters: { type: "object", properties: {} } } }],
    }, secretCtx);
    assert.equal(r2.toolCalls.length, 2);
    assert.equal(r2.toolCalls[0].name, "search_card");
    assert.deepEqual(r2.toolCalls[0].args, { query: "学院" });
    assert.equal(r2.toolCalls[0].rawArguments, '{"query":"学院"}');
    assert.equal(r2.toolCalls[1].name, "verify_card");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v47: kernel.worldbook.simulate handles constant, regex, selective, and multi-pass recursion", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "白银钟楼",
    description: "一段测试引言。",
    personality: "{{user}}是钟楼学徒。",
    first_mes: "『钟声响了。』",
    worldInfo: [
      { comment: "样式规范", keys: [], constant: true, position: "before_char", order: 1, content: "固定渲染规范" },
      { comment: "钟楼设定", keys: ["钟楼"], constant: false, position: "at_depth", depth: 2, order: 10, content: "钟楼地下藏有星盘。" },
      { comment: "星盘秘密", keys: ["星盘"], constant: false, position: "at_depth", depth: 2, order: 20, content: "星盘指向北境。", preventRecursion: true },
      { comment: "北境禁区", keys: ["北境"], constant: false, position: "at_depth", depth: 2, order: 30, content: "不应被 preventRecursion 触发。" },
      { comment: "正则测试", keys: ["/第\\d+层/"], useRegex: true, constant: false, position: "at_depth", depth: 2, order: 40, content: "楼层机关开启。" },
      { comment: "双关键词测试", keys: ["密室"], keysecondary: ["钥匙"], selective: true, constant: false, position: "at_depth", depth: 2, order: 50, content: "密室打开。" },
    ],
  });

  const sim1 = await kernel.worldbook.simulate(card.id, "你走进了钟楼第3层，看见密室门。", { allowRecursion: true, maxPasses: 4 });
  const hitNames = sim1.hits.map((h) => h.comment);
  assert.ok(hitNames.includes("样式规范"), "constant entry must trigger");
  assert.ok(hitNames.includes("钟楼设定"), "keyword entry must trigger on pass 1");
  assert.ok(hitNames.includes("星盘秘密"), "recursive entry must trigger on pass 2");
  assert.ok(!hitNames.includes("北境禁区"), "preventRecursion must stop pass 3 recursion");
  assert.ok(hitNames.includes("正则测试"), "useRegex key must trigger");
  assert.ok(!hitNames.includes("双关键词测试"), "selective entry without secondary key must not trigger");

  const sim2 = await kernel.worldbook.simulate(card.id, "你拿着钥匙走向密室。", { allowRecursion: false });
  assert.ok(sim2.hits.some((h) => h.comment === "双关键词测试"), "selective entry with both keys must trigger");
});

test("v47: kernel.verify.card catches domain bugs and verifies live regex render on first_mes", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });

  // Card with deliberate domain defects
  const badCard = await kernel.cards.create({
    name: "测试卡",
    description: "引言",
    personality: "设定",
    first_mes: "『未闭合的引号<tag>hello</tag>",
    worldInfo: [
      { comment: "错误位置", keys: [], constant: false, position: "invalid_pos", order: 10, content: "内容" },
    ],
    regexScripts: [
      { scriptName: "冲突脚本", findRegex: "/<tag>(.*?)<\\/tag>/g", replaceString: "<b>$1</b>", markdownOnly: true, promptOnly: true },
      { scriptName: "坏正则", findRegex: "/[unclosed/g", replaceString: "x", markdownOnly: true, promptOnly: false },
    ],
  });

  const badReport = await kernel.verify.card(badCard.id);
  assert.equal(badReport.ok, false);
  const areas = badReport.issues.map((x) => x.area);
  const msgs = badReport.issues.map((x) => x.message).join(" | ");
  assert.ok(areas.includes("first_mes"), `expected first_mes issue, got: ${msgs}`);
  assert.ok(areas.includes("worldInfo"), `expected worldInfo issue, got: ${msgs}`);
  assert.ok(areas.includes("regexScripts"), `expected regexScripts issue, got: ${msgs}`);
  assert.ok(badReport.errorCount >= 2, `expected >=2 errors, got ${badReport.errorCount}: ${msgs}`);

  // Valid RP-Hub card with live regex render check
  const goodCard = await kernel.cards.create({
    name: "晴空下的旧书店",
    description: "你在雨后的巷口推开了旧书店的木门。",
    personality: "{{user}}是常客。",
    first_mes: "『欢迎光临。』[CARD]旧书店[/CARD]",
    worldInfo: [
      { comment: "样式规范", keys: [], constant: true, position: "before_char", order: 1, content: "输出单行内联卡片。" },
    ],
    regexScripts: [
      { scriptName: "书店卡片", findRegex: "/\\[CARD\\](.*?)\\[\\/CARD\\]/g", replaceString: "<div style=\"padding:8px\">$1</div>", markdownOnly: true, promptOnly: false },
    ],
  });

  const goodReport = await kernel.verify.card(goodCard.id);
  assert.equal(goodReport.ok, true, `Expected clean verify, got issues: ${JSON.stringify(goodReport.issues)}`);
  assert.equal(goodReport.regexPreview.unchanged, false);
  assert.equal(goodReport.regexPreview.appliedCount, 1);
  assert.ok(goodReport.budget.approxAlwaysActiveTokens > 0);
});

test("v47: plugin-host exposes verify & worldbook.simulate to main-shell and sandbox plugins", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "沙盒验证卡",
    description: "引言",
    personality: "设定",
    first_mes: "『测试』",
    worldInfo: [{ comment: "样式规范", keys: [], constant: true, position: "before_char", order: 1, content: "规范" }],
  });
  const host = createPluginHost(kernel);

  let mainResult = null;
  host.register("test.main.verify", async (ctx) => {
    const v = await ctx.verify.card(card.id);
    const s = await ctx.worldbook.simulate(card.id, "测试文本");
    mainResult = { vOk: v.ok, hitCount: s.hitCount };
  });
  await host.activate("test.main.verify");
  assert.deepEqual(mainResult, { vOk: true, hitCount: 1 });

  await host.registerSandboxed("test.sandbox.verify", `
    const v = await cw.verify.card(${JSON.stringify(card.id)});
    const s = await cw.worldbook.simulate(${JSON.stringify(card.id)}, "测试文本");
    await cw.kv.set("res", { vOk: v.ok, hitCount: s.hitCount });
  `);
  await host.activate("test.sandbox.verify");
  const sandboxResult = await kernel.kv.get("plugin:test.sandbox.verify", "res");
  assert.deepEqual(sandboxResult, { vOk: true, hitCount: 1 });
});

test("v47: pi-harness-plugin syntax & domain tools check", () => {
  const code = fs.readFileSync(new URL("../CW-plugin/pi-harness-plugin.js", import.meta.url), "utf8");
  assert.doesNotThrow(() => new Function(code), "pi-harness-plugin.js must parse as valid JS");
  for (const sym of ["PI_OPENAI_TOOLS", "search_card", "simulate_worldbook", "verify_card", "extractBalancedJsonObject"]) {
    assert.ok(code.includes(sym), `pi-harness-plugin.js must include ${sym}`);
  }
  assert.ok(!code.includes("角色卡工坊 2.0"), "pi-harness-plugin.js must not reference old 2.0 branding in system prompt");
});
