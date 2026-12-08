import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { verifyCardDomain, computeCardPatchDeltaCheck } from "../src/kernel/card-verifier.js";
import { createOpenAiDriver } from "../src/runtime/ai-driver.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function makeDomStubs(host) {
  const noopEl = () => ({
    id: "", className: "", textContent: "", innerHTML: "", value: "", style: {}, dataset: {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    setAttribute: () => {}, getAttribute: () => null,
    appendChild: () => {}, remove: () => {},
    addEventListener: () => {}, removeEventListener: () => {},
    querySelector: () => null, querySelectorAll: () => [],
  });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  return () => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  };
}

async function bootPi(kernel, card) {
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const restoreDom = makeDomStubs(host);
  const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  new Function(src)();
  const pi = await host.activate("pi-harness");
  await new Promise((r) => setTimeout(r, 25));
  return {
    pi,
    host,
    cleanup() {
      host.deactivate("pi-harness");
      restoreDom();
    },
  };
}

test("Primitives-1: Verifier separates core hard errors from ecosystem profiles & stage_patch runs 0-cost deltaCheck", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const created = await kernel.cards.create({
    name: "通用卡",
    first_mes: "“你好，”她笑着说。", // Uses normal quotes instead of RP-Hub 『』
    worldInfo: [{ comment: "设定", keys: ["设定"], content: "正文", enabled: true, constant: false, position: "system_top", order: 1 }],
    regexScripts: [{ scriptName: "装饰", findRegex: "/你好/g", replaceString: "✨你好✨", markdownOnly: true, disabled: false }],
  });
  const styledCard = created.data;

  const rphub = verifyCardDomain(styledCard, { profile: "rphub" });
  const coreOnly = verifyCardDomain(styledCard, { profile: "core" });
  assert.ok(rphub.profileIssueCount >= 2, "rphub profile must flag RP-Hub specific style rules");
  assert.equal(coreOnly.coreErrorCount, 0, "core profile must have 0 hard errors on valid non-RP-Hub card");
  assert.equal(coreOnly.profileIssueCount, 0, "core profile must emit 0 ecosystem noise");

  // Patch introducing a broken regex must be flagged by deltaCheck
  const brokenNext = structuredClone(styledCard);
  brokenNext.regexScripts.push({ scriptName: "坏正则", findRegex: "/[unclosed/g", replaceString: "x", markdownOnly: true, disabled: false });
  const delta = computeCardPatchDeltaCheck(styledCard, brokenNext, { profile: "core" });
  assert.equal(delta.ok, false);
  assert.equal(delta.newCoreErrors.length, 1);

  // Verify stage_patch embeds preApplyCheck automatically
  const card = await kernel.cards.create({ name: "体检测试卡", description: "简短描述" });
  const { pi, cleanup } = await bootPi(kernel, card);
  try {
    const staged = await pi.tools.stage_patch({
      patches: [{ type: "field", field: "description", value: "简短描述".repeat(40) }],
    });
    assert.equal(staged.ok, true);
    assert.ok(staged.preApplyCheck, "stage_patch must attach preApplyCheck");
    assert.ok(staged.preApplyCheck.alwaysActiveTokensDelta > 0);
    assert.equal(staged.preApplyCheck.newCoreErrors.length, 0);
  } finally {
    cleanup();
  }
});

test("Primitives-2: ask_user pauses loop, persists pendingAsk, resumes on submitAskAnswers & Todo persists per session", async () => {
  const storage = createMemoryStorageHAL();
  let callCount = 0;
  let capturedResumeMsgs = null;
  const kernel = createKernel({
    storage,
    aiDriver: async (req) => {
      callCount++;
      if (callCount === 1) {
        return {
          output: "", think: "",
          toolCalls: [
            {
              id: "call_todo",
              name: "workspace_act",
              args: { op: "update_plan", steps: [{ step: "确认开场白方向", status: "in_progress" }, { step: "补全世界书", status: "pending" }] },
              rawArguments: '{"op":"update_plan","steps":[{"step":"确认开场白方向","status":"in_progress"},{"step":"补全世界书","status":"pending"}]}',
            },
            {
              id: "call_ask",
              name: "workspace_act",
              args: {
                op: "ask_user",
                questions: [{ id: "tone", question: "开场白氛围选哪种？", options: [{ label: "雨夜悬疑" }, { label: "轻松日常" }] }],
              },
              rawArguments: '{"op":"ask_user","questions":[{"id":"tone","question":"开场白氛围选哪种？","options":[{"label":"雨夜悬疑"},{"label":"轻松日常"}]}]}',
            },
          ],
          finishReason: "tool_calls", streamCompleted: true, usage: null,
        };
      }
      capturedResumeMsgs = structuredClone(req.messages);
      return { output: "收到，按雨夜悬疑方向继续撰写开场白。", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
    },
  });
  const card = await kernel.cards.create({ name: "澄清测试卡" });
  const { pi, cleanup } = await bootPi(kernel, card);
  try {
    await pi.runTurn("帮我设计开场白");
    assert.equal(callCount, 1, "loop must pause immediately after ask_user without calling model again");
    assert.equal(pi.engine.state.pendingAsk?.questions?.length, 1);
    assert.equal(pi.engine.state.planSteps.length, 2);

    // Verify Todo & pendingAsk persisted to session head
    await pi.store.flushHeadsNow();
    const head = await kernel.kv.get("plugin:pi-harness", `pi_head_v4:${pi.getState().activeSessionId}`);
    assert.equal(head.planSteps.length, 2);
    assert.equal(head.pendingAsk?.questions?.length, 1);

    // Submit answer and verify automatic resumption
    await pi.submitAskAnswers({ tone: { selected: ["雨夜悬疑"], custom: "节奏紧凑一点" } });
    assert.equal(callCount, 2);
    assert.equal(pi.engine.state.pendingAsk, null);
    assert.ok(capturedResumeMsgs.some((m) => m.role === "user" && String(m.content).includes("雨夜悬疑") && String(m.content).includes("节奏紧凑一点")));
  } finally {
    cleanup();
  }
});

test("Primitives-3: @session extracts ONLY prose (strips tools & thinking) and @mentions preserve Prompt Cache prefix", async () => {
  const capturedReqs = [];
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async (req) => {
      capturedReqs.push(structuredClone(req.messages));
      return { output: "已吸收引用内容。", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
    },
  });
  const card = await kernel.cards.create({ name: "引用测试卡", description: "废土星舰工程师" });
  const { pi, cleanup } = await bootPi(kernel, card);
  try {
    // Create a separate brainstorm session containing prose + tool noise + thinking
    const brainstorm = await pi.createSession({ title: "灵感审稿会", activate: true });
    pi.store.appendNode(brainstorm.id, { role: "user", text: "主角弱点怎么设计？" });
    pi.store.appendNode(brainstorm.id, { role: "tool", toolName: "batch_read", text: "SECRET_TOOL_OUTPUT_NOISE", llmContent: '{"secret":"TOOL_JSON_NOISE"}' });
    pi.store.appendNode(brainstorm.id, { role: "assistant", think: "HIDDEN_THINK_CHAIN", text: "建议设定为过度共情导致判断失误。" });
    await pi.store.flushHeadsNow();

    // Switch to main writing session and reference @session + @field
    await pi.createSession({ title: "主写卡会话", activate: true });
    await pi.runTurn("先打个招呼");
    const sysBefore = capturedReqs[0][0].content;
    await pi.runTurn(`结合 @session:${brainstorm.id} 和 @field:description 写一段人设补充`);
    const sysAfter = capturedReqs[1][0].content;

    assert.equal(sysAfter, sysBefore, "@mentions must NOT mutate pinned system prompt (0 cache bust)");
    const lastUser = capturedReqs[1][capturedReqs[1].length - 1].content;
    assert.ok(lastUser.includes("过度共情导致判断失误"), "must inject target session assistant prose");
    assert.ok(lastUser.includes("废土星舰工程师"), "must inject referenced field content");
    assert.ok(!lastUser.includes("TOOL_JSON_NOISE"), "must strip tool outputs from @session prose");
    assert.ok(!lastUser.includes("HIDDEN_THINK_CHAIN"), "must strip thinking from @session prose");
  } finally {
    cleanup();
  }
});

test("Primitives-4: /fork binds card snapshot & /tree --sync restores parallel branch card states", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "平行宇宙卡", first_mes: "初始开场白" });
  const { pi, cleanup } = await bootPi(kernel, card);
  try {
    await pi.handleSlashCommand("/help");
    const branchANodeId = pi.getState().activeNodeId;

    // Fork into branch B -> binds snapshot of "初始开场白" on branch A and branch B
    await pi.handleSlashCommand("/fork 悬疑版");
    const branchBNodeId = pi.getState().activeNodeId;
    assert.notEqual(branchBNodeId, branchANodeId);

    // Mutate card in branch B
    const cur = await kernel.cards.read(card.id);
    await kernel.cards.commit(card.id, cur.rev, { ...cur.data, first_mes: "雨夜悬疑开场白" }, { reason: "edit" });
    assert.equal((await kernel.cards.read(card.id)).data.first_mes, "雨夜悬疑开场白");

    // Switch back to branch A with --sync -> card rolls back to "初始开场白", and branch B saves "雨夜悬疑开场白"
    await pi.handleSlashCommand(`/tree ${branchANodeId} --sync`);
    assert.equal((await kernel.cards.read(card.id)).data.first_mes, "初始开场白");

    // Switch back to branch B with --sync -> restores "雨夜悬疑开场白"
    await pi.handleSlashCommand(`/tree ${branchBNodeId} --sync`);
    assert.equal((await kernel.cards.read(card.id)).data.first_mes, "雨夜悬疑开场白");
  } finally {
    cleanup();
  }
});

test("Primitives-5: Compaction retains tail turns & >24 worldbook invariants; native mode ignores prose JSON examples; Anthropic cacheExclusive usage", async () => {
  const storage = createMemoryStorageHAL();
  let reqIdx = 0;
  const kernel = createKernel({
    storage,
    aiDriver: async () => {
      reqIdx++;
      if (reqIdx === 1) {
        // Native tool mode returning ordinary prose containing a JSON tool example — MUST NOT execute!
        return {
          output: '调用示例：{"tool":"stage_patch","args":{"patches":[{"type":"field","field":"name","value":"HACKED"}]}}',
          think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null,
        };
      }
      return { output: "摘要完成。", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
    },
  });
  // 30 worldbook entries including 2 same-name UID-less entries
  const worldInfo = Array.from({ length: 30 }, (_, i) => ({
    comment: i < 2 ? "同名条目" : `词条_${i}`,
    keys: [`k_${i}`],
    content: `正文_${i}`,
    enabled: true, position: "at_depth", order: 10 + i,
  }));
  const card = await kernel.cards.create({ name: "底盘测试卡", worldInfo });
  const { pi, cleanup } = await bootPi(kernel, card);
  try {
    // 1. Native mode prose JSON example must not execute tool
    await pi.runTurn("给我举个 JSON 工具调用例子");
    assert.equal(reqIdx, 1, "must NOT treat prose JSON example as tool call in native mode");
    assert.equal((await kernel.cards.read(card.id)).data.name, "底盘测试卡");

    // 2. Same-name UID-less entries produce distinct fallback UIDs
    const idx = await pi.tools.inspect_index();
    assert.notEqual(idx.worldbookIndex[0].uid, idx.worldbookIndex[1].uid, "same-name entries with distinct content must not collide on UID");

    // 3. Compaction preserves all 30 worldbook invariants (no 24-item cap) + recent tail prose turns
    await pi.runTurn("最后一条重要要求：口吻保持克制。");
    const cNode = await pi.engine.runCompaction("", true);
    assert.ok(cNode.text.includes("词条_29"), "compaction invariants must preserve entries beyond index 24");
    assert.ok(Array.isArray(cNode.tailTurns) && cNode.tailTurns.some((t) => t.content.includes("口吻保持克制")), "compaction must retain recent tail prose turns");
    const ctxAfter = pi.engine.getContextMessagesFromPath(pi.store.getActivePath());
    assert.ok(ctxAfter.some((m) => m.role === "user" && String(m.content).includes("口吻保持克制")));

    // 4. Anthropic cacheExclusive usage accounting (input >= cacheRead with cacheWrite=0)
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({
        ok: true, status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { input_tokens: 5000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0 },
        }),
      });
      const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://mock.test/v1", model: "claude-sonnet-4" }) });
      const res = await driver({ messages: [{ role: "user", content: "hi" }], stream: false }, { getSecret: () => "sk" });
      assert.equal(res.usage.cacheExclusive, true);
      const stats = pi.engine.computeBranchCacheStats([{ role: "assistant", usage: res.usage }]);
      assert.equal(stats.totalPrompt, 9000, "Anthropic exclusive usage must sum input + cacheRead = 9000");
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    cleanup();
  }
});

test("Primitives-6: Built CW-plugin/pi-harness-plugin.js stays in sync with CW-plugin/src/pi-harness/", async () => {
  const { bundleEsmScoped } = await import("../scripts/build-singlefile.mjs");
  const { js } = bundleEsmScoped(path.join(root, "CW-plugin/src/pi-harness/ui.js"));
  const built = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  assert.equal(built, js + "\n", "CW-plugin/pi-harness-plugin.js is out of sync; run `npm run build`");
});

test("Primitives-7: card-verifier treats RP-Hub runtime-supported non-3 positions as warning while flagging truly invalid positions as core error", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const c1 = await kernel.cards.create({
    name: "七位置测试",
    first_mes: "『测试。』",
    worldInfo: [
      { comment: "样式规范", keys: [], constant: true, position: "after_char", order: 1, content: "规范" },
      { comment: "系统头设定", keys: ["头"], constant: true, position: "system_top", order: 2, content: "内容" },
    ],
  });
  const rep = verifyCardDomain(c1.data, { profile: "rphub" });
  assert.equal(rep.coreErrorCount, 0, "system_top is supported by upstream RP-Hub runtime and must not be a core error");
  assert.equal(rep.errorCount, 0, "system_top should only produce a profile warning under rphub");
  assert.ok(rep.profileIssues.some((i) => i.severity === "warning" && i.message.includes("system_top")));

  const badData = structuredClone(c1.data);
  badData.worldInfo.push({ comment: "坏位置", keys: ["x"], constant: false, position: "nonexistent_pos", order: 3, content: "内容", depth: 0, scanDepth: 2, probability: 100 });
  const repBad = verifyCardDomain(badData, { profile: "core" });
  assert.ok(repBad.coreErrorCount >= 1, "unknown runtime position must fail core check");
});

test("Primitives-8: 9 built-in roleplay craft skills seed non-destructively, respect user edits/deletions, load on demand, and restore cleanly", async () => {
  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage });
  const card = await kernel.cards.create({ name: "技能测试卡" });

  // Pre-create a user-customized skill with the same name to verify seeding never overwrites user edits
  await kernel.skills.upsert({ name: "card-persona-voice", description: "我的自定义版本", content: "USER_CUSTOM_PERSONA_RULE" });

  const b1 = await bootPi(kernel, card);
  try {
    const all = await kernel.skills.list();
    assert.equal(all.length, 9, "all 9 built-in skills should exist after first boot");
    const names = all.map((s) => s.name).sort();
    assert.deepEqual(names, [
      "card-audit-clinic",
      "card-persona-voice",
      "html-ui-debug",
      "html-ui-design",
      "opening-and-pacing",
      "rphub-ecosystem",
      "scifi-system-terminal",
      "world-gm-multichar",
      "worldbook-architecture",
    ]);

    // User's customized version must remain untouched
    const custom = await kernel.skills.load("card-persona-voice");
    assert.equal(custom.content, "USER_CUSTOM_PERSONA_RULE");

    // On-demand progressive disclosure loads full skill content
    const debugSkill = await b1.pi.tools.batch_read({ ops: [{ op: "skill", name: "html-ui-debug" }] });
    assert.equal(debugSkill.ok, true);
    assert.ok(debugSkill.results[0].content.includes("wipedOut"));
    assert.ok(debugSkill.results[0].content.includes("<ui_template_updates>"));

    // Simulate legacy v1 untouched built-in skill with outdated content and enabled=false -> must auto-upgrade content while preserving enabled=false!
    const openingMeta = all.find((s) => s.name === "opening-and-pacing");
    await kernel.skills.upsert({
      id: openingMeta.id,
      name: "opening-and-pacing",
      description: "旧描述",
      enabled: false,
      content: "# 小说第一章质感开场白与草蛇灰线埋线指南\n旧版未升级内容",
    });
    await kernel.kv.set("plugin:pi-harness", "builtin_skills_seeded_v1", { v: 1, count: 8 });

    // Deleting a built-in skill must NOT be resurrected on next reload
    const target = all.find((s) => s.name === "world-gm-multichar");
    await kernel.skills.remove(target.id);
  } finally {
    b1.cleanup();
  }

  // Simulate reload on same storage
  const b2 = await bootPi(kernel, card);
  try {
    const afterReload = await kernel.skills.list();
    assert.equal(afterReload.length, 8, "deleted built-in skill must stay deleted across reloads");
    assert.equal(afterReload.some((s) => s.name === "world-gm-multichar"), false);

    // Untouched legacy v1 skill upgraded seamlessly while keeping enabled=false!
    const upgradedOpening = afterReload.find((s) => s.name === "opening-and-pacing");
    assert.ok(upgradedOpening && !upgradedOpening.content.includes("旧版未升级内容") && upgradedOpening.content.includes("首行历法时间戳"));
    assert.equal(upgradedOpening.enabled, false, "user disabled toggle must be preserved across built-in upgrade");
    // User customized skill still untouched!
    assert.equal((await kernel.skills.load("card-persona-voice")).content, "USER_CUSTOM_PERSONA_RULE");

    // Explicit restore brings back all 9 default built-in skills
    const restoredCount = await b2.pi.restoreBuiltinSkills();
    assert.equal(restoredCount, 9);
    const afterRestore = await kernel.skills.list();
    assert.equal(afterRestore.length, 9);
    assert.ok((await kernel.skills.load("card-persona-voice")).content.includes("声音锚定"));
  } finally {
    b2.cleanup();
  }
});
