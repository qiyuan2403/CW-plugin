import { validateExportCandidate } from "./integrity-gate.js";
import { applySafeRegex, getRegexParts, normalizeRegexModifiers, isPotentiallyUnsafeRegex } from "./compat/regex.js";
import { exportWorldbookPosition, normalizeWorldbookEntry } from "./compat/worldbook.js";

const VERIFY_ALLOWED_WI_POSITIONS = new Set(["before_char", "after_char", "at_depth"]);
const VERIFY_RUNTIME_WI_POSITIONS = new Set(["before_char", "after_char", "at_depth", "system_top", "global_note", "user_top", "assistant_top"]);
const VERIFY_KNOWN_RAW_WI_POSITIONS = new Set([
  "0", "1", "2", "3", "4",
  "before_char", "before_character", "character_top", "before_examples",
  "after_char", "after_character", "character_bottom", "after_examples",
  "at_depth", "system_top", "global_note", "author_note", "an_top", "an_bottom",
  "user_top", "assistant_top",
]);
const VERIFY_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const VERIFY_VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const LIGHTHOUSE_BOILERPLATE_ENTRY_RE = /样式规范|格式规范|文风规范|输出格式|变量说明|状态栏规范|CSS|UI/i;
const LIGHTHOUSE_META_ONLY_KEY_RE = /^(?:结局[一二三四五六七八九十0-9ABab]?|真结局|坏结局|隐藏结局|好结局|BE|HE|TE|第[一二三四五六七八九十0-9]+[幕章节阶段]|阶段[一二三四五六七八九十0-9]+|主线剧情|支线剧情|核心伏笔|伏笔[0-9一二三]?|人物设定|世界观设定|背景设定|好感度满)$/i;
const LIGHTHOUSE_STORAGE_RE = /\b(?:localStorage|indexedDB|sessionStorage|document\s*\.\s*cookie)\b/i;
const LIGHTHOUSE_EXFIL_NET_RE = /\b(?:fetch\s*\(|XMLHttpRequest\b|navigator\s*\.\s*sendBeacon\b|WebSocket\b)/i;
const LIGHTHOUSE_DECODE_EXEC_RE = /\beval\s*\(\s*atob\s*\(|\bnew\s+Function\s*\([^)]*atob\s*\(/i;

function stripBoilerplateProse(text) {
  return String(text || "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function computeDedupedUiTemplateBytes(uiList = []) {
  if (!Array.isArray(uiList) || !uiList.length) return 0;
  const seen = new Set();
  const deduped = [];
  for (const tpl of uiList) {
    if (!tpl || typeof tpl !== "object") continue;
    const key = JSON.stringify(tpl);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(tpl);
    }
  }
  return new TextEncoder().encode(JSON.stringify(deduped)).length;
}
const VERIFY_GENERIC_STOPWORD_KEYS = new Set([
  "过去", "现在", "以前", "以后", "今天", "明天", "昨天", "这里", "那里", "地方",
  "东西", "事情", "问题", "名字", "什么", "怎么", "为什么", "喜欢", "讨厌", "朋友",
  "客人", "人类", "世界", "设定", "角色", "剧情", "内容", "秘密", "记忆", "时间",
  "房间", "声音", "眼神", "身体", "自己", "我们", "你们", "他们", "商品", "饮料", "下雨",
]);

// Generic Chinese colloquial key derivation (morphology-based, zero test-case overfitting, zero truncation of author keys)
const SEPARABLE_VO_ONE = new Set([
  "算卦", "算命", "看相", "测字", "把脉", "问诊", "抽签", "求签", "打卦", "敬酒", "挡酒", "搜身", "验尸", "盘账", "对账",
]);
const SEPARABLE_VO_GE = new Set([
  "结账", "退货", "赊账", "请假", "逃课", "补课", "挂号", "点单", "订房", "退房", "修车", "打盹", "报案",
]);
const GENERIC_COLLOQUIAL_CLUSTERS = [
  [/^(?:茶钱|赏钱)$/, ["多少钱", "铜钱"]],
  [/^(?:卦金|诊金|工钱|押金|赎金)$/, ["多少钱"]],
  [/^(?:亲吻|喘息|床笫)$/, ["亲吻", "喘息", "贴近", "衣领", "触碰", "脱下"]],
];
const COMPOUND_RULE_SUFFIX_RE = /^[\u4e00-\u9fa5]{2,4}(守则|规矩|店规|校规|门规|条例|禁忌|契约|档案|卷宗|账本|名册)$/;

export function expandColloquialWorldbookKeys(baseKeys = [], maxExtras = 6) {
  const clean = Array.isArray(baseKeys) ? baseKeys : [];
  const seen = new Set(clean);
  const extras = [];
  const pushExtra = (w) => {
    if (w && !seen.has(w) && extras.length < maxExtras) {
      seen.add(w);
      extras.push(w);
    }
  };
  for (const k of clean) {
    if (SEPARABLE_VO_ONE.has(k)) pushExtra(`${k[0]}一${k[1]}`);
    if (SEPARABLE_VO_GE.has(k)) pushExtra(`${k[0]}个${k[1]}`);
    const suf = k.match(COMPOUND_RULE_SUFFIX_RE);
    if (suf && suf[1] !== k) pushExtra(suf[1]);
    for (const [re, words] of GENERIC_COLLOQUIAL_CLUSTERS) {
      if (re.test(k)) words.forEach(pushExtra);
    }
  }
  // Never truncate original author/AI keys; append bounded colloquial variants after them
  return [...clean, ...extras];
}
const VERIFY_AI_SLOP_PATTERNS = [
  ["翻案对比句(不是…而是…)", /不是[^，。！？\n（）『』]{1,22}[，。]\s*而是/],
  ["报告腔(生理性/几不可察/近乎虔诚)", /生理性[的地]?|几不可察|近乎虔诚|条件反射般/],
  ["陈腐隐喻(石子涟漪/手术刀/困兽)", /石子投入湖|泛起(?:层层)?涟漪|精准的手术刀|受惊的小兽|炸毛的猫|像一潭死水|空气仿佛凝固/],
  ["五官微动作八股(喉结滚动/嘴角勾起/瞳孔微缩)", /喉结滚动|瞳孔微?缩|指节泛?发?白|嘴角勾起|眼底闪过一丝|不易察觉/],
  ["用力副词与读秒八股(死死/猛地/骤然/漏了一拍)", /死死|猛地|骤然|猝然|漏了一拍|漏跳一拍|顿了一拍/],
  ["预告片假伏笔套话(他不知道的是/命运的齿轮/殊不知)", /不知道的是|命运的齿轮|殊不知|暴风雨前的宁静|似乎隐藏着.{0,6}秘密/],
  ["NSFW委婉酸词八股(幽径/甬道/蜜液/肉柱/爱液)", /幽径|甬道|蜜液|肉柱|精气|爱液|电流窜过四肢百骸/],
];
export const DAILY_CHATTER_PROBES = Object.freeze([
  "你好呀，请问有人在吗？",
  "我走过去看看那边有什么。",
  "今天真是累死我了，想歇会儿。",
  "有点渴了，这里有水喝吗？",
  "你刚才看着我干嘛？我脸上有东西吗？",
  "哈哈真的假的，你别逗我了。",
  "行吧，那我们接下来去哪儿？",
  "谢谢你刚才帮了我一把。",
  "外面好像下雨了，有点冷。",
  "你平时闲着的时候喜欢干些什么？",
]);

export function sanitizeGeneratedWorldbookKeys(worldInfo = []) {
  if (!Array.isArray(worldInfo)) return worldInfo;
  return worldInfo.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    if (entry.constant) return { ...entry, preventRecursion: entry.preventRecursion ?? true };
    // Respect explicit boolean preventRecursion (for intentional 2-stage lore chains); default to true when omitted
    const nextPrevent = typeof entry.preventRecursion === "boolean"
      ? entry.preventRecursion
      : typeof entry.prevent_recursion === "boolean"
        ? entry.prevent_recursion
        : !entry.delayUntilRecursion;
    if (entry.useRegex || entry.use_regex) return { ...entry, preventRecursion: nextPrevent };
    const rawKeys = Array.isArray(entry.keys) ? entry.keys : [];
    if (!rawKeys.length) return { ...entry, preventRecursion: nextPrevent };
    const hasSec = Boolean(entry.selective && ((Array.isArray(entry.keysecondary) && entry.keysecondary.length) || (Array.isArray(entry.secondary_keys) && entry.secondary_keys.length)));
    let clean = rawKeys.filter((k) => {
      const s = String(k || "").trim();
      if (!s || /\{\{.*?\}\}/.test(s)) return false;
      if (rawKeys.length >= 2 && [...s].length === 1) return false;
      if (rawKeys.length >= 2 && !hasSec && VERIFY_GENERIC_STOPWORD_KEYS.has(s.toLowerCase())) return false;
      return true;
    });
    if (!clean.length) clean = rawKeys.map((k) => String(k || "").trim()).filter((s) => s && !/\{\{.*?\}\}/.test(s));
    const finalKeys = expandColloquialWorldbookKeys(clean);
    return {
      ...entry,
      preventRecursion: nextPrevent,
      keys: finalKeys,
      ...(typeof entry.keyInput === "string" ? { keyInput: finalKeys.join(", ") } : {}),
    };
  });
}

function matchWorldbookKey(key, rawText, lowerText, useRegex, caseSensitive, forceCaseInsensitive = false) {
  const k = String(key || "").trim();
  if (!k) return false;
  const cs = forceCaseInsensitive ? false : !!caseSensitive;
  if (useRegex) {
    try {
      const parts = getRegexParts(k);
      if (isPotentiallyUnsafeRegex(parts.pattern)) return false;
      let flags = (parts.flags || (cs ? "" : "i")).replace(/g/g, "");
      if (forceCaseInsensitive && !flags.includes("i")) flags += "i";
      return new RegExp(parts.pattern, flags).test(rawText);
    } catch { return false; }
  }
  return cs ? rawText.includes(k) : lowerText.includes(k.toLowerCase());
}

export function simulateCardWorldbook(cardData = {}, sampleText = "", opts = {}) {
  const {
    profile,
    allowRecursion,
    maxPasses = 3,
    forceCaseInsensitive,
    ignoreSecondaryKeys,
    historyFloors = null,
    rng = null,
  } = opts || {};
  const isRphub = profile === "rphub";
  const effAllowRecursion = typeof allowRecursion === "boolean" ? allowRecursion : !isRphub;
  const effForceCI = typeof forceCaseInsensitive === "boolean" ? forceCaseInsensitive : isRphub;
  const effIgnoreSec = typeof ignoreSecondaryKeys === "boolean" ? ignoreSecondaryKeys : isRphub;

  const rawList = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  const entries = rawList.map((e, index) => ({
    raw: e,
    entry: normalizeWorldbookEntry(e),
    index,
  }));
  const hitMap = new Map();
  const baseFloors = Array.isArray(historyFloors) && historyFloors.length
    ? [...historyFloors.map((x) => String(x || "")), ...(String(sampleText || "") ? [String(sampleText)] : [])]
    : null;
  let scanRaw = baseFloors ? baseFloors.join("\n") : String(sampleText || "");
  let scanLower = scanRaw.toLowerCase();
  const floorScanCache = new Map();
  const getEntryScanTexts = (entry, pass) => {
    if (!baseFloors || pass > 0) return { raw: scanRaw, lower: scanLower };
    const depth = Math.max(0, Number(entry.scanDepth ?? 2));
    if (!floorScanCache.has(depth)) {
      const raw = depth > 0 ? baseFloors.slice(-depth).join("\n") : "";
      floorScanCache.set(depth, { raw, lower: raw.toLowerCase() });
    }
    return floorScanCache.get(depth);
  };
  const makeHit = (entry, index, pass, reason, matchedKeys) => ({
    index, uid: entry.uid, comment: entry.comment || entry.name || `条目 #${index + 1}`,
    position: exportWorldbookPosition(entry.position), order: entry.order, pass, reason, matchedKeys,
    chars: String(entry.content || "").length,
  });

  const constantAdditions = [];
  for (const { raw, entry, index } of entries) {
    if (entry.enabled === false || !entry.constant) continue;
    hitMap.set(index, makeHit(entry, index, 0, "constant", []));
    // Constant entries are already active every turn; only recurse from them if explicitly opted in (preventRecursion === false)
    const explicitRecurseFromConstant = raw?.preventRecursion === false || raw?.prevent_recursion === false;
    if (effAllowRecursion && explicitRecurseFromConstant && entry.content) constantAdditions.push(String(entry.content));
  }

  const passes = effAllowRecursion ? Math.max(1, Math.min(5, Number(maxPasses) || 3)) : 1;
  for (let pass = 0; pass < passes; pass++) {
    if (pass === 1 && constantAdditions.length) {
      scanRaw += "\n" + constantAdditions.join("\n");
      scanLower = scanRaw.toLowerCase();
    }
    const nextAdditions = [];
    for (const { entry, index } of entries) {
      if (hitMap.has(index) || entry.enabled === false || entry.constant || (pass > 0 && entry.excludeRecursion)) continue;
      if (entry.scanDepth === 0) continue;
      if (entry.useProbability !== false) {
        const prob = Math.max(0, Math.min(100, Number(entry.probability ?? 100)));
        if (prob <= 0) continue;
        if (prob < 100 && typeof rng === "function" && rng() * 100 >= prob) continue;
      }
      const { raw: entryRaw, lower: entryLower } = getEntryScanTexts(entry, pass);
      const cs = !!entry.caseSensitive;
      const matchedKeys = (entry.keys || []).filter((k) => matchWorldbookKey(k, entryRaw, entryLower, entry.useRegex, cs, effForceCI));
      if (!matchedKeys.length) continue;
      if (!effIgnoreSec && entry.selective && entry.keysecondary?.length && !entry.keysecondary.some((k) => matchWorldbookKey(k, entryRaw, entryLower, entry.useRegex, cs, effForceCI))) continue;
      hitMap.set(index, makeHit(entry, index, pass, pass === 0 ? "keyword" : `recursion-pass-${pass}`, matchedKeys));
      if (effAllowRecursion && !entry.preventRecursion && entry.content) nextAdditions.push(String(entry.content));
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

export const VERIFY_PROFILES = Object.freeze(["rphub", "st", "core"]);

export function verifyCardDomain(cardData = {}, { profile = "rphub" } = {}) {
  const activeProfile = VERIFY_PROFILES.includes(profile) ? profile : "rphub";
  const isRphub = activeProfile === "rphub";
  const isSt = activeProfile === "st";
  const issues = [];
  const add = (severity, area, message, layer = "core") => issues.push({ severity, area, message, layer });

  // Layer 1: Core structural & runtime-breaking checks (always enabled across all profiles)
  for (const err of validateExportCandidate(cardData).errors) add("error", "schema", err, "core");
  const firstMes = String(cardData?.first_mes || "");
  if (!String(cardData?.name || "").trim()) add("error", "card", "角色卡名称 name 为空", "core");
  if (!firstMes.trim() && (isRphub || isSt)) {
    add("warning", "first_mes", "开场白 first_mes 为空", "profile");
  } else if (firstMes.trim() && isRphub) {
    const oq = (firstMes.match(/『/g) || []).length, cq = (firstMes.match(/』/g) || []).length;
    if (oq !== cq) add("error", "first_mes", `开场白全角对白括号不配对：『(${oq}) vs 』(${cq})`, "profile");
    const parenScan = firstMes.replace(/(^|[\s\n,;；，:：。！？!?、>】』」『「])(?:[0-9]{1,2}|[一二三四五六七八九十]|[a-zA-Z])）/g, "$1");
    const op = (parenScan.match(/（/g) || []).length, cp = (parenScan.match(/）/g) || []).length;
    if (op !== cp) add(Math.abs(op - cp) >= 3 ? "error" : "warning", "first_mes", `开场白全角心理括号不配对：（(${op}) vs ）(${cp})`, "profile");
    if (oq > 0 && /[“”]/.test(firstMes)) add("warning", "first_mes", "开场白混用了普通中文引号 “” 与全角对白括号 『』", "profile");
    if (oq === 0 && /[「」“”]/.test(firstMes)) add("warning", "first_mes", "开场白对白使用了「」或“”，未按 RP-Hub 规范使用『』包裹", "profile");
  }
  if (isRphub) {
    const scenarioText = String(cardData?.scenario || "").trim();
    if (scenarioText.length > 80) {
      add("warning", "scenario", `RP-Hub 导入角色卡时会丢弃 scenario 字段（当前 ${scenarioText.length} 字），建议移入 personality 或常驻世界书条目`, "profile");
    }
    const descLen = String(cardData?.description || "").trim().length;
    const persLen = String(cardData?.personality || "").trim().length;
    if (descLen > 800 && persLen < 80) {
      add("warning", "description", `RP-Hub 仅将 description 作为广场卡片简介展示（不发送给模型），当前 description 较长（${descLen} 字）而 personality 过短（${persLen} 字），建议将核心人设与指令写入 personality`, "profile");
    }
  }
  if ((isRphub || isSt) && firstMes.length > 80 && !firstMes.includes("{{user}}") && /(?:你[的我家把被在向朝看听走坐站说问想]|(?:冲|盯着|看着|朝着|对着|替|给|往)你)/.test(firstMes)) {
    add("warning", "first_mes", "开场白正文中直接使用了「你」指代玩家，建议使用 {{user}} 占位符", "profile");
  }
  const slopHits = [];
  if ((isRphub || isSt) && firstMes) {
    for (const [label, re] of VERIFY_AI_SLOP_PATTERNS) {
      const m = firstMes.match(re);
      if (m) {
        slopHits.push({ pattern: label, sample: m[0] });
        add("warning", "first_mes", `开场白检测到模型八股特征「${label}」（命中：${m[0]}），建议改写为平实具体的动作或物象细节`, "profile");
      }
    }
    if (isRphub && firstMes.length >= 260) {
      if (!Array.isArray(cardData?.regexScripts) || cardData.regexScripts.length === 0) {
        add("warning", "regexScripts", "RP-Hub 角色卡尚未配置阅读排版美化正则（建议包含正文面板、心理独白卡、对白引语）", "profile");
      }
      const cn = String(cardData?.creator_notes || "").trim();
      if (cn && !cn.includes("#")) {
        add("warning", "creator_notes", "RP-Hub 作者备注建议使用空格分隔的 #关键词 标签格式", "profile");
      }
    }
  }

  const wiList = Array.isArray(cardData?.worldInfo) ? cardData.worldInfo : [];
  let hasStyleEntry = false, constantWiChars = 0, dynamicWiChars = 0, deadEntryCount = 0;
  const singleCharKeys = [], genericCollisionKeys = [];
  const seenOrders = new Set();
  wiList.forEach((raw, idx) => {
    const e = normalizeWorldbookEntry(raw), pos = exportWorldbookPosition(e.position), label = e.comment || e.name || `#${idx + 1}`;
    if (e.enabled !== false) {
      const len = String(e.content || "").length;
      if (e.constant) constantWiChars += len; else dynamicWiChars += len;
    }
    if (/^样式规范/.test(String(e.comment || "").trim()) && e.enabled !== false && e.constant) hasStyleEntry = true;
    if (e.enabled !== false && !e.constant && !e.keys?.length) {
      deadEntryCount++;
      if (isRphub && pos === "at_depth") add("error", "worldInfo", `世界书「${label}」为 at_depth 非常驻条目，但缺少触发关键词 keys`, "core");
      else add("error", "worldInfo", `世界书「${label}」为非常驻条目，但缺少触发关键词 keys（永远无法触发）`, "core");
    }
    if (e.enabled !== false && !e.constant) {
      const hasSec = Boolean(e.selective && Array.isArray(e.keysecondary) && e.keysecondary.length > 0);
      if (isRphub && hasSec) {
        add("warning", "worldInfo", `世界书「${label}」设置了次要关键词 (secondary_keys)，但 RP-Hub 导入时会忽略并丢弃次要关键词，主关键词将无条件触发 (rphub_secondary_keys_ignored)`, "profile");
      }
      if (isRphub && e.delayUntilRecursion) {
        add("warning", "worldInfo", `世界书「${label}」启用了 delayUntilRecursion，但 RP-Hub 仅单轮扫描（零递归），该条目不会按递归逻辑触发`, "profile");
      }
      if (e.scanDepth === 0) {
        add("warning", "worldInfo", `世界书「${label}」的 scanDepth=0，在 RP-Hub 中永远无法触发`, "core");
      }
      if (e.useProbability !== false && e.probability <= 0) {
        add("warning", "worldInfo", `世界书「${label}」的触发概率 probability=0（永远无法触发）`, "core");
      }
      if (!e.useRegex && Array.isArray(e.keys)) {
        const hasSecGuard = !isRphub && hasSec;
        for (const rawK of e.keys) {
          const k = String(rawK || "").trim();
          if (!k) continue;
          if ([...k].length === 1) {
            singleCharKeys.push(`${label}:${k}`);
            add("warning", "worldInfo", `世界书「${label}」含单字触发词「${k}」，极易在日常对话中误触发，建议改为 2 字以上具体词组`, "core");
          } else if (!hasSecGuard && VERIFY_GENERIC_STOPWORD_KEYS.has(k.toLowerCase())) {
            genericCollisionKeys.push(`${label}:${k}`);
            add("warning", "worldInfo", `世界书「${label}」含高频日常泛词「${k}」，易在无关闲聊中误触发，建议加限定词或配合次要关键词`, "core");
          }
        }
      }
    }
    const rawPos = raw?.position;
    const rawPosNorm = rawPos != null && rawPos !== "" ? String(rawPos).trim().toLowerCase().replace(/\s+/g, "_") : "";
    if ((rawPosNorm && !VERIFY_KNOWN_RAW_WI_POSITIONS.has(rawPosNorm)) || !VERIFY_RUNTIME_WI_POSITIONS.has(pos)) {
      add("error", "worldInfo", `世界书「${label}」使用了无效插入位置 ${rawPos ?? pos}`, "core");
    } else if (isRphub) {
      if (!VERIFY_ALLOWED_WI_POSITIONS.has(pos)) add("warning", "worldInfo", `世界书「${label}」使用了位置 ${pos}（RP-Hub 主运行时支持，但制卡页建议简化为 before_char/after_char/at_depth 以保护 Prompt 缓存）`, "profile");
      if ((pos === "before_char" || pos === "after_char") && !e.constant) add("warning", "worldInfo", `世界书「${label}」位置为 ${pos}，但 constant 为 false`, "profile");
    }
    if ((isRphub || isSt) && seenOrders.has(e.order)) add("warning", "worldInfo", `世界书「${label}」的排序权重 order=${e.order} 与其他条目重复`, "profile");
    seenOrders.add(e.order);
  });
  if (isRphub && wiList.length > 0 && !hasStyleEntry) add("warning", "worldInfo", "未检测到启用的常驻「样式规范」世界书条目", "profile");

  const rxList = Array.isArray(cardData?.regexScripts) ? cardData.regexScripts : [];
  let renderedFirstMes = firstMes, appliedCount = 0;
  rxList.forEach((r, idx) => {
    const name = r?.scriptName || r?.name || `#${idx + 1}`;
    if (r?.markdownOnly && r?.promptOnly) add("error", "regexScripts", `正则「${name}」同时启用了 markdownOnly 与 promptOnly`, "core");
    const rawFind = r?.findRegex || r?.regex || "";
    if (!rawFind) { add("warning", "regexScripts", `正则「${name}」表达式为空`, "core"); return; }
    const parts = getRegexParts(rawFind), mod = normalizeRegexModifiers(parts.pattern, r?.flags || parts.flags || "g");
    try { new RegExp(mod.pattern, mod.flags); } catch (err) { add("error", "regexScripts", `正则「${name}」语法无效：${err.message}`, "core"); return; }
    if (isPotentiallyUnsafeRegex(mod.pattern)) add("error", "regexScripts", `正则「${name}」存在潜在灾难性回溯（ReDoS）风险`, "core");
    if (isRphub && VERIFY_EMOJI_RE.test(String(r?.replaceString ?? r?.replacement ?? ""))) add("warning", "regexScripts", `正则「${name}」替换模板包含 Emoji`, "profile");
    if (!r?.disabled && r?.enabled !== false && !r?.promptOnly && firstMes) {
      const before = renderedFirstMes;
      renderedFirstMes = applySafeRegex(renderedFirstMes, r);
      if (renderedFirstMes !== before) appliedCount++;
      if (before.length > 20 && !renderedFirstMes.trim()) add("error", "regexScripts", `正则「${name}」将开场白渲染结果清空（可能丢失 $1）`, "core");
    }
  });
  const unclosedTags = appliedCount > 0 ? detectUnclosedHtmlTags(renderedFirstMes) : [];
  if (unclosedTags.length) add("warning", "regexScripts", `开场白经正则渲染后存在未闭合 HTML 标签：${unclosedTags.map((t) => `<${t}>`).join(", ")}`, "core");

  // O(K) single-pass Daily Chatter False-Positive Smoke Check across 10 generic player lines
  const falsePositiveMap = new Map();
  wiList.forEach((raw, idx) => {
    if (!raw || raw.enabled === false || raw.disabled || raw.constant) return;
    const e = normalizeWorldbookEntry(raw);
    if (e.enabled === false || e.constant || e.scanDepth === 0 || (e.useProbability !== false && e.probability <= 0) || !Array.isArray(e.keys) || !e.keys.length) return;
    const label = e.comment || e.name || `#${idx + 1}`;
    const cs = !!e.caseSensitive;
    for (const line of DAILY_CHATTER_PROBES) {
      const lineLow = line.toLowerCase();
      const matched = e.keys.filter((k) => matchWorldbookKey(k, line, lineLow, e.useRegex, cs, isRphub));
      if (!matched.length) continue;
      if (!isRphub && e.selective && e.keysecondary?.length && !e.keysecondary.some((k) => matchWorldbookKey(k, line, lineLow, e.useRegex, cs, false))) continue;
      if (!falsePositiveMap.has(label)) falsePositiveMap.set(label, new Set());
      matched.forEach((k) => falsePositiveMap.get(label).add(k));
    }
  });
  for (const [entryTitle, badKeys] of falsePositiveMap.entries()) {
    add("warning", "worldInfo", `世界书「${entryTitle}」在普通日常寒暄中被误触发（命中词：${[...badKeys].join("、")}）`, "core");
  }

  const coreChars = ["description", "personality", "scenario", "system_prompt"].reduce((s, k) => s + String(cardData?.[k] || "").length, firstMes.length);
  const approxAlwaysActiveTokens = Math.ceil((coreChars + constantWiChars) * 0.6);
  if ((isRphub || isSt) && approxAlwaysActiveTokens > 1650) {
    add("warning", "budget", `常驻内容约 ${approxAlwaysActiveTokens} tokens 偏重，长聊易挤压记忆，建议把细节移入 at_depth 按需世界书`, "profile");
  }

  // Lighthouse Submission Audit & Security Exfiltration Scan
  const uiList = Array.isArray(cardData?.uiTemplates) ? cardData.uiTemplates : [];
  let effectiveLoreChars = stripBoilerplateProse(cardData?.personality).length + stripBoilerplateProse(firstMes).length;
  let worldbookRegexCount = 0;
  const normalizedWiEntries = wiList.map((raw, index) => ({ raw, entry: normalizeWorldbookEntry(raw), index }));
  for (const { entry } of normalizedWiEntries) {
    if (entry.enabled === false) continue;
    if (entry.useRegex) worldbookRegexCount++;
    const title = String(entry.comment || entry.name || "").trim();
    if (!LIGHTHOUSE_BOILERPLATE_ENTRY_RE.test(title)) {
      effectiveLoreChars += stripBoilerplateProse(entry.content).length;
    }
  }
  const displayRegexCount = rxList.filter((r) => r && !r.disabled && r.enabled !== false && !r.promptOnly).length;
  const uiTemplateBytes = computeDedupedUiTemplateBytes(uiList);
  const isSingleRegexGameCard = wiList.length === 0 && rxList.some((r) => {
    if (!r || r.disabled || r.enabled === false || r.promptOnly) return false;
    return /<!doctype\s+html|<html\b/i.test(String(r.replaceString ?? r.replacement ?? ""));
  });

  if (constantWiChars > 80000) {
    add("error", "worldInfo", `常驻世界书总字数达 ${constantWiChars} 字，超过 80,000 字硬上限 (wb_constant_overload)，极易撑爆上下文并被审核拦截`, "core");
  } else if (constantWiChars > 25000 && (isRphub || isSt)) {
    add("warning", "worldInfo", `常驻世界书总字数达 ${constantWiChars} 字（> 25,000 字偏重），建议将按需设定移入动态世界书 (wb_constant_heavy)`, "profile");
  }
  if (worldbookRegexCount > 400 && (isRphub || isSt)) {
    add("warning", "worldInfo", `启用的世界书正则条目达 ${worldbookRegexCount} 条（> 400 条），存在明显扫描性能开销 (wb_regex_overload)`, "profile");
  }
  if (displayRegexCount > 200 && (isRphub || isSt)) {
    add("warning", "regexScripts", `启用的显示正则脚本达 ${displayRegexCount} 条（> 200 条），可能拖慢前端渲染 (rx_display_overload)`, "profile");
  }
  if (uiTemplateBytes > 500 * 1024 && (isRphub || isSt)) {
    add("warning", "uiTemplates", `UI 模板去重体积达 ${Math.round(uiTemplateBytes / 1024)} KB（> 500 KB），建议精简内联资源 (ui_template_bytes_overload)`, "profile");
  }

  const securitySurfaces = [
    { source: "first_mes", text: firstMes },
    ...rxList.map((r, idx) => ({ source: `regexScripts[${idx}](${r?.scriptName || r?.name || `#${idx + 1}`})`, text: String(r?.replaceString ?? r?.replacement ?? "") })),
    ...uiList.map((u, idx) => ({ source: `uiTemplates[${idx}](${u?.name || `#${idx + 1}`})`, text: [u?.htmlTemplate, u?.html, u?.jsTemplate, u?.js].filter(Boolean).join("\n") })),
  ];
  const securityFindings = [];
  for (const surf of securitySurfaces) {
    if (!surf.text) continue;
    if (LIGHTHOUSE_STORAGE_RE.test(surf.text) && LIGHTHOUSE_EXFIL_NET_RE.test(surf.text)) {
      securityFindings.push({ code: "sec_credential_exfiltration", source: surf.source });
      add("error", "security", `${surf.source} 检测到本地存储/凭据读取与外部网络请求组合，存在高危凭据外传风险 (sec_credential_exfiltration)`, "core");
    }
    if (LIGHTHOUSE_DECODE_EXEC_RE.test(surf.text)) {
      securityFindings.push({ code: "sec_decode_execute", source: surf.source });
      add("error", "security", `${surf.source} 检测到解码后动态执行模式 eval(atob(...))，存在高危代码注入风险 (sec_decode_execute)`, "core");
    }
  }

  // Four-Color Keyword Producer Provenance Audit
  const altGreetingsText = Array.isArray(cardData?.alternate_greetings) ? cardData.alternate_greetings.map((g) => String(g || "")).join("\n") : "";
  const constantWiText = normalizedWiEntries
    .filter(({ entry }) => entry.enabled !== false && entry.constant)
    .map(({ entry }) => String(entry.content || ""))
    .join("\n");
  const uiProducerText = uiList
    .filter((u) => u && u.enabled !== false)
    .map((u) => [u.htmlTemplate, u.html, u.jsTemplate, u.js].filter(Boolean).join("\n"))
    .join("\n");
  const greenCorpus = [firstMes, altGreetingsText, constantWiText, uiProducerText].filter(Boolean).join("\n");
  const greenLower = greenCorpus.toLowerCase();

  const nonConstantEnabled = normalizedWiEntries.filter(({ entry }) => entry.enabled !== false && !entry.constant);
  const yellowCorpusMap = new Map();
  for (const { entry, index } of nonConstantEnabled) {
    const label = entry.comment || entry.name || `#${index + 1}`;
    const content = String(entry.content || "");
    yellowCorpusMap.set(index, { index, label, content, lower: content.toLowerCase() });
  }

  // Substring collision detection across enabled non-constant plain-key entries
  const collisions = [];
  const collisionSeen = new Set();
  const collisionIndices = new Set();
  const plainKeyEntries = nonConstantEnabled
    .filter(({ entry }) => !entry.useRegex && Array.isArray(entry.keys) && entry.keys.length > 0)
    .map(({ entry, index }) => ({
      index,
      label: entry.comment || entry.name || `#${index + 1}`,
      keys: entry.keys.map((k) => String(k || "").trim()).filter((k) => [...k].length >= 2),
    }));
  for (let i = 0; i < plainKeyEntries.length; i++) {
    const a = plainKeyEntries[i];
    for (let j = 0; j < plainKeyEntries.length; j++) {
      if (i === j) continue;
      const b = plainKeyEntries[j];
      for (const k1 of a.keys) {
        const k1Low = k1.toLowerCase();
        for (const k2 of b.keys) {
          const k2Low = k2.toLowerCase();
          if (k2Low !== k1Low && k2Low.includes(k1Low)) {
            const sig = `${a.index}|${k1Low}|${b.index}|${k2Low}`;
            if (!collisionSeen.has(sig)) {
              collisionSeen.add(sig);
              collisions.push({ shortEntry: a.label, shortKey: k1, shadowedEntry: b.label, longKey: k2 });
              collisionIndices.add(a.index);
              collisionIndices.add(b.index);
            }
          }
        }
      }
    }
  }

  const provenanceEntries = [];
  const orphanEntries = [];
  const metaKeyEntries = [];
  const provSummary = { green: 0, yellow: 0, red: 0, orange: 0 };

  for (const { entry, index } of nonConstantEnabled) {
    const label = entry.comment || entry.name || `#${index + 1}`;
    const keys = (Array.isArray(entry.keys) ? entry.keys : []).map((k) => String(k || "").trim()).filter(Boolean);
    const producers = new Set();
    let hasGreenHit = false;
    const yellowProducers = [];
    const metaKeysHit = [];

    for (const k of keys) {
      const kLow = k.toLowerCase();
      const inGreen = entry.useRegex
        ? matchWorldbookKey(k, greenCorpus, greenLower, true, false, true)
        : (greenLower.length > 0 && greenLower.includes(kLow));
      if (inGreen) {
        hasGreenHit = true;
        producers.add("greenCorpus");
      }
      if (!entry.useRegex && LIGHTHOUSE_META_ONLY_KEY_RE.test(k) && !inGreen) {
        metaKeysHit.push(k);
      }
      for (const [otherIdx, other] of yellowCorpusMap.entries()) {
        if (otherIdx === index || !other.content) continue;
        const inOther = entry.useRegex
          ? matchWorldbookKey(k, other.content, other.lower, true, false, true)
          : other.lower.includes(kLow);
        if (inOther) {
          producers.add(other.label);
          if (!yellowProducers.includes(other.label)) yellowProducers.push(other.label);
        }
      }
    }

    if (metaKeysHit.length) {
      metaKeyEntries.push({ index, comment: label, keys: metaKeysHit });
      if (isRphub || isSt) {
        add("warning", "worldInfo", `世界书「${label}」含制卡元术语关键词（${metaKeysHit.join("、")}），玩家与 AI 不会自然说出此类标题词，除非在常驻输出契约中固定写出阶段令牌 (wb_meta_only_key)`, "profile");
      }
    }

    const allSpecificTokens = keys.length > 0 && !entry.useRegex && keys.every((k) => [...k].length >= 4 || /[\[\]【】|｜]/.test(k));
    const hasColloquialShortKey = !entry.useRegex && keys.some((k) => {
      const len = [...k].length;
      return len >= 2 && len <= 3 && !/[\[\]【】|｜]/.test(k) && !LIGHTHOUSE_META_ONLY_KEY_RE.test(k);
    });

    let color = "yellow";
    if (keys.length === 0 || (allSpecificTokens && !hasGreenHit && yellowProducers.length === 0)) {
      color = "red";
      if (keys.length > 0) {
        orphanEntries.push({ index, comment: label, keys });
        if (isRphub || isSt) {
          add("warning", "worldInfo", `世界书「${label}」为孤岛专有词/令牌死词条（${keys.join("、")}），在开场白、常驻条目、UI 模板或其他世界书中均无上游生产者，建议埋入线索或由输出契约写出 (wb_orphan_key_no_producer)`, "profile");
        }
      }
    } else if (metaKeysHit.length > 0 || collisionIndices.has(index)) {
      color = "orange";
    } else if (hasGreenHit || hasColloquialShortKey) {
      color = "green";
    } else if (yellowProducers.length > 0) {
      color = "yellow";
    }

    provSummary[color]++;
    provenanceEntries.push({ index, comment: label, color, keys, producers: [...producers] });
  }

  const coreIssues = issues.filter((i) => i.layer === "core");
  const profileIssues = issues.filter((i) => i.layer === "profile");
  const coreErrorCount = coreIssues.filter((i) => i.severity === "error").length;
  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  const ok = errorCount === 0;
  const shortfallChars = isSingleRegexGameCard ? 0 : Math.max(0, 15000 - effectiveLoreChars);
  const submissionReady = Boolean(ok && (isSingleRegexGameCard || effectiveLoreChars >= 15000) && constantWiChars <= 80000);

  return {
    ok, profile: activeProfile, errorCount, warningCount,
    coreErrorCount, profileIssueCount: profileIssues.length,
    issues, coreIssues, profileIssues, unclosedTags, deadEntryCount,
    triggerAudit: {
      falsePositiveCount: falsePositiveMap.size,
      falsePositiveEntries: [...falsePositiveMap.entries()].map(([title, ks]) => ({ title, keys: [...ks] })),
      singleCharKeys,
      genericCollisionKeys,
    },
    slopAudit: { count: slopHits.length, hits: slopHits },
    regexPreview: { scriptCount: rxList.length, appliedCount, inputLen: firstMes.length, outputLen: renderedFirstMes.length, unchanged: renderedFirstMes === firstMes },
    budget: { coreChars, constantWiChars, dynamicWiChars, alwaysActiveChars: coreChars + constantWiChars, approxAlwaysActiveTokens },
    lighthouseAudit: {
      effectiveLoreChars,
      constantChars: constantWiChars,
      worldbookRegexCount,
      displayRegexCount,
      uiTemplateBytes,
      isSingleRegexGameCard,
      submissionReady,
      shortfallChars,
      securityFindings,
    },
    keywordProvenance: {
      entries: provenanceEntries,
      summary: provSummary,
      collisions,
      orphanEntries,
      metaKeyEntries,
    },
  };
}

export function computeCardPatchDeltaCheck(prevCardData = {}, nextCardData = {}, { profile = "rphub" } = {}) {
  const before = verifyCardDomain(prevCardData, { profile });
  const after = verifyCardDomain(nextCardData, { profile });
  const prevKeys = new Set(before.issues.map((i) => `${i.layer}|${i.severity}|${i.area}|${i.message}`));
  const afterKeys = new Set(after.issues.map((i) => `${i.layer}|${i.severity}|${i.area}|${i.message}`));
  const newIssues = after.issues.filter((i) => !prevKeys.has(`${i.layer}|${i.severity}|${i.area}|${i.message}`));
  const newCoreErrors = newIssues.filter((i) => i.layer === "core" && i.severity === "error");
  const newProfileIssues = newIssues.filter((i) => i.layer === "profile");
  const resolvedCount = before.issues.filter((i) => !afterKeys.has(`${i.layer}|${i.severity}|${i.area}|${i.message}`)).length;
  const alwaysActiveTokensDelta = (after.budget.approxAlwaysActiveTokens || 0) - (before.budget.approxAlwaysActiveTokens || 0);
  const deadEntryDelta = (after.deadEntryCount || 0) - (before.deadEntryCount || 0);
  const wipedOut = after.regexPreview.inputLen > 12 && after.regexPreview.outputLen === 0;
  return {
    profile: after.profile,
    ok: newCoreErrors.length === 0 && !wipedOut && after.unclosedTags.length === 0,
    newCoreErrors,
    newProfileIssues,
    resolvedCount,
    alwaysActiveTokensDelta,
    approxAlwaysActiveTokens: after.budget.approxAlwaysActiveTokens,
    deadEntryDelta,
    unclosedTags: after.unclosedTags,
    wipedOut,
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
    if (!r || r.disabled || r.enabled === false || r.promptOnly || !(r.findRegex || r.regex)) return;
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
  const activeProfile = VERIFY_PROFILES.includes(opts?.profile) ? opts.profile : "rphub";
  const isRphub = activeProfile === "rphub";
  const sim = simulateCardWorldbook(cardData, sampleText, { ...opts, profile: activeProfile });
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
      const dynamicSlot = isAtDepth || pos === "user_top" || pos === "assistant_top";
      pushBlock(`worldInfo:${pos}`, `世界书[${h.index}] ${h.comment}`, e?.content, {
        isStatic: !dynamicSlot && h.reason === "constant",
        depth: isAtDepth ? (e?.depth ?? 4) : null,
        matchedKeys: h.matchedKeys,
      });
    }
  };

  pushBlock("system_prompt", "系统提示词", cardData?.system_prompt);
  pushHits("system_top");
  pushHits("global_note");
  pushHits("before_char");
  if (isRphub) {
    const charName = String(cardData?.name || "").trim();
    const persText = String(cardData?.personality || "");
    if (persText) {
      pushBlock("personality", "人设 (name + personality)", charName ? `Name: ${charName}\nPersonality: ${persText}` : persText);
    }
  } else {
    pushBlock("description", "引言 (description)", cardData?.description);
    pushBlock("personality", "人设 (personality)", cardData?.personality);
    pushBlock("scenario", "场景 (scenario)", cardData?.scenario);
  }
  pushHits("after_char");
  pushBlock("first_mes", "开场白 (first_mes)", cardData?.first_mes);
  pushHits("at_depth", true);
  pushHits("user_top");
  pushHits("assistant_top");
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
