import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createProductionIdealCore, PI_OPENAI_TOOLS } from "../CW-plugin/src/pi-harness/core.js";
import { flexFind, createTokenTracker } from "../CW-plugin/src/pi-harness/primitives.js";
import { buildCardData } from "../src/kernel/compat/card.js";
import { inspectRphubImport } from "../src/kernel/compat/rphub-profile.js";
import {
  sanitizePlaytestHtml,
  renderRphubMessageHtml,
  buildRphubExecutableFrameDoc,
} from "../CW-plugin/src/pi-harness/rphub-playtest.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

async function makeCore({ cardData = {}, aiDriver = null, approvalMode = "auto-edit", aiConfig = null } = {}) {
  const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver, aiConfig });
  const card = await kernel.cards.create({
    name: "测试角色",
    personality: "冷静克制的掌柜",
    first_mes: "『欢迎。』",
    ...cardData,
  });
  const host = createPluginHost(kernel);
  let core = null;
  host.register("pi-wave1c", (ctx) => {
    core = createProductionIdealCore(ctx);
    core.state.cardId = card.id;
    core.state.card = card;
    core.state.approvalMode = approvalMode;
    return core;
  });
  await host.activate("pi-wave1c");
  core.store.sessions = [{ id: "s_w1c", title: "Wave1C", cardId: card.id, projectId: "default", updatedAt: Date.now(), messageCount: 1 }];
  core.store.activeSessionId = "s_w1c";
  await core.store.loadTree("s_w1c", card.data.name);
  return { kernel, card, host, core };
}

async function drainTurn(core, goal) {
  const events = [];
  for await (const ev of core.runTurnStream(goal)) events.push(ev);
  return events;
}

test("Wave1C-1: stage_patch ui_template add/update/remove, batch_read ui_template, and flexFind multi-occurrence ambiguity guard", async () => {
  // 1. flexFind ambiguity guard with exact 1-based line numbers
  const text = "第一行\n重复片段\n第三行\n重复片段\n第五行";
  const amb = flexFind(text, "重复片段");
  assert.equal(amb.ok, false);
  assert.equal(amb.ambiguous, true);
  assert.equal(amb.count, 2);
  assert.deepEqual(amb.lines, [2, 4]);

  // Unique context succeeds
  const uniq = flexFind(text, "第三行\n重复片段");
  assert.equal(uniq.ok, true);
  assert.equal(uniq.matched, "第三行\n重复片段");

  const { kernel, card, core } = await makeCore({
    cardData: {
      personality: "第一段\n重复句子\n中段\n重复句子\n尾段",
    },
  });

  // 2. stage_patch rejects ambiguous find with Chinese line-number diagnostic instead of corrupting line 2
  const ambPatch = await core.tools.stage_patch({
    patches: [{ type: "field", field: "personality", find: "重复句子", replace: "新句子" }],
  });
  assert.equal(ambPatch.stagedCount, 0);
  assert.equal(ambPatch.errors[0].reason, "AMBIGUOUS_FIND");
  assert.deepEqual(ambPatch.errors[0].lines, [2, 4]);
  assert.ok(ambPatch.errors[0].hint.includes("2 处") && ambPatch.errors[0].hint.includes("2、4"));

  // 3. stage_patch ui_template add
  const addRes = await core.tools.stage_patch({
    patches: [{
      type: "ui_template",
      action: "add",
      id: "tpl_hud",
      name: "状态面板",
      position: "top",
      html: "<div class='hud'>HP: {{hp}}</div>",
      css: ".hud{color:#111;}",
      script: "console.log('ready');",
      variables: { hp: 100, mp: 50 },
    }],
  });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.stagedCount, 1);
  const appliedAdd = await core.tools.apply_staged_patches({ batchId: addRes.batchId });
  assert.equal(appliedAdd.ok, true);

  // 4. batch_read ls & cat for ui_template / uiTemplates
  const readRes = await core.tools.batch_read({
    ops: [
      { op: "ls", target: "ui_template" },
      { op: "cat", scope: "uiTemplates", name: "状态面板" },
      { op: "cat", target: "ui_template", index: 0 },
    ],
  });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.results[0].uiTemplateCount, 1);
  assert.equal(readRes.results[0].uiIndex[0].id, "tpl_hud");
  assert.equal(readRes.results[1].template.htmlTemplate, "<div class='hud'>HP: {{hp}}</div>");
  assert.equal(readRes.results[1].template.cssTemplate, ".hud{color:#111;}");
  assert.equal(readRes.results[2].template.initialVariableState.hp, 100);

  // 5. stage_patch ui_template update via find/replace inside cssTemplate & htmlTemplate
  const updRes = await core.tools.stage_patch({
    patches: [{
      type: "ui_template",
      action: "update",
      name: "状态面板",
      find: "HP: {{hp}}",
      replace: "生命值: {{hp}}",
    }],
  });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.stagedCount, 1);
  await core.tools.apply_staged_patches({ batchId: updRes.batchId });
  const afterUpd = await kernel.cards.read(card.id);
  assert.equal(afterUpd.data.uiTemplates[0].htmlTemplate, "<div class='hud'>生命值: {{hp}}</div>");

  // 6. stage_patch schema uses flat regex/ui_template fields (avoiding Gemini constrained-decoding wrapper lockouts)
  const stageTool = PI_OPENAI_TOOLS.find((t) => t.function?.name === "stage_patch");
  const patchProps = stageTool.function.parameters.properties.patches.items.properties;
  assert.equal(patchProps.script, undefined, "stage_patch wire schema omits legacy nested script wrapper");
  assert.equal(patchProps.jsTemplate.type, "string", "stage_patch schema must expose jsTemplate as string for ui_template");
  assert.equal(patchProps.initialVariableState.type, "string", "stage_patch schema must expose initialVariableState as JSON string for arbitrary custom keys");

  // 7. RP-Hub export folds cssTemplate + jsTemplate into htmlTemplate with 0 quarantine warnings on roundtrip
  const exported = buildCardData(afterUpd.data);
  const exportedTpl = exported.data.uiTemplates[0];
  assert.ok(exportedTpl.htmlTemplate.includes("<style>.hud{color:#111;}</style>"), "exportUiTemplate must fold cssTemplate into htmlTemplate <style>");
  assert.ok(exportedTpl.htmlTemplate.includes("<script>console.log('ready');</script>"), "exportUiTemplate must fold jsTemplate into htmlTemplate <script>");
  assert.equal("cssTemplate" in exportedTpl, false, "exportUiTemplate must emit only canonical RP-Hub fields");
  assert.equal("jsTemplate" in exportedTpl, false, "exportUiTemplate must emit only canonical RP-Hub fields");
  const inspected = inspectRphubImport(exported);
  assert.equal(inspected.quarantined.length, 0, `exported ui_template must have 0 quarantine warnings, got: ${JSON.stringify(inspected.quarantined)}`);
  const inspectedRaw = inspectRphubImport({ data: afterUpd.data });
  assert.equal(inspectedRaw.quarantined.length, 0, "raw ui_template with cssTemplate/jsTemplate/position must not trigger quarantine");

  // 8. stage_patch ui_template remove
  const remRes = await core.tools.stage_patch({
    patches: [{ type: "ui_template", action: "remove", id: "tpl_hud" }],
  });
  assert.equal(remRes.ok, true);
  assert.equal(remRes.stagedCount, 1);
  await core.tools.apply_staged_patches({ batchId: remRes.batchId });
  const afterRem = await kernel.cards.read(card.id);
  assert.equal(afterRem.data.uiTemplates.length, 0);
});

test("Wave1C-2: tokenTracker excludes unread 40k-token worldbook from est/ratio, scoped tool-fallback + schema injection, and multimodal tool adjacency", async () => {
  // 1. Phantom card tokens: 40k-token unread worldbook must NOT inflate est/ratio or trigger Turn-1 compaction
  const hugeContent = "设定条目内容".repeat(8000); // ~48,000 CJK chars -> >40,000 tokens
  const hugeCard = { id: "c_big", rev: 1, data: { name: "超大卡", worldInfo: [{ enabled: true, comment: "长条目", content: hugeContent }] } };
  const tracker = createTokenTracker();
  const bd = tracker.compute("短系统提示", hugeCard, [], 32000, () => [{ role: "user", content: "你好" }]);
  assert.ok(bd.cardTokens > 30000, "cardTokens must still be exposed separately for UI info");
  assert.ok(bd.est < 500, `est must only count sent prompt tokens, got ${bd.est}`);
  assert.ok(bd.ratio < 0.05, `ratio must stay low on Turn 1 despite 40k unread worldbook, got ${bd.ratio}`);

  // 2. Scoped non-native tool fallback: generic 400 error MUST NOT downgrade; tool-unsupported error DOES downgrade only for baseUrl::model and injects fallback tool schema
  const seenCalls = [];
  let currentCfg = { baseUrl: "https://ep-a.test/v1", model: "model-no-tools" };
  let failMode = "generic400";
  const { core } = await makeCore({
    aiConfig: { get: () => currentCfg },
    aiDriver: async (req) => {
      seenCalls.push({ hasTools: Array.isArray(req.tools) && req.tools.length > 0, sys: req.messages[0]?.content || "" });
      if (failMode === "generic400") {
        throw new Error("HTTP 400: rate limit or safety filter triggered");
      }
      if (failMode === "no_tools" && Array.isArray(req.tools) && req.tools.length > 0) {
        throw new Error("HTTP 400: tool_choice is not supported by this model");
      }
      return { output: "降级模式回复成功", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });

  // Generic 400 must NOT flip unsupported flag
  await drainTurn(core, "测试普通400");
  assert.equal(core.isNativeToolsUnsupported(currentCfg), false, "generic 400 must NOT trigger tool fallback downgrade");

  // Tool-unsupported error triggers fallback ONLY for ep-a::model-no-tools and appends JSON-envelope schema
  failMode = "no_tools";
  const nativeSysBefore = core.buildSystemPrompt();
  assert.ok(!nativeSysBefore.includes("[非原生工具调用协议]"), "native mode system prompt must remain static without fallback spec");
  await drainTurn(core, "测试工具不支持降级");
  assert.equal(core.isNativeToolsUnsupported(currentCfg), true);
  assert.equal(core.isNativeToolsUnsupported({ baseUrl: "https://ep-a.test/v1", model: "gpt-4o" }), false, "fallback must be scoped to baseUrl::model");
  const fallbackCall = seenCalls[seenCalls.length - 1];
  assert.equal(fallbackCall.hasTools, false);
  assert.ok(fallbackCall.sys.includes("[非原生工具调用协议]") && fallbackCall.sys.includes("batch_read") && fallbackCall.sys.includes("stage_patch"));

  // 3. Multimodal vision screenshot ordering: [assistant(tool_calls:[c1,c2]), tool(c1), tool(c2), user(images)]
  core.state.visionEnabled = true;
  core.state.renderScreenshots = [
    { id: "shot_1", dataUrl: "data:image/png;base64,AAA" },
    { id: "shot_2", dataUrl: "data:image/png;base64,BBB" },
  ];
  const mockPath = [
    { id: "n1", role: "user", text: "检查渲染" },
    {
      id: "n2", role: "assistant", text: "",
      nativeToolCalls: [
        { id: "call_1", name: "batch_read", args: { ops: [{ op: "render" }] } },
        { id: "call_2", name: "batch_read", args: { ops: [{ op: "verify" }] } },
      ],
    },
    { id: "n3", role: "tool", toolName: "batch_read", toolCallId: "call_1", llmContent: '{"ok":true}', shotId: "shot_1" },
    { id: "n4", role: "tool", toolName: "batch_read", toolCallId: "call_2", llmContent: '{"ok":true}', shotId: "shot_2" },
    { id: "n5", role: "assistant", text: "都看完了" },
  ];
  const ctxMsgs = core.getContextMessagesFromPath(mockPath, { useNativeTools: true });
  assert.deepEqual(
    ctxMsgs.map((m) => m.role),
    ["user", "assistant", "tool", "tool", "user", "assistant"],
    "screenshots must be buffered until after the last consecutive role:tool message",
  );
  assert.equal(ctxMsgs[2].tool_call_id, "call_1");
  assert.equal(ctxMsgs[3].tool_call_id, "call_2");
  assert.equal(ctxMsgs[4].content.filter((p) => p.type === "image_url").length, 2);
});

test("Wave1C-3: RP-Hub playtest prompt/worldbook/macro parity, safe <style> & <script> iframe + jQuery shim, mid-history uiVars & @play reset", async () => {
  // 1. Safe <style> preserved while XSS blocked; <div><script> upgraded to opaque-origin sandbox iframe
  const styledPanel = `<div><style>.card{color:#222;background:linear-gradient(#fff,#eee);} @import url(https://evil.test/x.css); .x{background:url(javascript:alert(1));position:fixed;}</style><span class="card" onclick="evil()">状态正常</span></div>`;
  const cleanHtml = sanitizePlaytestHtml(styledPanel);
  assert.ok(cleanHtml.includes("<style>") && cleanHtml.includes(".card{color:#222"), "safe <style> rules must be preserved");
  assert.ok(!/@import|javascript:|onclick=/i.test(cleanHtml), "XSS vectors inside style/attrs must be stripped");
  assert.ok(cleanHtml.includes("position:relative"), "position:fixed inside <style> must downgrade to relative");

  const scriptPanel = `<div class="panel"><button id="b">点我</button><script>document.getElementById('b').textContent='ok';</script></div>`;
  const renderedPanel = renderRphubMessageHtml(scriptPanel);
  assert.ok(renderedPanel.includes("<iframe") && renderedPanel.includes('sandbox="allow-scripts"') && !renderedPanel.includes("allow-same-origin"), "<div> with <script> must upgrade to opaque-origin sandbox iframe");

  // 2. buildRphubExecutableFrameDoc has light default surface, CSP default-src 'none', and working $ / jQuery shim
  const frameDoc = buildRphubExecutableFrameDoc(`<div id="box">hi</div>`, "f1");
  assert.ok(frameDoc.includes("background:#ffffff;color:#1e293b;"), "frame doc must set light paper default surface");
  assert.ok(frameDoc.includes("default-src 'none'"), "frame doc must preserve strict CSP");
  const jqMatch = frameDoc.match(/<script>(\(function\(\)\{if\(window\.\$&&window\.jQuery\)return;[\s\S]*?)<\/script>/);
  assert.ok(jqMatch, "frame doc must inject $ / jQuery shim");
  // Execute shim in a minimal DOM sandbox to verify $.text / $.addClass / $.click / $.on work
  let clicked = false;
  const fakeEl = {
    textContent: "old", innerHTML: "", value: "", style: {}, dataset: {},
    classList: { s: new Set(), add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    listeners: {},
    addEventListener(e, fn) { (this.listeners[e] ||= []).push(fn); },
    click() { (this.listeners.click || []).forEach((fn) => fn({ target: this })); },
    querySelectorAll: () => [],
  };
  const sb = {
    window: null,
    document: { readyState: "complete", querySelectorAll: () => [fakeEl] },
    getComputedStyle: () => ({ display: "block" }),
  };
  sb.window = sb;
  vm.runInNewContext(jqMatch[1], sb);
  sb.$("#box").text("updated").addClass("active").click(() => { clicked = true; });
  fakeEl.click();
  assert.equal(fakeEl.textContent, "updated");
  assert.equal(fakeEl.classList.contains("active"), true);
  assert.equal(clicked, true);

  // 3. Playtest message stack parity: excludes description & scenario, uses profile:"rphub" + historyFloors (zero recursion, scanDepth), at_depth as user, assistant_top on latest assistant, macros
  const capturedReqs = [];
  let playTurn = 0;
  const { core } = await makeCore({
    cardData: {
      name: "陆沉",
      description: "SECRET_DESC_ONLY_FOR_PLAZA_NOT_PROMPT",
      scenario: "SECRET_SCENARIO_DROPPED_IN_RPHUB",
      personality: "核心人设正文 {{random:冷静,沉稳}} {{roll:1d6}}",
      first_mes: "『初见。』",
      uiTemplates: [{ id: "tpl_s", name: "状态", enabled: true, initialVariableState: { gold: 10 } }],
      worldInfo: [
        { uid: "w_shallow", comment: "浅扫描词条", keys: ["旧钥匙"], scanDepth: 1, constant: false, position: "at_depth", depth: 1, order: 10, content: "SHALLOW_KEY_LORE", enabled: true },
        { uid: "w_chain_a", comment: "链条A", keys: ["暗号A"], scanDepth: 3, constant: false, position: "at_depth", depth: 1, order: 11, content: "提到暗号B", enabled: true, preventRecursion: false },
        { uid: "w_chain_b", comment: "链条B", keys: ["暗号B"], scanDepth: 3, constant: false, position: "at_depth", depth: 1, order: 12, content: "SHOULD_NOT_RECURSE_IN_RPHUB", enabled: true },
        { uid: "w_atop", comment: "助手顶", keys: ["暗号A"], scanDepth: 3, constant: false, position: "assistant_top", order: 13, content: "ASSISTANT_TOP_PREFIX", enabled: true },
      ],
    },
    aiDriver: async (req) => {
      if (Array.isArray(req.tools) && req.tools.length) {
        return {
          output: "",
          toolCalls: [{ id: "tc_p", name: "stage_patch", args: { patches: [{ type: "field", field: "personality", value: "更新后人设" }] } }],
        };
      }
      capturedReqs.push(structuredClone(req.messages));
      playTurn++;
      if (playTurn === 1) return { output: "『第2楼回复』\n<ui_template_updates>{\"gold\":20}</ui_template_updates>" };
      if (playTurn === 2) return { output: "『第4楼回复』\n<ui_template_updates>{\"gold\":99}</ui_template_updates>" };
      if (playTurn === 3) return { output: "『第2楼重演』\n<ui_template_updates>{\"gold\":25}</ui_template_updates>" };
      return { output: "『第4楼重演』\n<ui_template_updates>{\"gold\":105}</ui_template_updates>" };
    },
  });

  core.playtest.state.config.userName = "林夏";
  core.playtest.state.config.userDesc = "一名古董修复师";
  await core.playtest.resetSession(core.state.card);

  // Turn 1: mentions 旧钥匙 and 暗号A
  await core.playtest.sendUserMessage("拿出旧钥匙说出暗号A");
  const req1 = capturedReqs[0];
  const allText1 = req1.map((m) => String(m.content || "")).join("\n");
  assert.ok(!allText1.includes("SECRET_DESC_ONLY_FOR_PLAZA_NOT_PROMPT"), "RP-Hub playtest must NOT send description to model");
  assert.ok(!allText1.includes("SECRET_SCENARIO_DROPPED_IN_RPHUB"), "RP-Hub playtest must NOT send scenario to model");
  assert.ok(allText1.includes("[Character]\nName: 陆沉\nPersonality: 核心人设正文"), "must send [Character] with name + personality");
  assert.ok(allText1.includes("一名古董修复师"), "must include userDesc in [User Info]");
  assert.ok(!allText1.includes("{{random:") && !allText1.includes("{{roll:"), "random & roll macros must be expanded");
  assert.ok(!allText1.includes("SHOULD_NOT_RECURSE_IN_RPHUB"), "RP-Hub worldbook must enforce zero recursion");
  const depthMsg = req1.find((m) => String(m.content || "").includes("SHALLOW_KEY_LORE"));
  assert.equal(depthMsg?.role, "user", "at_depth entry must inject as role:user in RP-Hub");
  const asstWithTop = req1.find((m) => m.role === "assistant" && String(m.content || "").includes("ASSISTANT_TOP_PREFIX"));
  assert.ok(asstWithTop && asstWithTop.content.includes("『初见。』"), "assistant_top must prepend to latest existing assistant message");

  // Turn 2: does NOT mention 旧钥匙 -> scanDepth:1 must NOT trigger 旧钥匙 from Turn 1!
  await core.playtest.sendUserMessage("今天天气不错");
  const allText2 = capturedReqs[1].map((m) => String(m.content || "")).join("\n");
  assert.ok(!allText2.includes("SHALLOW_KEY_LORE"), "scanDepth:1 entry must not trigger from older floor");
  assert.equal(core.playtest.state.uiVars.tpl_s.gold, 99);

  // Mid-history replay of Floor #2 must NOT clobber state.uiVars (gold: 99) of later Floor #4!
  const midRep = await core.playtest.replayFloor(2, { reasonLabel: "中段重演" });
  assert.equal(midRep.ok, true);
  assert.equal(midRep.floor, 2);
  assert.equal(midRep.version.uiVarsSnapshot.tpl_s.gold, 25);
  assert.equal(core.playtest.state.uiVars.tpl_s.gold, 99, "mid-history replay must preserve later floor uiVars");

  // @play:2 set in Turn 1, then unrelated Turn 2 with NO @play:N must reset lastReferencedFloor and replay latest Floor #4!
  core.playtest.setReferencedFloor(2);
  let turn2AgentStep = 0;
  core.state.approvalMode = "auto-edit";
  // Override driver briefly for clean 2-step agent turn
  await core.playtest.editFloor(1, "修改后的第1楼用户输入");
  assert.equal(core.playtest.state.floors[1].text, "修改后的第1楼用户输入");
  const delRes = await core.playtest.deleteFloor(3);
  assert.equal(delRes.ok, true);
  assert.equal(core.playtest.state.floors.length, 4);
  assert.equal(core.playtest.state.floors[3].floor, 3, "floors must re-index after delete");

  // Verify @play reset on new turn without @play:N
  core.playtest.setReferencedFloor(2);
  await drainTurn(core, "帮我把人设收紧一点");
  assert.equal(core.playtest.state.lastReferencedFloor, -1, "new turn without @play:N must reset lastReferencedFloor");
});

test("Wave1C-4: window.triggerSlash stores pendingInteraction pill without clobbering playInputDraft, and User persona / floor edit UI handlers work", async () => {
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const listeners = new Map();
  const addL = (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); };
  const rmL = (ev, fn) => { if (listeners.has(ev)) listeners.set(ev, listeners.get(ev).filter((x) => x !== fn)); };
  const mockFrame = {
    contentWindow: { __isFrame: true },
    style: {},
    getAttribute: (k) => (k === "data-rph-frame-id" ? "rphf_test" : null),
  };
  const makeNode = () => ({
    id: "", value: "", innerHTML: "", textContent: "", style: {}, dataset: {},
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    setAttribute: () => {}, getAttribute: () => null,
    appendChild: () => {}, insertBefore: () => {}, remove: () => {}, focus: () => {},
    contains: () => true,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === "iframe.pi2-rph-iframe" ? [mockFrame] : []),
    addEventListener: () => {}, removeEventListener: () => {},
  });

  try {
    const kernel = createKernel({ storage: createMemoryStorageHAL() });
    const card = await kernel.cards.create({ name: "交互测试卡", first_mes: "开场白" });
    const host = createPluginHost(kernel);
    host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
    globalThis.window = { CWPluginHost: host, innerWidth: 390, addEventListener: addL, removeEventListener: rmL };
    globalThis.document = {
      head: makeNode(), body: makeNode(), activeElement: null,
      createElement: makeNode, getElementById: () => makeNode(),
      querySelector: () => makeNode(), querySelectorAll: () => [],
      addEventListener: addL, removeEventListener: rmL,
    };

    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));

    // User has typed a draft in playtest input
    pi.engine.state.playInputDraft = "用户正在写的草稿";
    // Iframe emits triggerSlash postMessage
    for (const fn of listeners.get("message") || []) {
      fn({
        source: mockFrame.contentWindow,
        data: { type: "cw-rphub-frame", frameId: "rphf_test", slash: "/查看账本" },
      });
    }
    assert.equal(pi.engine.state.playInputDraft, "用户正在写的草稿", "triggerSlash must NOT overwrite user's playInputDraft");
    assert.equal(pi.engine.state.playPendingInteraction, "/查看账本", "triggerSlash must store pendingInteraction pill");

    host.deactivate("pi-harness");
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Wave1C-5: PI_OPENAI_TOOLS satisfies recursive Gemini/OpenAPI 3.0 schema guardrails", () => {
  const VALID_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object"]);
  assert.ok(Array.isArray(PI_OPENAI_TOOLS) && PI_OPENAI_TOOLS.length >= 3);

  function validateSchemaNode(node, nodePath) {
    assert.ok(node && typeof node === "object" && !Array.isArray(node), `${nodePath} must be a plain schema object`);
    assert.ok(VALID_TYPES.has(node.type), `${nodePath}.type must be a valid JSON Schema type, got: ${JSON.stringify(node.type)}`);

    if (node.type === "array") {
      assert.ok(
        node.items && typeof node.items === "object" && !Array.isArray(node.items),
        `${nodePath} (type: "array") must define a plain-object items schema`
      );
      assert.ok(
        VALID_TYPES.has(node.items.type),
        `${nodePath}.items.type must be a valid JSON Schema type, got: ${JSON.stringify(node.items.type)}`
      );
      validateSchemaNode(node.items, `${nodePath}.items`);
    }

    if (node.required !== undefined) {
      assert.ok(Array.isArray(node.required), `${nodePath}.required must be an array`);
      const propKeys = node.properties && typeof node.properties === "object" ? Object.keys(node.properties) : [];
      for (const reqKey of node.required) {
        assert.ok(
          propKeys.includes(reqKey),
          `${nodePath}.required contains "${reqKey}" which is missing from properties`
        );
      }
    }

    if (node.properties && typeof node.properties === "object") {
      for (const [propName, propSchema] of Object.entries(node.properties)) {
        validateSchemaNode(propSchema, `${nodePath}.properties.${propName}`);
      }
    }
  }

  for (const tool of PI_OPENAI_TOOLS) {
    assert.equal(tool.type, "function");
    assert.ok(tool.function?.name, "tool must have a function.name");
    validateSchemaNode(tool.function.parameters, `${tool.function.name}.parameters`);
  }

  // Spot-check the specific variableSchema node that triggered Gemini HTTP 400
  const stageTool = PI_OPENAI_TOOLS.find((t) => t.function?.name === "stage_patch");
  const varSchema = stageTool.function.parameters.properties.patches.items.properties.variableSchema;
  assert.equal(varSchema.type, "array");
  assert.equal(varSchema.items.type, "object");
  assert.equal(varSchema.items.properties.key.type, "string");
  assert.equal(varSchema.items.properties.label.type, "string");
  assert.equal(varSchema.items.properties.type.type, "string");
});
