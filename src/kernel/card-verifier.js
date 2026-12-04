import { validateExportCandidate } from "./integrity-gate.js";
import { applySafeRegex, getRegexParts, normalizeRegexModifiers, isPotentiallyUnsafeRegex } from "./compat/regex.js";
import { exportWorldbookPosition, normalizeWorldbookEntry } from "./compat/worldbook.js";

const VERIFY_ALLOWED_WI_POSITIONS = new Set(["before_char", "after_char", "at_depth"]);
const VERIFY_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const VERIFY_VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function matchWorldbookKey(key, rawText, lowerText, useRegex, caseSensitive) {
  const k = String(key || "").trim();
  if (!k) return false;
  if (useRegex) {
    try {
      const parts = getRegexParts(k);
      if (isPotentiallyUnsafeRegex(parts.pattern)) return false;
      return new RegExp(parts.pattern, parts.flags || (caseSensitive ? "" : "i")).test(rawText);
    } catch { return false; }
  }
  return caseSensitive ? rawText.includes(k) : lowerText.includes(k.toLowerCase());
}

export function simulateCardWorldbook(cardData = {}, sampleText = "", { allowRecursion = true, maxPasses = 3 } = {}) {
  const entries = (Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : []).map((e, index) => ({ entry: normalizeWorldbookEntry(e), index }));
  const hitMap = new Map();
  let scanRaw = String(sampleText || ""), scanLower = scanRaw.toLowerCase();
  const makeHit = (entry, index, pass, reason, matchedKeys) => ({
    index, uid: entry.uid, comment: entry.comment || entry.name || `条目 #${index + 1}`,
    position: exportWorldbookPosition(entry.position), order: entry.order, pass, reason, matchedKeys,
    chars: String(entry.content || "").length,
  });

  const constantAdditions = [];
  for (const { entry, index } of entries) {
    if (entry.enabled === false || !entry.constant) continue;
    hitMap.set(index, makeHit(entry, index, 0, "constant", []));
    if (allowRecursion && !entry.preventRecursion && entry.content) constantAdditions.push(String(entry.content));
  }

  const passes = allowRecursion ? Math.max(1, Math.min(5, Number(maxPasses) || 3)) : 1;
  for (let pass = 0; pass < passes; pass++) {
    if (pass === 1 && constantAdditions.length) {
      scanRaw += "\n" + constantAdditions.join("\n");
      scanLower = scanRaw.toLowerCase();
    }
    const nextAdditions = [];
    for (const { entry, index } of entries) {
      if (hitMap.has(index) || entry.enabled === false || entry.constant || (pass > 0 && entry.excludeRecursion)) continue;
      const cs = !!entry.caseSensitive;
      const matchedKeys = (entry.keys || []).filter((k) => matchWorldbookKey(k, scanRaw, scanLower, entry.useRegex, cs));
      if (!matchedKeys.length) continue;
      if (entry.selective && entry.keysecondary?.length && !entry.keysecondary.some((k) => matchWorldbookKey(k, scanRaw, scanLower, entry.useRegex, cs))) continue;
      hitMap.set(index, makeHit(entry, index, pass, pass === 0 ? "keyword" : `recursion-pass-${pass}`, matchedKeys));
      if (allowRecursion && !entry.preventRecursion && entry.content) nextAdditions.push(String(entry.content));
    }
    if (nextAdditions.length) {
      scanRaw += "\n" + nextAdditions.join("\n");
      scanLower = scanRaw.toLowerCase();
    } else if (pass >= 1 || !constantAdditions.length) break;
  }

  const hits = [...hitMap.values()].sort((a, b) => a.order - b.order || a.index - b.index);
  const totalChars = hits.reduce((s, h) => s + h.chars, 0);
  return { totalEntries: entries.length, hitCount: hits.length, totalChars, approxTokens: Math.ceil(totalChars * 0.6), hits };
}

export function verifyCardDomain(cardData = {}) {
  const issues = [];
  const add = (severity, area, message) => issues.push({ severity, area, message });
  for (const err of validateExportCandidate(cardData).errors) add("error", "schema", err);

  const firstMes = String(cardData?.first_mes || "");
  if (!String(cardData?.name || "").trim()) add("error", "card", "角色卡名称 name 为空");
  if (!firstMes.trim()) {
    add("warning", "first_mes", "开场白 first_mes 为空");
  } else {
    const oq = (firstMes.match(/『/g) || []).length, cq = (firstMes.match(/』/g) || []).length;
    if (oq !== cq) add("error", "first_mes", `开场白全角对白括号不配对：『(${oq}) vs 』(${cq})`);
    const op = (firstMes.match(/（/g) || []).length, cp = (firstMes.match(/）/g) || []).length;
    if (op !== cp) add("error", "first_mes", `开场白全角心理括号不配对：（(${op}) vs ）(${cp})`);
    if (oq > 0 && /[“”]/.test(firstMes)) add("warning", "first_mes", "开场白混用了普通中文引号 “” 与全角对白括号 『』");
  }

  const wiList = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  let hasStyleEntry = false, constantWiChars = 0, dynamicWiChars = 0;
  const seenOrders = new Set();
  wiList.forEach((raw, idx) => {
    const e = normalizeWorldbookEntry(raw), pos = exportWorldbookPosition(e.position), label = e.comment || e.name || `#${idx + 1}`;
    if (e.enabled !== false) {
      const len = String(e.content || "").length;
      if (e.constant) constantWiChars += len; else dynamicWiChars += len;
    }
    if (e.comment === "样式规范" && e.enabled !== false && e.constant) hasStyleEntry = true;
    if (!VERIFY_ALLOWED_WI_POSITIONS.has(pos)) add("error", "worldInfo", `世界书「${label}」使用了不允许的位置 ${pos}（仅允许 before_char/after_char/at_depth）`);
    if ((pos === "before_char" || pos === "after_char") && !e.constant) add("warning", "worldInfo", `世界书「${label}」位置为 ${pos}，但 constant 为 false`);
    if (pos === "at_depth" && !e.constant && !e.keys?.length) add("error", "worldInfo", `世界书「${label}」为 at_depth 非常驻条目，但缺少触发关键词 keys`);
    if (seenOrders.has(e.order)) add("warning", "worldInfo", `世界书「${label}」的排序权重 order=${e.order} 与其他条目重复`);
    seenOrders.add(e.order);
  });
  if (wiList.length > 0 && !hasStyleEntry) add("warning", "worldInfo", "未检测到启用的常驻「样式规范」世界书条目");

  const rxList = Array.isArray(cardData?.regexScripts) ? cardData.regexScripts : [];
  let renderedFirstMes = firstMes, appliedCount = 0;
  rxList.forEach((r, idx) => {
    const name = r?.scriptName || r?.name || `#${idx + 1}`;
    if (r?.markdownOnly && r?.promptOnly) add("error", "regexScripts", `正则「${name}」同时启用了 markdownOnly 与 promptOnly`);
    const rawFind = r?.findRegex || r?.regex || "";
    if (!rawFind) { add("warning", "regexScripts", `正则「${name}」表达式为空`); return; }
    const parts = getRegexParts(rawFind), mod = normalizeRegexModifiers(parts.pattern, r?.flags || parts.flags || "g");
    try { new RegExp(mod.pattern, mod.flags); } catch (err) { add("error", "regexScripts", `正则「${name}」语法无效：${err.message}`); return; }
    if (VERIFY_EMOJI_RE.test(String(r?.replaceString ?? r?.replacement ?? ""))) add("warning", "regexScripts", `正则「${name}」替换模板包含 Emoji`);
    if (!r?.disabled && r?.enabled !== false && r?.markdownOnly !== false && firstMes) {
      const before = renderedFirstMes;
      renderedFirstMes = applySafeRegex(renderedFirstMes, r);
      if (renderedFirstMes !== before) appliedCount++;
      if (before.length > 20 && !renderedFirstMes.trim()) add("error", "regexScripts", `正则「${name}」将开场白渲染结果清空（可能丢失 $1）`);
    }
  });

  const coreChars = ["description", "personality", "scenario", "system_prompt"].reduce((s, k) => s + String(cardData?.[k] || "").length, firstMes.length);
  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  return {
    ok: errorCount === 0, errorCount, warningCount, issues,
    regexPreview: { scriptCount: rxList.length, appliedCount, inputLen: firstMes.length, outputLen: renderedFirstMes.length, unchanged: renderedFirstMes === firstMes },
    budget: { coreChars, constantWiChars, dynamicWiChars, alwaysActiveChars: coreChars + constantWiChars, approxAlwaysActiveTokens: Math.ceil((coreChars + constantWiChars) * 0.6) },
  };
}

function detectUnclosedHtmlTags(html) {
  const stack = [], tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
  let m;
  while ((m = tagRe.exec(String(html || ""))) !== null) {
    const tag = m[2].toLowerCase();
    if (m[3] === "/" || VERIFY_VOID_HTML_TAGS.has(tag)) continue;
    if (m[1] !== "/") stack.push(tag);
    else { const idx = stack.lastIndexOf(tag); if (idx >= 0) stack.splice(idx, 1); }
  }
  return stack.slice(0, 12);
}

export function simulateRegexPipeline(cardData = {}, sampleText = "") {
  const rxList = Array.isArray(cardData?.regexScripts) ? cardData.regexScripts : [];
  const input = String(sampleText || cardData?.first_mes || "");
  let current = input;
  const matchedScripts = [];
  rxList.forEach((r, index) => {
    if (!r || r.disabled || r.enabled === false || r.markdownOnly === false || !(r.findRegex || r.regex)) return;
    const before = current;
    current = applySafeRegex(current, r);
    if (current !== before) matchedScripts.push({ index, scriptName: r.scriptName || r.name || `#${index + 1}`, deltaChars: current.length - before.length });
  });
  return {
    scriptCount: rxList.length, appliedCount: matchedScripts.length, matchedScripts,
    inputLen: input.length, outputLen: current.length, unchanged: current === input,
    wipedOut: input.trim().length > 12 && !current.trim(),
    unclosedTags: detectUnclosedHtmlTags(current),
    renderedHtml: current,
  };
}

export function assembleCardPromptStack(cardData = {}, sampleText = "", opts = {}) {
  const sim = simulateCardWorldbook(cardData, sampleText, opts);
  const wiByIndex = new Map((Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : []).map((raw, i) => [i, normalizeWorldbookEntry(raw)]));
  const blocks = [];
  const pushBlock = (source, label, text, { isStatic = true, depth = null, matchedKeys = [] } = {}) => {
    const chars = String(text || "").length;
    if (chars) blocks.push({ source, label, chars, approxTokens: Math.ceil(chars * 0.6), isStatic, depth, matchedKeys });
  };
  const pushHits = (pos, isAtDepth = false) => {
    const list = sim.hits.filter((h) => h.position === pos);
    if (isAtDepth) list.sort((a, b) => (wiByIndex.get(b.index)?.depth ?? 4) - (wiByIndex.get(a.index)?.depth ?? 4) || a.order - b.order);
    for (const h of list) {
      const e = wiByIndex.get(h.index);
      pushBlock(`worldInfo:${pos}`, `世界书[${h.index}] ${h.comment}`, e?.content, {
        isStatic: !isAtDepth && h.reason === "constant",
        depth: isAtDepth ? (e?.depth ?? 4) : null,
        matchedKeys: h.matchedKeys,
      });
    }
  };

  pushBlock("system_prompt", "系统提示词", cardData?.system_prompt);
  pushHits("before_char");
  pushBlock("description", "引言 (description)", cardData?.description);
  pushBlock("personality", "人设 (personality)", cardData?.personality);
  pushBlock("scenario", "场景 (scenario)", cardData?.scenario);
  pushHits("after_char");
  pushBlock("first_mes", "开场白 (first_mes)", cardData?.first_mes);
  pushHits("at_depth", true);
  if (cardData?.depth_prompt?.prompt) pushBlock("depth_prompt", "深度提示词", cardData.depth_prompt.prompt, { isStatic: false, depth: cardData.depth_prompt.depth ?? 4 });
  pushBlock("post_history_instructions", "历史后指令", cardData?.post_history_instructions, { isStatic: false });

  const totalChars = blocks.reduce((s, b) => s + b.chars, 0);
  const totalApproxTokens = blocks.reduce((s, b) => s + b.approxTokens, 0);
  let staticPrefixChars = 0, prefixBroken = false, cursor = 0;
  const cacheBustWarnings = [];
  const annotated = blocks.map((b) => {
    const midRatio = totalChars > 0 ? (cursor + b.chars / 2) / totalChars : 0;
    cursor += b.chars;
    const band = midRatio < 0.25 ? "head" : midRatio > 0.75 ? "tail" : "middle";
    if (!prefixBroken && b.isStatic) staticPrefixChars += b.chars;
    else {
      if (!prefixBroken) prefixBroken = true;
      if (!b.isStatic && (b.source === "worldInfo:before_char" || b.source === "worldInfo:after_char")) {
        cacheBustWarnings.push(`动态触发条目「${b.label}」位于 ${b.source}，会打断后续静态字段的 Prompt Cache 前缀复用`);
      }
    }
    return { ...b, sharePct: totalChars > 0 ? Number(((b.chars / totalChars) * 100).toFixed(1)) : 0, band };
  });

  return {
    blockCount: annotated.length, totalChars, totalApproxTokens, staticPrefixChars,
    staticPrefixRatio: totalChars > 0 ? Number((staticPrefixChars / totalChars).toFixed(3)) : 1,
    cacheBustWarnings, blocks: annotated,
  };
}
