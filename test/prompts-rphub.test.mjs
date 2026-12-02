import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildCreateCardSystemPrompt,
  buildDiffCardSystemPrompt,
  buildWorldbookSplitSystemPrompt,
  buildRegexGenSystemPrompt,
  buildFieldEnhanceSystemPrompt,
  buildNaiTagExtractSystemPrompt,
} from "../src/kernel/rphub-prompts.js";

test("Prompts-1: Default prompts align with upstream RP-Hub; editing/disabling presetItems directly modifies prompt body without hidden shadow copy", () => {
  // Default (no custom presetItems) loads full upstream RP-Hub rules
  const defaultCreate = buildCreateCardSystemPrompt();
  assert.ok(defaultCreate.includes("worldInfo") && defaultCreate.includes("regexScripts") && defaultCreate.includes("avatar_prompt"));
  assert.ok(defaultCreate.includes("before_char") && defaultCreate.includes("after_char") && defaultCreate.includes("at_depth"));
  assert.ok(defaultCreate.includes("严禁使用任何 Emoji"));
  assert.ok(defaultCreate.includes("全角『』") && defaultCreate.includes("全角（）"));

  // Custom presetItems REPLACES default craft rules (no hidden duplicate / self-contradiction)
  const customCreate = buildCreateCardSystemPrompt({
    presetItems: [
      { name: "自定义文风", enabled: true, target: "gen", content: "使用冷峻写实风格，对话用「」" },
      { name: "已禁用预设", enabled: false, target: "gen", content: "SHOULD_NOT_APPEAR" },
    ],
  });
  assert.ok(customCreate.includes("使用冷峻写实风格，对话用「」"));
  assert.ok(!customCreate.includes("SHOULD_NOT_APPEAR"));
  assert.ok(!customCreate.includes("禁用「琥珀色」"), "edited presets must replace, not shadow-append behind hardcoded rules");
  assert.ok(customCreate.includes('"worldInfo"'), "machine JSON protocol wrapper must still be preserved");
  assert.equal(fs.existsSync("src/features/ws-builtin-tpls.js"), false);

  const diffPrompt = buildDiffCardSystemPrompt({
    selectedDiffFields: ["personality", "first_mes"],
    presetItems: [{ name: "Diff守则", enabled: true, target: "diff", content: "保留核心人设" }],
  });
  assert.ok(diffPrompt.includes("personality|first_mes"));
  assert.ok(diffPrompt.includes("严禁省略内容"));
  assert.ok(diffPrompt.includes("保留核心人设"));
  assert.ok(!diffPrompt.includes("禁用「琥珀色」"));
});

test("Prompts-2: Worldbook Split, Regex Gen, Field Enhance, and NAI Extract align with upstream RP-Hub", () => {
  const wi = buildWorldbookSplitSystemPrompt();
  assert.ok(wi.includes("样式规范") && wi.includes("before_char") && wi.includes("at_depth"));

  const rx = buildRegexGenSystemPrompt();
  assert.ok(rx.includes("正文阅读面板") && rx.includes("心理独白卡") && rx.includes("对白引语") && rx.includes("严禁使用任何 Emoji"));
  assert.ok(rx.includes("markdownOnly") && rx.includes("promptOnly"));

  const feFirst = buildFieldEnhanceSystemPrompt({ cardName: "星见", field: "first_mes" });
  assert.ok(feFirst.includes("全角『』") && feFirst.includes("{{user}}"));
  const feDesc = buildFieldEnhanceSystemPrompt({ cardName: "星见", field: "description" });
  assert.ok(feDesc.includes("不用 {{user}}"));

  assert.equal(buildNaiTagExtractSystemPrompt("custom tags"), "custom tags");
  assert.ok(buildNaiTagExtractSystemPrompt("").includes("official English character name tag first"));
});

test("Prompts-3: Zero corrupted UTF-8 replacement chars (U+FFFD) across src/ and plugins/", () => {
  const bad = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(js|mjs|html|css)$/.test(ent.name)) {
        const txt = fs.readFileSync(full, "utf8");
        if (txt.includes("\uFFFD")) bad.push(full);
      }
    }
  };
  walk("src");
  walk("CW-plugin");
  assert.deepEqual(bad, [], `Found corrupted UTF-8 replacement chars in: ${bad.join(", ")}`);
});
