#!/usr/bin/env node
// Deterministic offline craft/security benchmark + optional live LLM playtest harness
// Usage:
//   node scripts/eval-card-craft.mjs                 (offline deterministic suite, 0 network/API cost)
//   CW_EVAL_API_KEY=sk-... CW_EVAL_BASE_URL=https://api.deepseek.com/v1 CW_EVAL_MODEL=deepseek-chat node scripts/eval-card-craft.mjs --live

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {
  verifyCardDomain,
  simulateCardWorldbook,
  sanitizeGeneratedWorldbookKeys,
  DAILY_CHATTER_PROBES,
} from "../src/kernel/card-verifier.js";
import {
  buildCreateCardSystemPrompt,
  getBuiltinPresetFrameworks,
  getDefaultRphubPresetItems,
} from "../src/kernel/rphub-prompts.js";
import {
  sanitizePlaytestHtml,
  renderRphubMessageHtml,
  renderPlaytestUiTemplateString,
  createRphubPlaytestEngine,
} from "../CW-plugin/src/pi-harness/rphub-playtest.js";
import { normalizeApiBaseUrl, sanitizeApiKey, splitThinkOutput } from "../src/runtime/ai-driver.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function runOfflineBenchmarks() {
  const results = [];
  const check = (name, fn) => {
    fn();
    results.push({ name, ok: true });
  };

  check("提示词与预制指南零窄数字区间焦虑", () => {
    const promptSrc = fs.readFileSync(path.join(root, "src/kernel/rphub-prompts.js"), "utf8");
    const skillSrc = fs.readFileSync(path.join(root, "CW-plugin/src/pi-harness/builtin-skills.js"), "utf8");
    assert.equal(/\d+\s*[-～~]\s*\d+\s*字/.test(promptSrc), false, "rphub-prompts.js 仍含窄数字字数区间");
    assert.equal(/\d+\s*[-～~]\s*\d+\s*字/.test(skillSrc), false, "builtin-skills.js 仍含窄数字字数区间");
    assert.equal(getBuiltinPresetFrameworks().length >= 2, true);
    assert.equal(getDefaultRphubPresetItems().some((x) => x.id === "rphub_nsfw"), true);
  });

  check("世界书触发零误触、零级联爆炸与零原有词截断", () => {
    const manyKeys = Array.from({ length: 15 }, (_, i) => `专属器物${i + 1}`).concat(["算卦", "急诊室守则", "下雨", "钱", "{{user}}"]);
    const wi = sanitizeGeneratedWorldbookKeys([
      { comment: "样式规范", keys: ["样式规范"], content: "提及怀表与封路", constant: true, position: "after_char" },
      { comment: "封路动向", keys: ["封路", "通告"], content: "提及旧怀表", constant: false, position: "at_depth", order: 10 },
      { comment: "旧怀表", keys: ["旧怀表", "表盖"], content: "内藏编号", constant: false, position: "at_depth", order: 20 },
      { comment: "多词测试", keys: manyKeys, constant: false, position: "at_depth", order: 30 },
    ]);
    for (const chat of DAILY_CHATTER_PROBES) {
      const sim = simulateCardWorldbook({ worldInfo: wi }, chat);
      assert.equal(sim.hits.filter((h) => h.reason !== "constant").length, 0, `日常寒暄误触: ${chat}`);
    }
    const probe = simulateCardWorldbook({ worldInfo: wi }, "街口怎么贴了封路通告");
    assert.equal(probe.hits.filter((h) => h.reason !== "constant").length, 1, "单问不应多米诺级联引爆其他条目");
    for (let i = 1; i <= 15; i++) {
      assert.ok(wi[3].keys.includes(`专属器物${i}`), `第 ${i} 个原有词不应被截断`);
    }
    assert.ok(wi[3].keys.includes("算一卦") && wi[3].keys.includes("守则"));
    assert.ok(!wi[3].keys.includes("下雨") && !wi[3].keys.includes("钱") && !wi[3].keys.includes("{{user}}"));
  });

  check("试聊渲染严格拦截无空格属性/SVG/实体 XSS 且保留混排换行", () => {
    const vectors = [
      '<img src="x"onerror="alert(1)">',
      "<svg/onload=alert(1)>",
      '<a href="&#106;avascript:alert(1)">link</a>',
      "<style>body{display:none}</style><div>正文</div>",
    ];
    for (const v of vectors.slice(0, 3)) {
      const out = sanitizePlaytestHtml(v);
      assert.equal(/onerror|onload|javascript:/i.test(out), false, `XSS 未净化: ${out}`);
    }
    const styled = renderRphubMessageHtml(vectors[3]);
    assert.ok(styled.includes('sandbox="allow-scripts"') && !styled.includes("allow-same-origin"), "<style> 面板必须进入无同源权限沙盒 iframe");

    const mixed = renderRphubMessageHtml("【第1日 18时】\n\n<span class='q'>『第一句。』</span>\n\n<div style='padding:6px;'>票据面板</div>\n\n第二段叙述。");
    assert.ok(mixed.includes('class="pi2-play-p"'), "混排段落必须保留 <p> 换行");
    const tpl = renderPlaytestUiTemplateString("<span>{{hp}} / {{#each bag as it}}{{it}};{{/each}}</span>", { hp: "<script>", bag: ["钥匙", "账册"] });
    assert.ok(tpl.includes("&lt;script&gt;") && tpl.includes("钥匙;账册;"));
  });

  return results;
}

async function runLiveEvalIfRequested() {
  const apiKey = sanitizeApiKey(process.env.CW_EVAL_API_KEY || process.env.OPENAI_API_KEY || "", "评测密钥");
  const baseUrl = normalizeApiBaseUrl(process.env.CW_EVAL_BASE_URL || "https://api.openai.com/v1");
  const model = process.env.CW_EVAL_MODEL || "deepseek-chat";
  if (!apiKey) {
    throw new Error("未检测到 CW_EVAL_API_KEY 或 OPENAI_API_KEY，无法运行实测");
  }
  const invokeLlm = async ({ messages, temperature = 0.75 }) => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const payload = await res.json();
    const msg = payload?.choices?.[0]?.message || {};
    const sp = splitThinkOutput(String(msg.content || ""));
    const think = [msg.reasoning_content || "", sp.think].filter(Boolean).join("\n\n").trim();
    return { text: String(msg.content || ""), output: sp.output, think };
  };

  const sys = buildCreateCardSystemPrompt();
  const prompt = process.env.CW_EVAL_PROMPT || "做一个在老城区开旧书店、说话慢吞吞但记性很好的学姐角色卡";
  const t0 = Date.now();
  const gen = await invokeLlm({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: prompt },
    ],
  });
  const raw = String(gen.output || gen.text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const cardData = JSON.parse(raw);
  cardData.worldInfo = sanitizeGeneratedWorldbookKeys(cardData.worldInfo || []);
  const report = verifyCardDomain(cardData, { profile: "rphub" });
  const thinkLen = String(gen.think || "").length;
  const proseLen = String(cardData.first_mes || "").length;
  const summary = {
    elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
    model,
    name: cardData.name,
    firstMesChars: proseLen,
    thinkingChars: thinkLen,
    thinkToProseRatio: proseLen ? Number((thinkLen / proseLen).toFixed(2)) : 0,
    coreErrorCount: report.coreErrorCount,
    profileIssueCount: report.profileIssueCount,
    dailyFalsePositives: report.triggerAudit.falsePositiveCount,
    slopHits: report.slopAudit.count,
    alwaysActiveTokens: report.budget.approxAlwaysActiveTokens,
  };

  if (process.argv.includes("--playtest")) {
    const turnsArg = process.argv.find((a) => a.startsWith("--turns="));
    const totalTurns = Math.min(16, Math.max(2, Number(turnsArg?.split("=")[1]) || 8));
    const defaultProbes = [
      "我推门进来避雨，顺手拍了拍伞上的水，随便往最里排书架看了一眼。",
      "今天街上好像比平时冷清，你一直守在这儿没出去过？",
      "柜台底下压着的那本旧册子看着年头不浅，也是卖的吗？",
      "别敷衍我啊，刚才有人路过门口的时候你明显停了一下，到底藏了什么事？",
      "行吧你不说我不逼你，先帮我找本消磨时间的闲书，顺便借杯热水。",
      "外头雨停了，要不关门陪我去巷口吃碗热面？",
      "刚才吃面的时候听隔壁桌提起前两天的动静，这事跟你有关吧？",
      "天色不早了，我明天再来，钥匙和东西你可别乱放。",
      "第二天一早我拎着早点敲门，看看你昨晚有没有熬夜。",
      "把昨晚没说完的半句话接上吧，现在店里没外人。",
    ];
    const memKv = new Map();
    const cardObj = { id: "eval_card", rev: 1, data: cardData };
    const engine = createRphubPlaytestEngine({
      ctx: {
        kv: {
          get: async (k) => memKv.get(k) ?? null,
          set: async (k, v) => { memKv.set(k, v); },
        },
        ai: { invoke: ({ messages }) => invokeLlm({ messages, temperature: 0.8 }) },
      },
      getCard: () => cardObj,
      onUpdate: () => {},
    });
    await engine.resetSession(cardObj);
    const turnMetrics = [];
    for (let i = 0; i < totalTurns; i++) {
      const userLine = defaultProbes[i % defaultProbes.length];
      await engine.sendUserMessage(userLine);
      const lastFloor = engine.state.floors[engine.state.floors.length - 1];
      const ver = lastFloor?.versions?.[lastFloor.activeIdx || 0] || {};
      const txt = String(ver.text || "");
      const bracketCount = (txt.match(/（[^）]{4,}）/g) || []).length;
      const turnAudit = verifyCardDomain({ ...cardData, first_mes: txt }, { profile: "rphub" });
      turnMetrics.push({
        turn: i + 1,
        chars: txt.length,
        thinkChars: String(ver.think || "").length,
        mindReadBrackets: bracketCount,
        dynamicHits: (ver.hitEntries || []).filter((h) => !h.constant).length,
        slopCount: turnAudit.slopAudit.count,
      });
    }
    summary.playtest = {
      turns: totalTurns,
      maxMindReadBrackets: Math.max(...turnMetrics.map((t) => t.mindReadBrackets)),
      totalSlopHits: turnMetrics.reduce((s, t) => s + t.slopCount, 0),
      maxDynamicHitsInSingleTurn: Math.max(...turnMetrics.map((t) => t.dynamicHits)),
      turnMetrics,
    };
  }

  return summary;
}

const offline = runOfflineBenchmarks();
for (const r of offline) console.log(`[PASS] ${r.name}`);

if (process.argv.includes("--live") || process.argv.includes("--playtest")) {
  runLiveEvalIfRequested()
    .then((summary) => console.log("[LIVE SUMMARY]", JSON.stringify(summary, null, 2)))
    .catch((err) => { console.error("[LIVE ERROR]", err.message); process.exit(1); });
}
