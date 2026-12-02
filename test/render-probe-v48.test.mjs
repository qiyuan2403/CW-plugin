import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";

test("v48: kernel.verify.regex traces matched scripts, detects unclosed tags & wipeout", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "渲染测试卡",
    first_mes: "『你好』[CARD]状态正常[/CARD]",
    regexScripts: [
      {
        scriptName: "状态卡片",
        findRegex: "/\\[CARD\\](.*?)\\[\\/CARD\\]/g",
        replaceString: "<div style=\"padding:8px\"><span>$1</div>",
        markdownOnly: true,
        promptOnly: false,
      },
    ],
  });

  const res = await kernel.verify.regex(card.id, "");
  assert.equal(res.appliedCount, 1);
  assert.equal(res.matchedScripts[0].scriptName, "状态卡片");
  assert.equal(res.wipedOut, false);
  assert.ok(res.unclosedTags.includes("span"), `expected unclosed span, got ${res.unclosedTags}`);
  assert.ok(res.renderedHtml.includes("状态正常"));
});

test("v48: kernel.verify.promptStack computes ordered stack, token share, and cacheBustWarnings", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "缓存剖析卡",
    system_prompt: "保持冷静简洁。",
    description: "一段简短引言。",
    personality: "非常详尽的核心人设设定，用于测试静态前缀占比与注意力位置分布。",
    first_mes: "『欢迎回来。』",
    worldInfo: [
      { comment: "样式规范", keys: [], constant: true, position: "before_char", order: 1, content: "固定排版规则。" },
      { comment: "动态前置陷阱", keys: ["触发词"], constant: false, position: "before_char", order: 2, content: "这条动态条目插在前面会破坏缓存前缀。" },
      { comment: "深层设定", keys: ["触发词"], constant: false, position: "at_depth", depth: 2, order: 10, content: "深层动态设定。" },
    ],
  });

  const stack = await kernel.verify.promptStack(card.id, "这里提到了触发词。", { allowRecursion: true });
  assert.ok(stack.blockCount >= 5);
  assert.ok(stack.totalApproxTokens > 0);
  assert.ok(stack.staticPrefixRatio < 1, "dynamic before_char should break static prefix");
  assert.equal(stack.cacheBustWarnings.length, 1);
  assert.ok(stack.cacheBustWarnings[0].includes("动态前置陷阱"));
});

test("v48: plugin-host exposes verify.regex & verify.promptStack to sandbox plugins", async () => {
  const kernel = await createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "沙盒剖析卡",
    first_mes: "[TAG]OK[/TAG]",
    personality: "人设",
    regexScripts: [
      { scriptName: "标签", findRegex: "/\\[TAG\\](.*?)\\[\\/TAG\\]/g", replaceString: "<b>$1</b>", markdownOnly: true, promptOnly: false },
    ],
  });
  const host = createPluginHost(kernel);
  await host.registerSandboxed("test.sandbox.v48", `
    const rx = await cw.verify.regex(${JSON.stringify(card.id)}, "");
    const ps = await cw.verify.promptStack(${JSON.stringify(card.id)}, "测试");
    await cw.kv.set("v48", { applied: rx.appliedCount, blocks: ps.blockCount });
  `);
  await host.activate("test.sandbox.v48");
  const out = await kernel.kv.get("plugin:test.sandbox.v48", "v48");
  assert.deepEqual(out, { applied: 1, blocks: 2 });
});

test("v48: pi-harness-plugin includes test_regex_render, inspect_prompt_stack, and 10-slot screenshot ring buffer", () => {
  const code = fs.readFileSync(new URL("../plugins/pi-harness-plugin.js", import.meta.url), "utf8");
  assert.doesNotThrow(() => new Function(code));
  for (const sym of ["test_regex_render", "inspect_prompt_stack", "renderScreenshots", "MAX_SCREENSHOTS = 10", "overflowX", "isStaleTool"]) {
    assert.ok(code.includes(sym), `pi-harness-plugin.js must include ${sym}`);
  }
});
