import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import {
  simulateCardWorldbook,
  verifyCardDomain,
  DAILY_CHATTER_PROBES,
  sanitizeGeneratedWorldbookKeys,
} from "../src/kernel/card-verifier.js";
import { getBuiltinPresetFrameworks, buildCreateCardSystemPrompt, getDefaultRphubPresetItems } from "../src/kernel/rphub-prompts.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("CraftPolish-1: Constant overview entries do NOT cascade-pollute dynamic at_depth entries on daily chatter", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "四海便利店大夜班",
    description: "二十四小时营业的老街便利店。",
    personality: "{{user}}是新招的夜班兼职生。",
    first_mes: "『{{user}}，把工牌戴好。』",
    worldInfo: [
      {
        comment: "整体背景",
        keys: [],
        constant: true,
        position: "before_char",
        order: 1,
        content: "便利店零点后会有阿飘来买关东煮，收银机用冥币结账。",
      },
      {
        comment: "样式规范",
        keys: [],
        constant: true,
        position: "after_char",
        order: 2,
        content: "对白使用『』，心理使用（）。",
      },
      {
        comment: "阴阳收银规矩",
        keys: ["冥币", "收银", "结账", "扫码枪"],
        constant: false,
        position: "at_depth",
        depth: 2,
        order: 10,
        content: "收到纸钱放进下层铁盒。",
      },
      {
        comment: "午夜熟客",
        keys: ["阿飘", "撞鬼", "没影子"],
        constant: false,
        position: "at_depth",
        depth: 2,
        order: 20,
        content: "零点后的客人脚不沾地。",
      },
    ],
  });

  // 1. None of the 10 generic daily chatter sentences may trigger dynamic entries!
  for (const chat of DAILY_CHATTER_PROBES) {
    const sim = await kernel.worldbook.simulate(card.id, chat);
    const dynHits = sim.hits.filter((h) => h.reason !== "constant");
    assert.deepEqual(dynHits, [], `Generic daily chat "${chat}" must trigger 0 dynamic entries`);
  }

  // 2. Colloquial player prompts MUST hit the exact intended dynamic entries!
  const hit1 = await kernel.worldbook.simulate(card.id, "刚才那个客人是不是没影子啊");
  assert.ok(hit1.hits.some((h) => h.comment === "午夜熟客"));
  const hit2 = await kernel.worldbook.simulate(card.id, "收到冥币我该怎么结账");
  assert.ok(hit2.hits.some((h) => h.comment === "阴阳收银规矩"));
});

test("CraftPolish-2: Verifier catches single-char & daily-stopword false positives, and ai-create auto-prunes toxic stopwords while preserving user imports", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });

  // 1. ai-create strips 1-char ("糖", "困") and generic stopword ("过去") when specific keys exist
  const aiCreated = await kernel.cards.create({
    name: "医务室窗帘没拉严",
    first_mes: "『{{user}}，哪儿不舒服？』",
    worldInfo: [
      { comment: "旧伤疤", keys: ["旧伤疤", "手腕", "过去", "糖"], constant: false, position: "at_depth", order: 10, content: "手腕旧伤。" },
    ],
  }, { reason: "ai-create" });
  assert.deepEqual(aiCreated.data.worldInfo[0].keys, ["旧伤疤", "手腕"]);

  // 2. Manual / JSON import preserves raw keys losslessly AND verifier flags the false-positive risk!
  const imported = await kernel.cards.importRphub({
    name: "导入卡",
    first_mes: "『{{user}}好。』",
    worldInfo: [
      { comment: "嗜睡秘密", keys: ["嗜睡", "困", "过去"], constant: false, position: "at_depth", order: 10, content: "内容" },
    ],
  }, "json-import");
  assert.deepEqual(imported.data.worldInfo[0].keys, ["嗜睡", "困", "过去"], "user import must stay 100% lossless");

  const rep = verifyCardDomain(imported.data, { profile: "rphub" });
  assert.ok(rep.triggerAudit.singleCharKeys.length >= 1, "must detect single-char trigger key '困'");
  assert.ok(rep.triggerAudit.genericCollisionKeys.length >= 1, "must detect generic stopword key '过去'");
  assert.ok(rep.triggerAudit.falsePositiveCount >= 1, "daily chatter smoke check must catch '过去'/'困' false positive");
});

test("CraftPolish-3: Pi stage_patch preserves full worldbook/regex metadata, auto-aligns position/constant, infers omitted patch type, and supports alternate_greetings", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "谢三文" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const noopEl = () => ({
    id: "", className: "", textContent: "", innerHTML: "", value: "", style: {}, dataset: {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    setAttribute: () => {}, getAttribute: () => null, appendChild: () => {}, remove: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [],
  });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = { CWPluginHost: host, innerWidth: 390, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };

  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 25));

    const staged = await pi.tools.stage_patch({
      patches: [
        { type: "field", field: "first_mes", value: "『{{user}}，看相两文。』（希望是个肥羊。）" },
        { type: "field", field: "alternate_greetings", values: ["『雨天算卦半价，{{user}}进来避避雨？』"] },
        // Constant style entry (position should auto-align to after_char and preventRecursion=true)
        { type: "worldbook", action: "add", comment: "样式规范", constant: true, keys: [], content: "对白用『』，心理用（）。" },
        // Dynamic entry with omitted `type` (auto-inferred as worldbook!) + toxic 1-char key auto-pruned
        { action: "add", comment: "收费规矩", constant: false, depth: 2, scanDepth: 3, keys: ["算一卦", "多少钱", "卦金", "钱"], content: "看相两文，测字五文。" },
        // Regex with omitted `type` and nested `script` object
        { action: "add", script: { name: "正文阅读面板", findRegex: "/^([\\s\\S]+)$/g", replaceString: "<div style='padding:12px'>$1</div>", markdownOnly: true } },
      ],
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.preApplyCheck.newCoreErrors.length, 0, "staged worldbook/regex must produce 0 schema errors");

    const applied = await pi.tools.apply_staged_patches({ batchId: staged.batchId });
    assert.equal(applied.ok, true);

    const updated = await kernel.cards.read(card.id);
    assert.equal(updated.data.alternate_greetings.length, 1);
    assert.equal(updated.data.worldInfo.length, 2);
    assert.equal(updated.data.worldInfo[0].constant, true);
    assert.equal(updated.data.worldInfo[0].preventRecursion, true);
    assert.equal(updated.data.worldInfo[1].position, "at_depth");
    assert.equal(updated.data.worldInfo[1].depth, 2);
    assert.deepEqual(updated.data.worldInfo[1].keys, ["算一卦", "多少钱", "卦金"]);
    assert.notEqual(updated.data.worldInfo[0].order, updated.data.worldInfo[1].order, "auto-assigned orders must not collide");
    assert.equal(updated.data.regexScripts.length, 1);

    const verifyRep = await kernel.verify.card(card.id, { profile: "rphub" });
    assert.equal(verifyRep.coreErrorCount, 0);
    assert.equal(verifyRep.profileIssueCount, 0);
    assert.equal(verifyRep.triggerAudit.falsePositiveCount, 0);
  } finally {
    host.deactivate("pi-harness");
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("CraftPolish-4: Built-in preset frameworks expose both RP-Hub refined & SillyTavern clean presets with colloquial compensation rules", () => {
  const fws = getBuiltinPresetFrameworks();
  assert.ok(fws.length >= 2);
  const sys = buildCreateCardSystemPrompt();
  assert.ok(sys.includes("Colloquial Input Compensation"));
  assert.ok(sys.includes("Cross-Model Structural Anti-Slop Grammar"));
  assert.ok(sys.includes("preventRecursion"));
  assert.ok(sys.includes("禁止套用含「与」「和」字"));
});

test("CraftPolish-5: Verifier slopAudit flags cross-model structural/lexical/trailer slop and key sanitizer expands Chinese V-O inflections", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const sloppy = await kernel.cards.create({
    name: "测试八股卡",
    first_mes: "『{{user}}来了。』他喉结滚动，眼角渗出生理性的泪水，这句话像石子投入湖中泛起层层涟漪。这不是巧合，而是宿命。他不知道的是，命运的齿轮已经开始转动。",
  });
  const rep = verifyCardDomain(sloppy.data, { profile: "rphub" });
  assert.ok(rep.slopAudit.count >= 5, `expected >=5 slop families flagged, got ${rep.slopAudit.count}`);

  const expanded = sanitizeGeneratedWorldbookKeys([
    { comment: "卦摊", keys: ["算卦", "茶钱", "下雨"], constant: false },
  ]);
  assert.ok(!expanded[0].keys.includes("下雨"), "weather small-talk stopword '下雨' must be stripped");
  assert.ok(expanded[0].keys.includes("算一卦"), "separable V-O '算卦' must expand to colloquial '算一卦'");
  assert.ok(expanded[0].keys.includes("铜钱"), "'茶钱' must expand to colloquial '铜钱'");
});

test("CraftPolish-6: Pre-AI human novel benchmarks (<=2022 light novels & human web novels) and onion-layered macro/foreshadowing architecture are wired", () => {
  const sys = buildCreateCardSystemPrompt();
  assert.ok(sys.includes("米泽穗信《冰菓》") && sys.includes("三秋缒《三日间的幸福》") && sys.includes("远瞳《深海余烬》"));
  assert.ok(sys.includes("大局暗流与时间推进") && sys.includes("表层日常伪装") && sys.includes("水下真实因果") && sys.includes("阶梯回收火候"));
});

test("CraftPolish-7: RP-Hub NSFW增强 rules align with upstream <nsfw_rules>, expand intimacy keys cleanly, and flag archaic NSFW euphemism slop", async () => {
  const items = getDefaultRphubPresetItems();
  assert.ok(items.some((it) => it.id === "rphub_nsfw" && it.enabled && it.content.includes("幽径") && it.content.includes("18 岁及以上成年人")));

  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const badNsfw = await kernel.cards.create({
    name: "测试酸词卡",
    first_mes: "『{{user}}别看……』电流窜过四肢百骸，幽径里涌出蜜液。",
  });
  const rep = verifyCardDomain(badNsfw.data, { profile: "rphub" });
  assert.ok(rep.slopAudit.hits.some((h) => h.pattern.includes("NSFW委婉酸词")), "verifier must flag banned RP-Hub NSFW euphemisms");

  const sanitized = sanitizeGeneratedWorldbookKeys([
    { comment: "私密反差", keys: ["亲吻", "腰侧", "{{user}}"], constant: false },
  ]);
  assert.ok(sanitized[0].keys.includes("喘息") && sanitized[0].keys.includes("衣领"));
  assert.ok(!sanitized[0].keys.includes("{{user}}"), "macro placeholders must be stripped from trigger keys");
  assert.equal(sanitized[0].preventRecursion, true, "AI-generated dynamic entries must default preventRecursion=true to prevent domino cascades");
});

test("CraftPolish-8: Dynamic preventRecursion=true isolates onion layers (1 probe hits 1 entry, not domino cascade) & verifier catches adverb/beat slop", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "测试隔离卡",
    first_mes: "【2021年10月17日 18时】\n\n他猛地回头，死死攥住门把，呼吸漏了一拍。『{{user}}来了。』（先稳住。）",
    creator_notes: "#测试",
    regexScripts: [{ scriptName: "正文阅读面板", findRegex: "/^([\\s\\S]+)$/g", replaceString: "<div>$1</div>", markdownOnly: true }],
    worldInfo: sanitizeGeneratedWorldbookKeys([
      { comment: "样式规范·自定义后缀", keys: ["样式规范"], content: "规范", constant: true, position: "after_char" },
      { comment: "大局封路", keys: ["封路", "市政"], content: "市政封路牵扯到旧怀表与抽屉账本", constant: false, position: "at_depth", order: 10 },
      { comment: "旧怀表伏笔", keys: ["怀表", "表盖"], content: "旧怀表里藏着抽屉账本编号", constant: false, position: "at_depth", order: 20 },
      { comment: "抽屉账本", keys: ["账本", "抽屉"], content: "地契副本", constant: false, position: "at_depth", order: 30 },
    ]),
  });
  const sim = simulateCardWorldbook(card.data, "市政下周是不是要封路");
  const dynHits = sim.hits.filter((h) => h.reason !== "constant");
  assert.equal(dynHits.length, 1, "asking about 封路 must ONLY hit 大局封路 and NOT domino-trigger 怀表 & 账本");
  assert.equal(dynHits[0].comment, "大局封路");

  const rep = verifyCardDomain(card.data, { profile: "rphub" });
  assert.ok(rep.slopAudit.hits.some((h) => h.pattern.includes("用力副词与读秒八股")), "must flag 死死/猛地/漏了一拍");
  assert.equal(rep.issues.some((i) => i.message.includes("样式规范")), false, "样式规范 prefix title must be recognized");
});

test("CraftPolish-9: External-POV openings without () mind-reading brackets pass cleanly & Prompt Lab exposes Thinking trace replay", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const cleanExternal = await kernel.cards.create({
    name: "柴春桃",
    first_mes: "【1996年11月17日 18时】\n\n" + "她把登记本往回一合，笔插在页缝里，拿脚背把塑料布往上挑了挑盖住旧彩电后壳。『老规矩，押金二十，{{user}}今儿想挑哪盘带子？』\n\n".repeat(6),
    creator_notes: "#年代 #悬疑",
    regexScripts: [{ scriptName: "正文阅读面板", findRegex: "/^([\\s\\S]+)$/g", replaceString: "<div>$1</div>", markdownOnly: true }],
    worldInfo: [{ comment: "样式规范", keys: ["样式规范"], content: "规范", constant: true, preventRecursion: true, position: "after_char" }],
  });
  const rep = verifyCardDomain(cleanExternal.data, { profile: "rphub" });
  assert.equal(rep.coreErrorCount, 0);
  assert.equal(rep.profileIssueCount, 0, "external POV without () must emit 0 profile warnings");

  const plSrc = fs.readFileSync(path.join(root, "src/features/prompt-lab.js"), "utf8");
  const srSrc = fs.readFileSync(path.join(root, "src/ui/signal-renderer.js"), "utf8");
  assert.ok(plSrc.includes('data-pd-tab="think"') && plSrc.includes("思考链回放"));
  assert.ok(srSrc.includes("store.lastAiTrace"));
});

test("CraftPolish-10: Zero rigid char-range anxiety in prompts/skills, zero truncation of >=12 author keys, and explicit preventRecursion=false preserved", () => {
  const promptSrc = fs.readFileSync(path.join(root, "src/kernel/rphub-prompts.js"), "utf8");
  const skillSrc = fs.readFileSync(path.join(root, "CW-plugin/src/pi-harness/builtin-skills.js"), "utf8");
  assert.equal(/\d+\s*[-～~]\s*\d+\s*字/.test(promptSrc), false, "rphub-prompts.js must have 0 rigid numeric char-count ranges");
  assert.equal(/\d+\s*[-～~]\s*\d+\s*字/.test(skillSrc), false, "builtin-skills.js must have 0 rigid numeric char-count ranges");
  assert.ok(!promptSrc.includes("一律避开「林、苏、沈、顾"), "must not blanket-ban top 10 common Chinese surnames");
  assert.ok(promptSrc.includes("纯日常 / 校园恋爱"), "must adapt structure for slice-of-life/romance without forcing faction conspiracies");

  // 15 distinct author keys + intimacy expansion must NEVER truncate any of the 15 original keys!
  const fifteenKeys = Array.from({ length: 14 }, (_, i) => `专属词根${i + 1}`).concat(["亲吻"]);
  const out = sanitizeGeneratedWorldbookKeys([
    { comment: "多关键词条目", keys: fifteenKeys, constant: false },
    { comment: "显式二级联动", keys: ["把脉", "急诊室守则", "结账"], constant: false, preventRecursion: false },
  ]);
  for (const orig of fifteenKeys) {
    assert.ok(out[0].keys.includes(orig), `Original key "${orig}" must never be silently truncated`);
  }
  assert.ok(out[0].keys.length > 15 && out[0].keys.includes("喘息"));
  assert.equal(out[1].preventRecursion, false, "explicit preventRecursion:false must be respected for 2-stage lore chains");
  assert.ok(out[1].keys.includes("把一脉") && out[1].keys.includes("守则") && out[1].keys.includes("结个账"));
});
