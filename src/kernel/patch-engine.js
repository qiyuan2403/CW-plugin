import { mergePreserveRegexScript, normalizeRegexScript } from "./compat/regex.js";
import { normalizeUiTemplate } from "./compat/ui-template.js";
import { normalizeWorldbookEntry } from "./compat/worldbook.js";

const UNSAFE_DIFF_FIELDS = new Set(["__proto__", "constructor", "prototype"]);
const FIND_REPLACE_FIELDS = ["description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions", "name"];

export const TARGET_FIELDS = ["name", "description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions"];
export const FIELD_LABELS = {
  name: "角色卡名称", description: "简短描述", personality: "设定", scenario: "场景",
  first_mes: "开场白", mes_example: "对话范例", creator_notes: "作者注释",
  system_prompt: "系统提示", post_history_instructions: "后续指令",
  worldInfo: "世界书", regexScripts: "正则脚本", uiTemplates: "UI模板",
};

export const stripFence = (v) => String(v || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

export function extractBalancedJson(text) {
  const src = String(text || "");
  for (let start = 0; start < src.length; start++) {
    const ch = src[start];
    if (ch !== "{" && ch !== "[") continue;
    const stack = [ch === "{" ? "}" : "]"];
    let inStr = false, escaped = false;
    for (let i = start + 1; i < src.length; i++) {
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
        if (!stack.length) {
          try { return { ok: true, value: JSON.parse(src.slice(start, i + 1)) }; } catch { break; }
        }
      }
    }
  }
  return { ok: false, value: null };
}

export function fixAndParse(value) {
  const text = stripFence(value);
  try { return JSON.parse(text); } catch (err) {
    const balanced = extractBalancedJson(text);
    if (balanced.ok) return balanced.value;
    const so = text.indexOf("{"), eo = text.lastIndexOf("}"), sa = text.indexOf("["), ea = text.lastIndexOf("]");
    const order = sa >= 0 && (so < 0 || sa < so) ? [[sa, ea], [so, eo]] : [[so, eo], [sa, ea]];
    for (const [s, e] of order) {
      if (s >= 0 && e > s) { try { return JSON.parse(text.slice(s, e + 1)); } catch {} }
    }
    throw err;
  }
}

export function replaceFirst(haystack, find, replacement) {
  const src = String(haystack || ""), needle = String(find || "");
  const idx = needle ? src.indexOf(needle) : -1;
  return idx < 0 ? { ok: false, value: src } : { ok: true, value: src.slice(0, idx) + String(replacement ?? "") + src.slice(idx + needle.length) };
}

export function flexMatch(needle, haystack) {
  if (!needle || !haystack) return { ok: false, matched: needle };
  if (haystack.includes(needle)) return { ok: true, matched: needle };
  const rawLines = haystack.split("\n");

  const trimNeedle = needle.split("\n").map((l) => l.trimEnd()).join("\n");
  const trimHay = rawLines.map((l) => l.trimEnd()).join("\n");
  if (trimNeedle && trimHay.includes(trimNeedle)) {
    const idx = trimHay.indexOf(trimNeedle), prefix = trimHay.slice(0, idx), lastNl = prefix.lastIndexOf("\n");
    const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1;
    const startCol = lastNl < 0 ? idx : idx - lastNl - 1;
    const nLines = trimNeedle.split("\n");
    const candidate = nLines.length === 1
      ? (rawLines[lineBase] || "").slice(startCol, startCol + trimNeedle.length)
      : (() => {
          const s = rawLines.slice(lineBase, lineBase + nLines.length);
          s[0] = (s[0] || "").slice(startCol);
          s[s.length - 1] = (s[s.length - 1] || "").slice(0, nLines[nLines.length - 1].length);
          return s.join("\n");
        })();
    if (candidate && haystack.includes(candidate)) return { ok: true, matched: candidate };
  }

  const stripNeedle = needle.split("\n").map((l) => l.replace(/^\s+/, "")).join("\n");
  const stripHay = rawLines.map((l) => l.replace(/^\s+/, "")).join("\n");
  if (stripNeedle.length > 8) {
    const lineCount = stripNeedle.split("\n").length;
    for (let from = 0; from <= stripHay.length - stripNeedle.length;) {
      const idx = stripHay.indexOf(stripNeedle, from);
      if (idx < 0) break;
      const end = idx + stripNeedle.length;
      if ((idx === 0 || stripHay[idx - 1] === "\n") && (end === stripHay.length || stripHay[end] === "\n")) {
        const lineBase = stripHay.slice(0, idx).split("\n").length - 1;
        const candidate = rawLines.slice(lineBase, lineBase + lineCount).join("\n");
        if (candidate && haystack.includes(candidate)) return { ok: true, matched: candidate };
      }
      from = idx + 1;
    }
  }
  return { ok: false, matched: needle };
}

export function processFieldDiffs(text, character = {}, diffSelection = { on: false, fields: {} }) {
  const diffs = [], re = /<<<FIELD\s+(\w+)>>>\s*\n([\s\S]*?)<<<END_FIELD>>>/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const field = TARGET_FIELDS.find((c) => c.toLowerCase() === m[1].trim().toLowerCase());
    if (!field || (diffSelection.on && diffSelection.fields && !diffSelection.fields[field])) continue;
    const oldVal = character[field] || "", newVal = String(m[2] || "").replace(/^\n+/, "").replace(/\n+$/, "");
    if (oldVal !== newVal) {
      diffs.push({ field, fieldName: FIELD_LABELS[field] || field, find: oldVal, replace: newVal, original: oldVal, modified: newVal, selected: true, isJson: false, isFieldLevel: true });
    }
  }
  return diffs;
}

export function applyDiffsToCharacter(character = {}, pendingDiffs = []) {
  const next = JSON.parse(JSON.stringify(character || {}));
  let count = 0;
  const failed = [];
  for (const diff of pendingDiffs) {
    if (!diff?.selected || !diff.field || UNSAFE_DIFF_FIELDS.has(String(diff.field))) continue;
    try {
      if (diff.isFieldLevel) {
        if (Number.isInteger(diff.itemIndex) && Array.isArray(next[diff.field]) && diff.itemIndex >= 0 && diff.itemIndex < next[diff.field].length) {
          const parsed = fixAndParse(diff.replace);
          if (diff.field === "worldInfo") next.worldInfo[diff.itemIndex] = normalizeWorldbookEntry({ ...next.worldInfo[diff.itemIndex], ...parsed });
          else if (diff.field === "regexScripts") next.regexScripts[diff.itemIndex] = mergePreserveRegexScript(next.regexScripts[diff.itemIndex], parsed);
          else if (diff.field === "uiTemplates") next.uiTemplates[diff.itemIndex] = normalizeUiTemplate({ ...next.uiTemplates[diff.itemIndex], ...parsed });
          else { failed.push({ field: diff.field, reason: "UNSUPPORTED_FIELD" }); continue; }
          count++;
        } else if (TARGET_FIELDS.includes(diff.field)) {
          next[diff.field] = diff.replace;
          count++;
        } else {
          failed.push({ field: diff.field, reason: "INVALID_TARGET" });
        }
      } else if (diff.isJson) {
        const serialized = JSON.stringify(next[diff.field], null, 2);
        const match = flexMatch(diff.find, serialized);
        if (!match.ok) { failed.push({ field: diff.field, reason: "MATCH_NOT_FOUND", find: diff.find }); continue; }
        const replaced = replaceFirst(serialized, match.matched, diff.replace);
        if (!replaced.ok) { failed.push({ field: diff.field, reason: "REPLACE_FAILED", find: diff.find }); continue; }
        const parsed = fixAndParse(replaced.value);
        if (!Array.isArray(parsed)) { failed.push({ field: diff.field, reason: "INVALID_JSON_ARRAY", find: diff.find }); continue; }
        if (diff.field === "worldInfo") next.worldInfo = parsed.map(normalizeWorldbookEntry);
        else if (diff.field === "regexScripts") next.regexScripts = parsed.map(normalizeRegexScript);
        else if (diff.field === "uiTemplates") next.uiTemplates = parsed.map((t) => normalizeUiTemplate(t));
        else { failed.push({ field: diff.field, reason: "UNSUPPORTED_FIELD" }); continue; }
        count++;
      } else if (TARGET_FIELDS.includes(diff.field)) {
        const curVal = String(next[diff.field] || "");
        const match = flexMatch(diff.find, curVal);
        if (!match.ok) { failed.push({ field: diff.field, reason: "MATCH_NOT_FOUND", find: diff.find }); continue; }
        const replaced = replaceFirst(curVal, match.matched, diff.replace);
        if (replaced.ok) { next[diff.field] = replaced.value; count++; }
        else failed.push({ field: diff.field, reason: "REPLACE_FAILED", find: diff.find });
      } else {
        failed.push({ field: diff.field, reason: "UNSUPPORTED_FIELD" });
      }
    } catch (err) {
      failed.push({ field: diff.field, reason: "ERROR", error: err?.message || String(err) });
    }
  }
  return { character: next, count, failed };
}

export function parseFindReplaceDiffs(rawText, cardData = {}) {
  const re = /<{5,9}\s*FIND\s*\r?\n([\s\S]*?)\r?\n<{5,9}\s*END\s*\r?\n([\s\S]*?)(?:\r?\n)?<{5,9}\s*REPLACE/g;
  const ops = [];
  let m;
  while ((m = re.exec(String(rawText || ""))) !== null) {
    const hdrMatch = m[1].match(/^###\s+([A-Za-z0-9_]+)\s*\r?\n/);
    const explicitField = hdrMatch && FIND_REPLACE_FIELDS.find((f) => f.toLowerCase() === hdrMatch[1].toLowerCase());
    const findStr = explicitField ? m[1].slice(hdrMatch[0].length) : m[1];
    const targetField = explicitField || FIND_REPLACE_FIELDS.find((f) => cardData[f] && flexMatch(findStr, String(cardData[f])).ok) || "description";
    ops.push({ op: "replace_text", field: targetField, find: findStr, replace: m[2] });
  }
  return ops;
}

export const diffTokens = (text) => String(text || "").match(/[A-Za-z0-9_]+|\s+|[^]/gu) || [];

export function diffText(from, to) {
  const a = diffTokens(from), b = diffTokens(to);
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail), ops = [];
  const N = x.length, M = y.length, max = N + M;
  if (N === 0) {
    for (const t of y) ops.push(["add", t]);
  } else if (M === 0) {
    for (const t of x) ops.push(["del", t]);
  } else {
    const maxD = Math.min(max, 4096);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;
    for (let d = 0; d <= maxD; d++) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let px = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1;
        let py = px - k;
        while (px < N && py < M && x[px] === y[py]) { px++; py++; }
        v[offset + k] = px;
        if (px >= N && py >= M) { foundD = d; break; }
      }
      if (foundD >= 0) break;
    }
    if (foundD >= 0) {
      let px = N, py = M;
      const rev = [];
      for (let d = foundD; d > 0; d--) {
        const prevV = trace[d], k = px - py;
        const prevK = (k === -d || (k !== d && prevV[d + k - 1] < prevV[d + k + 1])) ? k + 1 : k - 1;
        const prevX = prevV[d + prevK], prevY = prevX - prevK;
        while (px > prevX && py > prevY) { rev.push(["same", x[px - 1]]); px--; py--; }
        if (px === prevX) { rev.push(["add", y[py - 1]]); py--; }
        else { rev.push(["del", x[px - 1]]); px--; }
      }
      while (px > 0 && py > 0) { rev.push(["same", x[px - 1]]); px--; py--; }
      for (let i = rev.length - 1; i >= 0; i--) ops.push(rev[i]);
    } else {
      x.forEach((t) => ops.push(["del", t]));
      y.forEach((t) => ops.push(["add", t]));
    }
  }
  const runs = [];
  for (const [type, token] of ops) {
    const last = runs[runs.length - 1];
    if (last?.type === type) last.text += token;
    else runs.push({ type, text: token });
  }
  const parts = [{ type: "same", text: a.slice(0, head).join("") }];
  let removed = "", added = "";
  for (const run of runs) {
    const stranded = run.type === "same" && run.text.length <= 2;
    if (run.type === "del" || stranded) removed += run.text;
    if (run.type === "add" || stranded) added += run.text;
    if (run.type === "same" && !stranded) { parts.push({ type: "del", text: removed }, { type: "add", text: added }, run); removed = added = ""; }
  }
  parts.push({ type: "del", text: removed }, { type: "add", text: added }, { type: "same", text: b.slice(b.length - tail).join("") });
  return parts.filter((p) => p.text);
}

export function compactDiffParts(parts, contextChars = 60) {
  return (parts || []).flatMap((part, i) => {
    if (part.type !== "same" || part.text.length <= contextChars * 2) return [part];
    return [
      { type: "same", text: i > 0 ? part.text.slice(0, contextChars) : "" },
      { type: "gap", text: "……" },
      { type: "same", text: i < parts.length - 1 ? part.text.slice(-contextChars) : "" },
    ].filter((it) => it.text);
  });
}
