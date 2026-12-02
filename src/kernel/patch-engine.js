import { mergePreserveRegexScript, normalizeRegexScript } from "./compat/regex.js";
import { normalizeUiTemplate } from "./compat/ui-template.js";
import { normalizeWorldbookEntry } from "./compat/worldbook.js";

const UNSAFE_DIFF_FIELDS = new Set(["__proto__", "constructor", "prototype"]);

export const TARGET_FIELDS = ["name", "description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions"];
export const FIELD_LABELS = {
  name: "角色卡名称",
  description: "简短描述",
  personality: "设定",
  scenario: "场景",
  first_mes: "开场白",
  mes_example: "对话范例",
  creator_notes: "作者注释",
  system_prompt: "系统提示",
  post_history_instructions: "后续指令",
  worldInfo: "世界书",
  regexScripts: "正则脚本",
  uiTemplates: "UI模板",
};

export function stripFence(value) {
  return String(value || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

/**
 * String-aware balanced JSON scanner that extracts the first valid JSON object or array
 * from prose even when stray braces/brackets appear before or after the JSON payload.
 */
export function extractBalancedJson(text) {
  const src = String(text || "");
  for (let start = 0; start < src.length; start += 1) {
    const ch = src[start];
    if (ch !== "{" && ch !== "[") continue;
    const stack = [ch === "{" ? "}" : "]"];
    let inStr = false;
    let escaped = false;
    for (let i = start + 1; i < src.length; i += 1) {
      const c = src[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") stack.push("}");
      else if (c === "[") stack.push("]");
      else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] !== c) break;
        stack.pop();
        if (stack.length === 0) {
          const candidate = src.slice(start, i + 1);
          try {
            return { ok: true, value: JSON.parse(candidate) };
          } catch {
            break;
          }
        }
      }
    }
  }
  return { ok: false, value: null };
}

export function fixAndParse(value) {
  const text = stripFence(value);
  try {
    return JSON.parse(text);
  } catch (_error) {
    const balanced = extractBalancedJson(text);
    if (balanced.ok) return balanced.value;
    const startObject = text.indexOf("{");
    const endObject = text.lastIndexOf("}");
    const startArray = text.indexOf("[");
    const endArray = text.lastIndexOf("]");
    const tryOrder = (startArray >= 0 && (startObject < 0 || startArray < startObject))
      ? [[startArray, endArray], [startObject, endObject]]
      : [[startObject, endObject], [startArray, endArray]];
    for (const [s, e] of tryOrder) {
      if (s >= 0 && e > s) {
        try { return JSON.parse(text.slice(s, e + 1)); } catch {}
      }
    }
    throw _error;
  }
}

export function replaceFirst(haystack, find, replacement) {
  const source = String(haystack || "");
  const needle = String(find || "");
  if (!needle) return { ok: false, value: source };
  const index = source.indexOf(needle);
  if (index < 0) return { ok: false, value: source };
  return { ok: true, value: source.slice(0, index) + String(replacement || "") + source.slice(index + needle.length) };
}

export function flexMatch(needle, haystack) {
  if (!needle || !haystack) return { ok: false, matched: needle };
  if (haystack.indexOf(needle) >= 0) return { ok: true, matched: needle };
  const rawLines = haystack.split("\n");

  // 1. Trailing-whitespace tolerant match with exact column preservation (never expands to swallow line prefix!)
  const trimNeedle = needle.split("\n").map((line) => line.trimEnd()).join("\n");
  const trimHaystack = rawLines.map((line) => line.trimEnd()).join("\n");
  if (trimNeedle && trimHaystack.indexOf(trimNeedle) >= 0) {
    const idx = trimHaystack.indexOf(trimNeedle);
    const prefix = trimHaystack.slice(0, idx);
    const lastNl = prefix.lastIndexOf("\n");
    const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1;
    const startCol = lastNl < 0 ? idx : idx - lastNl - 1;
    const needleLines = trimNeedle.split("\n");
    if (needleLines.length === 1) {
      const origLine = rawLines[lineBase] || "";
      const candidate = origLine.slice(startCol, startCol + trimNeedle.length);
      if (candidate && haystack.indexOf(candidate) >= 0) return { ok: true, matched: candidate };
    } else {
      const endLineIdx = lineBase + needleLines.length - 1;
      const lastNeedleLen = needleLines[needleLines.length - 1].length;
      const sliced = rawLines.slice(lineBase, endLineIdx + 1);
      sliced[0] = (sliced[0] || "").slice(startCol);
      sliced[sliced.length - 1] = (sliced[sliced.length - 1] || "").slice(0, lastNeedleLen);
      const candidate = sliced.join("\n");
      if (candidate && haystack.indexOf(candidate) >= 0) return { ok: true, matched: candidate };
    }
  }

  // 2. Leading-indent tolerant match (scans all occurrences for full-line boundary alignment)
  const stripNeedle = needle.split("\n").map((line) => line.replace(/^\s+/, "")).join("\n");
  const stripHaystack = rawLines.map((line) => line.replace(/^\s+/, "")).join("\n");
  if (stripNeedle.length > 8) {
    const lineCount = stripNeedle.split("\n").length;
    let searchFrom = 0;
    while (searchFrom <= stripHaystack.length - stripNeedle.length) {
      const idx = stripHaystack.indexOf(stripNeedle, searchFrom);
      if (idx < 0) break;
      const endIdx = idx + stripNeedle.length;
      const atLineStart = idx === 0 || stripHaystack[idx - 1] === "\n";
      const atLineEnd = endIdx === stripHaystack.length || stripHaystack[endIdx] === "\n";
      if (atLineStart && atLineEnd) {
        const lineBase = stripHaystack.slice(0, idx).split("\n").length - 1;
        const candidate = rawLines.slice(lineBase, lineBase + lineCount).join("\n");
        if (candidate && haystack.indexOf(candidate) >= 0) return { ok: true, matched: candidate };
      }
      searchFrom = idx + 1;
    }
  }
  return { ok: false, matched: needle };
}

export function processFieldDiffs(text, character = {}, diffSelection = { on: false, fields: {} }) {
  const diffs = [];
  const hasSelection = !!diffSelection.on;
  const fieldRegex = /<<<FIELD\s+(\w+)>>>\s*\n([\s\S]*?)<<<END_FIELD>>>/g;
  let match;
  while ((match = fieldRegex.exec(String(text || ""))) !== null) {
    const fieldLower = match[1].trim().toLowerCase();
    const field = TARGET_FIELDS.find((candidate) => candidate.toLowerCase() === fieldLower);
    if (!field) continue;
    if (hasSelection && diffSelection.fields && !diffSelection.fields[field]) continue;
    const oldValue = character[field] || "";
    const newValue = String(match[2] || "").replace(/^\n+/, "").replace(/\n+$/, "");
    if (oldValue === newValue) continue;
    diffs.push({ field, fieldName: FIELD_LABELS[field] || field, find: oldValue, replace: newValue, original: oldValue, modified: newValue, selected: true, isJson: false, isFieldLevel: true });
  }
  return diffs;
}

export function applyDiffsToCharacter(character = {}, pendingDiffs = []) {
  const next = JSON.parse(JSON.stringify(character || {}));
  let count = 0;
  pendingDiffs.forEach((diff) => {
    if (!diff || !diff.selected) return;
    if (!diff.field || UNSAFE_DIFF_FIELDS.has(String(diff.field))) return;
    try {
      if (diff.isFieldLevel) {
        if (diff.field === "worldInfo" && diff.itemIndex != null) {
          const parsed = fixAndParse(diff.replace);
          if (Array.isArray(next.worldInfo) && diff.itemIndex >= 0 && diff.itemIndex < next.worldInfo.length) {
            next.worldInfo[diff.itemIndex] = normalizeWorldbookEntry({ ...next.worldInfo[diff.itemIndex], ...parsed });
            count += 1;
          }
        } else if (diff.field === "regexScripts" && diff.itemIndex != null) {
          const parsed = fixAndParse(diff.replace);
          if (Array.isArray(next.regexScripts) && diff.itemIndex >= 0 && diff.itemIndex < next.regexScripts.length) {
            next.regexScripts[diff.itemIndex] = mergePreserveRegexScript(next.regexScripts[diff.itemIndex], parsed);
            count += 1;
          }
        } else if (diff.field === "uiTemplates" && diff.itemIndex != null) {
          const parsed = fixAndParse(diff.replace);
          if (Array.isArray(next.uiTemplates) && diff.itemIndex >= 0 && diff.itemIndex < next.uiTemplates.length) {
            next.uiTemplates[diff.itemIndex] = normalizeUiTemplate(parsed);
            count += 1;
          }
        } else if (TARGET_FIELDS.includes(diff.field)) {
          next[diff.field] = diff.replace;
          count += 1;
        }
        return;
      }
      if (diff.isJson) {
        const current = JSON.stringify(next[diff.field], null, 2);
        const replaced = replaceFirst(current, diff.find, diff.replace);
        if (!replaced.ok) return;
        const parsed = fixAndParse(replaced.value);
        if (diff.field === "worldInfo" && Array.isArray(parsed)) next.worldInfo = parsed.map(normalizeWorldbookEntry);
        else if (diff.field === "regexScripts" && Array.isArray(parsed)) next.regexScripts = parsed.map(normalizeRegexScript);
        else if (diff.field === "uiTemplates" && Array.isArray(parsed)) next.uiTemplates = parsed.map((template) => normalizeUiTemplate(template));
        else return;
        count += 1;
      } else if (TARGET_FIELDS.includes(diff.field)) {
        const replaced = replaceFirst(next[diff.field] || "", diff.find, diff.replace);
        if (replaced.ok) {
          next[diff.field] = replaced.value;
          count += 1;
        }
      }
    } catch {}
  });

  return { character: next, count };
}

const FIND_REPLACE_FIELDS = [
  "description", "personality", "scenario", "first_mes",
  "mes_example", "creator_notes", "system_prompt", "post_history_instructions", "name"
];

export function parseFindReplaceDiffs(rawText, cardData = {}) {
  const text = String(rawText || "");
  const re = /<{5,9}\s*FIND\s*\r?\n([\s\S]*?)\r?\n<{5,9}\s*END\s*\r?\n([\s\S]*?)\r?\n<{5,9}\s*REPLACE/g;
  const ops = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const findStr = m[1].replace(/^###\s+[^\n]+\n/, "");
    const repStr = m[2];
    let targetField = "description";
    for (const f of FIND_REPLACE_FIELDS) {
      const val = String(cardData[f] || "");
      if (val && flexMatch(findStr, val).ok) {
        targetField = f;
        break;
      }
    }
    ops.push({ op: "replace_text", field: targetField, find: findStr, replace: repStr });
  }
  return ops;
}


export function diffTokens(text) {
  return String(text || "").match(/[A-Za-z0-9_]+|\s+|[^]/gu) || [];
}

export function diffText(from, to) {
  const a = diffTokens(from);
  const b = diffTokens(to);
  let head = 0;
  let tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const ops = [];
  if (x.length * y.length <= 4e6) {
    const width = y.length + 1;
    const lcs = new Uint16Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        lcs[i * width + j] = x[i] === y[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { ops.push(["same", x[i]]); i++; j++; }
      else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) ops.push(["del", x[i++]]);
      else ops.push(["add", y[j++]]);
    }
    while (i < x.length) ops.push(["del", x[i++]]);
    while (j < y.length) ops.push(["add", y[j++]]);
  } else {
    x.forEach((t) => ops.push(["del", t]));
    y.forEach((t) => ops.push(["add", t]));
  }
  const runs = [];
  ops.forEach(([type, token]) => {
    const last = runs[runs.length - 1];
    if (last?.type === type) last.text += token;
    else runs.push({ type, text: token });
  });
  const parts = [{ type: "same", text: a.slice(0, head).join("") }];
  let removed = "", added = "";
  runs.forEach((run) => {
    const stranded = run.type === "same" && run.text.length <= 2;
    if (run.type === "del" || stranded) removed += run.text;
    if (run.type === "add" || stranded) added += run.text;
    if (run.type === "same" && !stranded) {
      parts.push({ type: "del", text: removed }, { type: "add", text: added }, run);
      removed = added = "";
    }
  });
  parts.push({ type: "del", text: removed }, { type: "add", text: added }, { type: "same", text: b.slice(b.length - tail).join("") });
  return parts.filter((p) => p.text);
}

export function compactDiffParts(parts, contextChars = 60) {
  return (parts || []).flatMap((part, index) => {
    if (part.type !== "same" || part.text.length <= contextChars * 2) return [part];
    const head = index > 0 ? part.text.slice(0, contextChars) : "";
    const tail = index < parts.length - 1 ? part.text.slice(-contextChars) : "";
    return [{ type: "same", text: head }, { type: "gap", text: "……" }, { type: "same", text: tail }].filter((it) => it.text);
  });
}
