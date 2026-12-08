import test from "node:test";
import assert from "node:assert/strict";
import { buildCardData } from "../src/kernel/compat/card.js";
import { normalizeRphubImport, inspectRphubImport } from "../src/kernel/compat/rphub-profile.js";
import { extractCardUiTemplates } from "../src/kernel/compat/ui-template.js";
import { normalizeWorldbookEntry, exportWorldbookEntry } from "../src/kernel/compat/worldbook.js";
import { applySafeRegex, isPotentiallyUnsafeRegex } from "../src/kernel/compat/regex.js";
import {
  verifyCardDomain,
  simulateCardWorldbook,
  simulateRegexPipeline,
  assembleCardPromptStack,
} from "../src/kernel/card-verifier.js";
import { buildCreateCardSystemPrompt } from "../src/kernel/rphub-prompts.js";
import {
  createRphubSourceIndex,
  RPHUB_SRC_FILES,
  rphubSrcExtractVersion,
  rphubSrcChunkText,
} from "../src/kernel/rphub-source-index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createKernel } from "../src/kernel/index.js";

test("Wave1B-1: Card export dual-writes data.uiTemplates & extensions.rp_hub_ui_templates, omits empty data.uiTemplates, and imports myrp_ui_templates losslessly", () => {
  const tpl = { id: "hud_1", name: "状态栏", htmlTemplate: "<div>{{hp}}</div>", initialVariableState: { hp: 100 } };
  const exportedWithUi = buildCardData({ name: "带面板卡", uiTemplates: [tpl] });
  assert.equal(exportedWithUi.data.uiTemplates.length, 1);
  assert.equal(exportedWithUi.data.extensions.rp_hub_ui_templates.length, 1);
  assert.equal(exportedWithUi.data.uiTemplates[0].name, "状态栏");

  const exportedEmptyUi = buildCardData({ name: "无面板卡", uiTemplates: [] });
  assert.equal("uiTemplates" in exportedEmptyUi.data, false, "empty uiTemplates must not pollute data.uiTemplates");
  assert.deepEqual(exportedEmptyUi.data.extensions.rp_hub_ui_templates, []);

  // Import from extensions.myrp_ui_templates without quarantine warnings
  const myrpPayload = {
    spec: "chara_card_v3",
    data: {
      name: "MyRP卡",
      extensions: { myrp_ui_templates: [tpl] },
    },
  };
  assert.equal(extractCardUiTemplates(myrpPayload).length, 1);
  const inspected = inspectRphubImport(myrpPayload);
  assert.equal(inspected.quarantined.length, 0);
  const { card } = normalizeRphubImport(myrpPayload);
  assert.equal(card.uiTemplates.length, 1);
  assert.equal(card.uiTemplates[0].htmlTemplate, "<div>{{hp}}</div>");
});

test("Wave1B-2: at_depth defaults depth to 4 when omitted, and preserves explicit depth: 0", () => {
  const omitted = normalizeWorldbookEntry({ comment: "深层", position: "at_depth", keys: ["测试"], content: "内容" });
  assert.equal(omitted.depth, 4);
  const explicitZero = normalizeWorldbookEntry({ comment: "贴底", position: 4, depth: 0, keys: ["测试"], content: "内容" });
  assert.equal(explicitZero.depth, 0);

  const expOmitted = exportWorldbookEntry({ comment: "深层", position: "at_depth", keys: ["测试"], content: "内容" }, 0);
  assert.equal(expOmitted.depth, 4);
  const expZero = exportWorldbookEntry({ comment: "贴底", position: "at_depth", depth: 0, keys: ["测试"], content: "内容" }, 1);
  assert.equal(expZero.depth, 0);

  const built = buildCardData({
    name: "深度测试",
    worldInfo: [
      { comment: "缺省深度", position: "at_depth", keys: ["甲"], content: "A" },
      { comment: "显式零深度", position: "at_depth", depth: 0, keys: ["乙"], content: "B" },
    ],
  });
  assert.equal(built.data.character_book.entries[0].depth, 4);
  assert.equal(built.data.character_book.entries[1].depth, 0);
});

test("Wave1B-3: RP-Hub worldbook parity — secondary keys ignored, zero recursion, case-insensitive, per-entry scanDepth & probability", () => {
  const card = {
    name: "协议体检卡",
    personality: "足够长的核心人设内容，包含角色的日常习惯、说话方式、认知边界与行动原则，确保不会被判为过短人设。",
    first_mes: "『{{user}}好。』",
    worldInfo: [
      { comment: "样式规范", constant: true, position: "after_char", order: 1, content: "样式" },
      { comment: "次要词条目", constant: false, position: "at_depth", order: 10, keys: ["今天"], keysecondary: ["罕见限定词"], selective: true, content: "正文" },
      { comment: "递归起点", constant: false, position: "at_depth", order: 20, keys: ["Alpha"], caseSensitive: true, preventRecursion: false, content: "引出 BetaKeyword" },
      { comment: "递归终点", constant: false, position: "at_depth", order: 30, keys: ["BetaKeyword"], delayUntilRecursion: true, content: "二级内容" },
      { comment: "零扫描深度", constant: false, position: "at_depth", order: 40, keys: ["触发A"], scanDepth: 0, content: "不可达" },
      { comment: "零概率", constant: false, position: "at_depth", order: 50, keys: ["触发B"], probability: 0, useProbability: true, content: "不可达" },
      { comment: "半概率", constant: false, position: "at_depth", order: 60, keys: ["触发C"], probability: 50, useProbability: true, content: "概率内容" },
      { comment: "浅扫描", constant: false, position: "at_depth", order: 70, keys: ["久远词"], scanDepth: 1, content: "仅扫1层" },
    ],
  };

  // 1. Verifier under rphub flags secondary keys, stopword collision (not exempted!), delayUntilRecursion, scanDepth=0, probability=0
  const repRphub = verifyCardDomain(card, { profile: "rphub" });
  const msgs = repRphub.issues.map((i) => i.message).join("\n");
  assert.ok(msgs.includes("rphub_secondary_keys_ignored"), "rphub must warn that secondary keys are ignored");
  assert.ok(repRphub.triggerAudit.genericCollisionKeys.some((k) => k.includes("今天")), "rphub must NOT exempt stopword via secondary_keys");
  assert.ok(repRphub.triggerAudit.falsePositiveEntries.some((e) => e.title === "次要词条目"), "daily chatter smoke check must catch secondary-guarded stopword under rphub");
  assert.ok(msgs.includes("delayUntilRecursion"), "rphub must warn on delayUntilRecursion");
  assert.ok(msgs.includes("scanDepth=0"), "must warn on scanDepth=0");
  assert.ok(msgs.includes("probability=0"), "must warn on probability=0");

  // 2. Under st profile, secondary keys still exempt stopword collision
  const repSt = verifyCardDomain(card, { profile: "st" });
  assert.equal(repSt.triggerAudit.genericCollisionKeys.some((k) => k.includes("今天")), false);

  // 3. simulateCardWorldbook under rphub: zero recursion, case-insensitive, ignores secondary keys, respects scanDepth & probability
  const sim = simulateCardWorldbook(card, "alpha 触发A 触发B 触发C 今天", { profile: "rphub", rng: () => 0.8 });
  const hitNames = sim.hits.map((h) => h.comment);
  assert.ok(hitNames.includes("递归起点"), "rphub must match 'alpha' against 'Alpha' case-insensitively");
  assert.ok(!hitNames.includes("递归终点"), "rphub must NOT trigger recursion pass");
  assert.ok(hitNames.includes("次要词条目"), "rphub must ignore secondary_keys and trigger on primary key");
  assert.ok(!hitNames.includes("零扫描深度"), "scanDepth=0 must never trigger");
  assert.ok(!hitNames.includes("零概率"), "probability=0 must never trigger");
  assert.ok(!hitNames.includes("半概率"), "rng=0.8 must fail probability=50");

  const simRngPass = simulateCardWorldbook(card, "触发C", { profile: "rphub", rng: () => 0.2 });
  assert.ok(simRngPass.hits.some((h) => h.comment === "半概率"), "rng=0.2 must pass probability=50");

  const simHistory = simulateCardWorldbook(card, "最新一楼", {
    profile: "rphub",
    historyFloors: ["很早以前提到久远词", "中间楼层"],
  });
  assert.ok(!simHistory.hits.some((h) => h.comment === "浅扫描"), "scanDepth=1 must not reach 2 floors back");
});

test("Wave1B-4: RP-Hub field black-hole warnings, 7-position promptStack accuracy, and prompt guidance", () => {
  const blackHoleCard = {
    name: "黑洞卡",
    description: "非常长的广场简介".repeat(120),
    personality: "太短",
    scenario: "这是一段超过八十字的场景设定，如果在 RP-Hub 导入会被直接丢弃，导致模型完全看不到这里的核心背景与时间线设定，作者必须移入 personality 或世界书才行。",
    first_mes: "『{{user}}来了。』",
    worldInfo: [
      { comment: "系统顶", constant: true, position: "system_top", order: 1, content: "ST" },
      { comment: "全局注", constant: true, position: "global_note", order: 2, content: "GN" },
      { comment: "用户顶", constant: true, position: "user_top", order: 3, content: "UT" },
      { comment: "助手顶", constant: true, position: "assistant_top", order: 4, content: "AT" },
    ],
  };

  const rep = verifyCardDomain(blackHoleCard, { profile: "rphub" });
  assert.ok(rep.issues.some((i) => i.area === "scenario" && i.message.includes("丢弃 scenario")));
  assert.ok(rep.issues.some((i) => i.area === "description" && i.message.includes("不发送给模型")));

  const rphubStack = assembleCardPromptStack(blackHoleCard, "", { profile: "rphub" });
  const rphubSources = rphubStack.blocks.map((b) => b.source);
  assert.ok(!rphubSources.includes("description"), "RP-Hub promptStack must NOT include description");
  assert.ok(!rphubSources.includes("scenario"), "RP-Hub promptStack must NOT include scenario");
  assert.ok(rphubSources.includes("personality"));
  for (const pos of ["worldInfo:system_top", "worldInfo:global_note", "worldInfo:user_top", "worldInfo:assistant_top"]) {
    assert.ok(rphubSources.includes(pos), `promptStack must include ${pos}`);
  }

  const stStack = assembleCardPromptStack(blackHoleCard, "", { profile: "st" });
  assert.ok(stStack.blocks.some((b) => b.source === "description"));
  assert.ok(stStack.blocks.some((b) => b.source === "scenario"));

  const createPrompt = buildCreateCardSystemPrompt();
  assert.ok(createPrompt.includes("不进入 RP-Hub 模型上下文"));
  assert.ok(createPrompt.includes("RP-Hub 导入时会丢弃 scenario"));
});

test("Wave1B-5: Regex parity — <status> tag matching, ReDoS bounds, display-only (false/false) scripts, and 1）2） list parens", async () => {
  // 1. <status> tag regex must NOT be blocked by <tag> protection
  const statusScript = {
    scriptName: "状态栏",
    findRegex: "/<status>([\\s\\S]*?)<\\/status>/g",
    replaceString: "<div class='hud'>$1</div>",
    markdownOnly: false,
    promptOnly: false,
    disabled: false,
  };
  const rendered = applySafeRegex("正文<status>HP:100</status>结尾", statusScript);
  assert.equal(rendered, "正文<div class='hud'>HP:100</div>结尾");

  // 2. isPotentiallyUnsafeRegex: allows >1200-char patterns & disjoint alternations, blocks true ReDoS
  const longSafePattern = "foo".repeat(600); // 1800 chars
  assert.equal(isPotentiallyUnsafeRegex(longSafePattern), false);
  assert.equal(isPotentiallyUnsafeRegex("(?:HP|MP|SP)+"), false);
  assert.equal(isPotentiallyUnsafeRegex("(?:\\.png|\\.jpg)+"), false);
  assert.equal(isPotentiallyUnsafeRegex("(?:\\w|\\d)+"), true);
  assert.equal(isPotentiallyUnsafeRegex("(a+)+"), true);
  assert.equal(isPotentiallyUnsafeRegex("(\\w+)+"), true);
  assert.equal(isPotentiallyUnsafeRegex("(.*)+"), true);
  assert.equal(isPotentiallyUnsafeRegex("(a|aa)+"), true);
  assert.equal(isPotentiallyUnsafeRegex("a".repeat(20001)), true);

  // 3. markdownOnly:false, promptOnly:false executes in simulateRegexPipeline & verifyCardDomain; promptOnly:true is skipped
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const created = await kernel.cards.create({
    name: "正则测试卡",
    personality: "足够长的角色人设，避免任何字段告警。",
    first_mes: "『规则如下：1）不准迟到 2）不准早退。』<status>HP:99</status>",
    worldInfo: [{ comment: "样式规范", constant: true, position: "after_char", order: 1, content: "规范" }],
    regexScripts: [
      statusScript,
      { scriptName: "仅提示词", findRegex: "/HP:99/g", replaceString: "PROMPT_ONLY", markdownOnly: false, promptOnly: true, disabled: false },
    ],
  });
  const card = created.data;
  const pipe = simulateRegexPipeline(card);
  assert.equal(pipe.appliedCount, 1);
  assert.ok(pipe.renderedHtml.includes("<div class='hud'>HP:99</div>"));
  assert.ok(!pipe.renderedHtml.includes("PROMPT_ONLY"));

  // 4. Numbered list markers 1） 2） must NOT trigger a blocking error or false paren warning
  const rep = verifyCardDomain(card, { profile: "rphub" });
  assert.equal(rep.ok, true, `1）2） list markers must not fail verification: ${JSON.stringify(rep.issues)}`);
  assert.equal(rep.issues.some((i) => i.message.includes("全角心理括号")), false);
  assert.equal(rep.regexPreview.appliedCount, 1);

  const createdHtmlList = await kernel.cards.create({
    name: "HTML序号卡",
    personality: "足够长的角色人设，避免任何字段告警。",
    first_mes: "『规则。1）第一条。<br>2）第二条！（补充说明）』",
    worldInfo: [{ comment: "样式规范", constant: true, position: "after_char", order: 1, content: "规范" }],
  });
  const repHtmlList = verifyCardDomain(createdHtmlList.data, { profile: "rphub" });
  assert.equal(repHtmlList.ok, true);
  assert.equal(repHtmlList.issues.some((i) => i.message.includes("全角心理括号")), false);
});

test("Wave1B-6: rphub-source-index covers modular RP-Hub files, resilient partial sync, real version extraction, and arrow-fn chunking", async () => {
  for (const f of [
    "assets/js/built-in-content.js",
    "assets/js/core-utils.js",
    "assets/js/data-services.js",
    "assets/js/runtime-services.js",
    "assets/js/api-utils.js",
    "assets/js/ui-components.js",
    "assets/js/app.js",
    "character/index.html",
  ]) {
    assert.ok(RPHUB_SRC_FILES.includes(f), `RPHUB_SRC_FILES must include ${f}`);
  }

  // Real version extraction ignores CDN versions like daisyui@4.7.2 & jquery-3.7.1
  const htmlWithCdn = `<link href="https://cdn.jsdelivr.net/npm/daisyui@4.7.2/dist/full.min.css"><script src="jquery-3.7.1.min.js"></script>`;
  assert.equal(rphubSrcExtractVersion(htmlWithCdn), "");
  assert.equal(rphubSrcExtractVersion("### RP-Hub 2.0.6\n- update"), "2.0.6");
  assert.equal(rphubSrcExtractVersion('const APP_VERSION = "2.1.0-beta.1";'), "2.1.0-beta.1");

  // Arrow/function expression chunking splits IIFE-style RP-Hub helpers
  const jsSample = [
    "(function () {",
    "  const helperOne = (a, b) => {",
    ...Array.from({ length: 18 }, (_, i) => `    const line${i} = "${"x".repeat(30)}";`),
    "    return a + b;",
    "  };",
    "  const helperTwo = async (x) => {",
    "    return x * 2;",
    "  };",
    "})();",
  ].join("\n");
  const chunks = rphubSrcChunkText("assets/js/core-utils.js", jsSample);
  assert.ok(chunks.length >= 2, `expected arrow-function boundary split, got ${chunks.length} chunk(s)`);
  assert.ok(chunks.some((c) => c.text.includes("const helperTwo = async")));

  // Resilient sync succeeds when some files 404
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const srcIdx = createRphubSourceIndex({ kv: kernel.kv });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (url.includes("built-in-content.js")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"etag-206"' }),
          async text() {
            return "window.RPHubLatestUpdate = { content: '### RP-Hub 2.0.6' };";
          },
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    };
    const res = await srcIdx.sync();
    assert.equal(res.ok, true);
    assert.equal(res.version, "2.0.6");
    assert.equal(res.fileCount, 1);
    assert.equal(res.skippedFiles.length, RPHUB_SRC_FILES.length - 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
