import { validateExportCandidate } from "./integrity-gate.js";
import { applySafeRegex, getRegexParts, normalizeRegexModifiers } from "./compat/regex.js";
import { exportWorldbookPosition, normalizeWorldbookEntry } from "./compat/worldbook.js";

const VERIFY_ALLOWED_WI_POSITIONS = new Set(["before_char", "after_char", "at_depth"]);
const VERIFY_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function matchWorldbookKey(key, rawText, lowerText, useRegex, caseSensitive) {
  const k = String(key || "").trim();
  if (!k) return false;
  if (useRegex) {
    try {
      const parts = getRegexParts(k);
      const flags = parts.flags || (caseSensitive ? "" : "i");
      const re = new RegExp(parts.pattern, flags);
      return re.test(rawText);
    } catch {
      return false;
    }
  }
  return caseSensitive ? rawText.includes(k) : lowerText.includes(k.toLowerCase());
}

/**
 * Deterministic multi-pass Worldbook trigger simulator for Agent & UI domain verification.
 * Buffers recursion additions until end of each pass so excludeRecursion entries never spuriously fire on pass 0.
 */
export function simulateCardWorldbook(cardData = {}, sampleText = "", { allowRecursion = true, maxPasses = 3 } = {}) {
  const rawEntries = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  const entries = rawEntries.map((e, index) => ({ entry: normalizeWorldbookEntry(e), index }));
  const hitMap = new Map();
  let scanRaw = String(sampleText || "");
  let scanLower = scanRaw.toLowerCase();

  // Pass 0: constant entries always activate first
  const constantAdditions = [];
  for (const { entry, index } of entries) {
    if (entry.enabled === false) continue;
    if (entry.constant) {
      hitMap.set(index, {
        index,
        uid: entry.uid,
        comment: entry.comment || entry.name || `条目 #${index + 1}`,
        position: exportWorldbookPosition(entry.position),
        order: entry.order,
        pass: 0,
        reason: "constant",
        matchedKeys: [],
        chars: String(entry.content || "").length,
      });
      if (allowRecursion && !entry.preventRecursion && entry.content) {
        constantAdditions.push(String(entry.content));
      }
    }
  }

  const passes = allowRecursion ? Math.max(1, Math.min(5, Number(maxPasses) || 3)) : 1;
  for (let pass = 0; pass < passes; pass += 1) {
    if (pass === 1 && constantAdditions.length) {
      scanRaw += "\n" + constantAdditions.join("\n");
      scanLower = scanRaw.toLowerCase();
    }
    const nextAdditions = [];
    for (const { entry, index } of entries) {
      if (hitMap.has(index) || entry.enabled === false || entry.constant) continue;
      if (pass > 0 && entry.excludeRecursion) continue;
      const caseSens = !!entry.caseSensitive;
      const matchedKeys = (entry.keys || []).filter((k) => matchWorldbookKey(k, scanRaw, scanLower, entry.useRegex, caseSens));
      if (!matchedKeys.length) continue;
      const secKeys = entry.keysecondary || [];
      if (entry.selective && secKeys.length) {
        const secHit = secKeys.some((k) => matchWorldbookKey(k, scanRaw, scanLower, entry.useRegex, caseSens));
        if (!secHit) continue;
      }
      hitMap.set(index, {
        index,
        uid: entry.uid,
        comment: entry.comment || entry.name || `条目 #${index + 1}`,
        position: exportWorldbookPosition(entry.position),
        order: entry.order,
        pass,
        reason: pass === 0 ? "keyword" : `recursion-pass-${pass}`,
        matchedKeys,
        chars: String(entry.content || "").length,
      });
      if (allowRecursion && !entry.preventRecursion && entry.content) {
        nextAdditions.push(String(entry.content));
      }
    }
    if (nextAdditions.length) {
      scanRaw += "\n" + nextAdditions.join("\n");
      scanLower = scanRaw.toLowerCase();
    } else if (pass >= 1 || !constantAdditions.length) {
      break;
    }
  }

  const hits = [...hitMap.values()].sort((a, b) => a.order - b.order || a.index - b.index);
  const totalChars = hits.reduce((sum, h) => sum + h.chars, 0);
  return {
    totalEntries: entries.length,
    hitCount: hits.length,
    totalChars,
    approxTokens: Math.ceil(totalChars * 0.6),
    hits,
  };
}

/**
 * Full domain "unit test" suite for a character card:
 * validates export schema, first_mes dialogue/thought pairing, RP-Hub worldbook rules,
 * regex script validity + live rendering against first_mes, and token/char budget.
 */
export function verifyCardDomain(cardData = {}) {
  const issues = [];
  const add = (severity, area, message) => issues.push({ severity, area, message });

  // 1. Export schema & numeric integrity
  const schemaCheck = validateExportCandidate(cardData);
  for (const err of schemaCheck.errors) {
    add("error", "schema", err);
  }

  // 2. Core text & first_mes craft checks
  const firstMes = String(cardData?.first_mes || "");
  if (!String(cardData?.name || "").trim()) add("error", "card", "角色卡名称 name 为空");
  if (!firstMes.trim()) {
    add("warning", "first_mes", "开场白 first_mes 为空");
  } else {
    const openQuote = (firstMes.match(/『/g) || []).length;
    const closeQuote = (firstMes.match(/』/g) || []).length;
    if (openQuote !== closeQuote) {
      add("error", "first_mes", `开场白全角对白括号不配对：『(${openQuote}) vs 』(${closeQuote})`);
    }
    const openParen = (firstMes.match(/（/g) || []).length;
    const closeParen = (firstMes.match(/）/g) || []).length;
    if (openParen !== closeParen) {
      add("error", "first_mes", `开场白全角心理括号不配对：（(${openParen}) vs ）(${closeParen})`);
    }
    if (openQuote > 0 && /[“”]/.test(firstMes)) {
      add("warning", "first_mes", "开场白混用了普通中文引号 “” 与全角对白括号 『』");
    }
  }

  // 3. Worldbook RP-Hub rules
  const wiList = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  let hasStyleEntry = false;
  const seenOrders = new Set();
  let constantWiChars = 0;
  let dynamicWiChars = 0;

  wiList.forEach((raw, idx) => {
    const e = normalizeWorldbookEntry(raw);
    const pos = exportWorldbookPosition(e.position);
    const label = e.comment || e.name || `#${idx + 1}`;
    const len = String(e.content || "").length;
    if (e.enabled !== false) {
      if (e.constant) constantWiChars += len;
      else dynamicWiChars += len;
    }
    if (e.comment === "样式规范" && e.enabled !== false && e.constant) hasStyleEntry = true;
    if (!VERIFY_ALLOWED_WI_POSITIONS.has(pos)) {
      add("error", "worldInfo", `世界书「${label}」使用了不允许的位置 ${pos}（仅允许 before_char/after_char/at_depth）`);
    }
    if ((pos === "before_char" || pos === "after_char") && !e.constant) {
      add("warning", "worldInfo", `世界书「${label}」位置为 ${pos}，但 constant 为 false`);
    }
    if (pos === "at_depth" && !e.constant && (!e.keys || e.keys.length === 0)) {
      add("error", "worldInfo", `世界书「${label}」为 at_depth 非常驻条目，但缺少触发关键词 keys`);
    }
    if (seenOrders.has(e.order)) {
      add("warning", "worldInfo", `世界书「${label}」的排序权重 order=${e.order} 与其他条目重复`);
    }
    seenOrders.add(e.order);
  });
  if (wiList.length > 0 && !hasStyleEntry) {
    add("warning", "worldInfo", "未检测到启用的常驻「样式规范」世界书条目");
  }

  // 4. Regex scripts syntax, mutual-exclusion, Emoji & live render test against first_mes
  const rxList = Array.isArray(cardData?.regexScripts) ? cardData.regexScripts : [];
  let renderedFirstMes = firstMes;
  let appliedCount = 0;
  rxList.forEach((r, idx) => {
    const name = r?.scriptName || r?.name || `#${idx + 1}`;
    if (r?.markdownOnly && r?.promptOnly) {
      add("error", "regexScripts", `正则「${name}」同时启用了 markdownOnly 与 promptOnly`);
    }
    const rawFind = r?.findRegex || r?.regex || "";
    if (!rawFind) {
      add("warning", "regexScripts", `正则「${name}」表达式为空`);
      return;
    }
    const parts = getRegexParts(rawFind);
    const mod = normalizeRegexModifiers(parts.pattern, r?.flags || parts.flags || "g");
    try {
      new RegExp(mod.pattern, mod.flags);
    } catch (err) {
      add("error", "regexScripts", `正则「${name}」语法无效：${err.message}`);
      return;
    }
    const rep = String(r?.replaceString ?? r?.replacement ?? "");
    if (VERIFY_EMOJI_RE.test(rep)) {
      add("warning", "regexScripts", `正则「${name}」替换模板包含 Emoji`);
    }
    if (!r?.disabled && r?.enabled !== false && r?.markdownOnly !== false && firstMes) {
      const before = renderedFirstMes;
      renderedFirstMes = applySafeRegex(renderedFirstMes, r);
      if (renderedFirstMes !== before) appliedCount += 1;
      if (before.length > 20 && renderedFirstMes.trim().length === 0) {
        add("error", "regexScripts", `正则「${name}」将开场白渲染结果清空（可能丢失 $1）`);
      }
    }
  });

  const coreChars =
    String(cardData?.description || "").length +
    String(cardData?.personality || "").length +
    String(cardData?.scenario || "").length +
    firstMes.length +
    String(cardData?.system_prompt || "").length;
  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    issues,
    regexPreview: {
      scriptCount: rxList.length,
      appliedCount,
      inputLen: firstMes.length,
      outputLen: renderedFirstMes.length,
      unchanged: renderedFirstMes === firstMes,
    },
    budget: {
      coreChars,
      constantWiChars,
      dynamicWiChars,
      alwaysActiveChars: coreChars + constantWiChars,
      approxAlwaysActiveTokens: Math.ceil((coreChars + constantWiChars) * 0.6),
    },
  };
}

const VERIFY_VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function detectUnclosedHtmlTags(html) {
  const stack = [];
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
  let m;
  while ((m = tagRe.exec(String(html || ""))) !== null) {
    const isClose = m[1] === "/";
    const tag = m[2].toLowerCase();
    const isSelfClose = m[3] === "/" || VERIFY_VOID_HTML_TAGS.has(tag);
    if (isSelfClose) continue;
    if (!isClose) {
      stack.push(tag);
    } else {
      const idx = stack.lastIndexOf(tag);
      if (idx >= 0) stack.splice(idx, 1);
    }
  }
  return stack.slice(0, 12);
}

/**
 * Deterministic regex rendering pipeline trace for automated AI render testing.
 * Returns matched script list, tag-balance diagnostics, and rendered HTML output.
 */
export function simulateRegexPipeline(cardData = {}, sampleText = "") {
  const rxList = Array.isArray(cardData?.regexScripts) ? cardData.regexScripts : [];
  const input = String(sampleText || cardData?.first_mes || "");
  let current = input;
  const matchedScripts = [];

  rxList.forEach((r, index) => {
    if (!r || r.disabled || r.enabled === false || r.markdownOnly === false) return;
    const rawFind = r.findRegex || r.regex || "";
    if (!rawFind) return;
    const before = current;
    current = applySafeRegex(current, r);
    if (current !== before) {
      matchedScripts.push({
        index,
        scriptName: r.scriptName || r.name || `#${index + 1}`,
        deltaChars: current.length - before.length,
      });
    }
  });

  const wipedOut = input.trim().length > 12 && current.trim().length === 0;
  const unclosedTags = detectUnclosedHtmlTags(current);

  return {
    scriptCount: rxList.length,
    appliedCount: matchedScripts.length,
    matchedScripts,
    inputLen: input.length,
    outputLen: current.length,
    unchanged: current === input,
    wipedOut,
    unclosedTags,
    renderedHtml: current,
  };
}

/**
 * Prompt Disassembly & KV-Cache Stability Profiler:
 * Compiles the exact ordered message stack sent to an LLM for a sample turn,
 * measuring token share, lost-in-the-middle band, and dynamic prefix cache-bust hazards.
 */
export function assembleCardPromptStack(cardData = {}, sampleText = "", { allowRecursion = true, maxPasses = 3 } = {}) {
  const sim = simulateCardWorldbook(cardData, sampleText, { allowRecursion, maxPasses });
  const rawWi = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  const wiByIndex = new Map();
  rawWi.forEach((raw, idx) => wiByIndex.set(idx, normalizeWorldbookEntry(raw)));

  const blocks = [];
  const pushBlock = (source, label, text, { isStatic = true, depth = null, matchedKeys = [] } = {}) => {
    const chars = String(text || "").length;
    if (chars === 0) return;
    blocks.push({
      source,
      label,
      chars,
      approxTokens: Math.ceil(chars * 0.6),
      isStatic,
      depth,
      matchedKeys,
    });
  };

  pushBlock("system_prompt", "系统提示词", cardData?.system_prompt, { isStatic: true });

  const beforeCharHits = sim.hits.filter((h) => h.position === "before_char");
  for (const h of beforeCharHits) {
    const e = wiByIndex.get(h.index);
    pushBlock("worldInfo:before_char", `世界书[${h.index}] ${h.comment}`, e?.content, {
      isStatic: h.reason === "constant",
      matchedKeys: h.matchedKeys,
    });
  }

  pushBlock("description", "引言 (description)", cardData?.description, { isStatic: true });
  pushBlock("personality", "人设 (personality)", cardData?.personality, { isStatic: true });
  pushBlock("scenario", "场景 (scenario)", cardData?.scenario, { isStatic: true });

  const afterCharHits = sim.hits.filter((h) => h.position === "after_char");
  for (const h of afterCharHits) {
    const e = wiByIndex.get(h.index);
    pushBlock("worldInfo:after_char", `世界书[${h.index}] ${h.comment}`, e?.content, {
      isStatic: h.reason === "constant",
      matchedKeys: h.matchedKeys,
    });
  }

  pushBlock("first_mes", "开场白 (first_mes)", cardData?.first_mes, { isStatic: true });

  const atDepthHits = sim.hits
    .filter((h) => h.position === "at_depth")
    .sort((a, b) => (wiByIndex.get(b.index)?.depth ?? 4) - (wiByIndex.get(a.index)?.depth ?? 4) || a.order - b.order);
  for (const h of atDepthHits) {
    const e = wiByIndex.get(h.index);
    pushBlock("worldInfo:at_depth", `世界书[${h.index}] ${h.comment}`, e?.content, {
      isStatic: false,
      depth: e?.depth ?? 4,
      matchedKeys: h.matchedKeys,
    });
  }

  if (cardData?.depth_prompt?.prompt) {
    pushBlock("depth_prompt", "深度提示词", cardData.depth_prompt.prompt, {
      isStatic: false,
      depth: cardData.depth_prompt.depth ?? 4,
    });
  }
  pushBlock("post_history_instructions", "历史后指令", cardData?.post_history_instructions, { isStatic: false });

  const totalChars = blocks.reduce((sum, b) => sum + b.chars, 0);
  const totalApproxTokens = blocks.reduce((sum, b) => sum + b.approxTokens, 0);

  let staticPrefixChars = 0;
  let prefixBroken = false;
  const cacheBustWarnings = [];
  let cursor = 0;

  const annotated = blocks.map((b) => {
    const midRatio = totalChars > 0 ? (cursor + b.chars / 2) / totalChars : 0;
    cursor += b.chars;
    const band = midRatio < 0.25 ? "head" : midRatio > 0.75 ? "tail" : "middle";
    if (!prefixBroken && b.isStatic) {
      staticPrefixChars += b.chars;
    } else if (!prefixBroken && !b.isStatic) {
      prefixBroken = true;
      if (b.source === "worldInfo:before_char" || b.source === "worldInfo:after_char") {
        cacheBustWarnings.push(`动态触发条目「${b.label}」位于 ${b.source}，会打断后续静态字段的 Prompt Cache 前缀复用`);
      }
    }
    return {
      ...b,
      sharePct: totalChars > 0 ? Number(((b.chars / totalChars) * 100).toFixed(1)) : 0,
      band,
    };
  });

  return {
    blockCount: annotated.length,
    totalChars,
    totalApproxTokens,
    staticPrefixChars,
    staticPrefixRatio: totalChars > 0 ? Number((staticPrefixChars / totalChars).toFixed(3)) : 1,
    cacheBustWarnings,
    blocks: annotated,
  };
}
