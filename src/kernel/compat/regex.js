import { toBool, toNumber } from "./worldbook.js";

const hasOwnProp = (v, k) => Object.prototype.hasOwnProperty.call(v || {}, k);
const copyIfMissing = (dst, src, k) => { if (!hasOwnProp(dst, k) && hasOwnProp(src, k)) dst[k] = src[k]; };
const PROTECTED_CONTENT_RE = /(<!DOCTYPE html>[\s\S]*?<\/html>|<html\b[^>]*>[\s\S]*?<\/html>|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<ui_template_updates\b[^>]*>[\s\S]*?(?:<\/ui_template_updates>|$)|<(?:think|thinking|cot|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|thinking|cot|reasoning)>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?(?:```|$)|`[^`\r\n]+`|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>)/gi;
const EXACT_PROTECTED_RE = new RegExp("^" + PROTECTED_CONTENT_RE.source + "$", "i");

export function normalizeRegexPlacement(value, fallback = [2]) {
  const raw = Array.isArray(value) ? value : (value != null && value !== "" ? [value] : []);
  const filtered = [...new Set(raw.map((x) => toNumber(x, NaN)).filter((n) => n === 1 || n === 2))];
  return filtered.length ? filtered : fallback;
}

export function getRegexParts(findRegex) {
  const text = String(findRegex || "").trim();
  const lastSlash = text.startsWith("/") ? text.lastIndexOf("/") : -1;
  const flags = lastSlash > 0 ? text.slice(lastSlash + 1) : "";
  return lastSlash > 0 && /^[gimsuy]*$/.test(flags) ? { pattern: text.slice(1, lastSlash), flags } : { pattern: String(findRegex || ""), flags: "" };
}

export function normalizeRegexScript(s = {}) {
  const rawFind = s.findRegex ?? s.find_regex ?? s.regex ?? "";
  const flags = s.flags ?? s.regexFlags;
  const findRegex = flags && rawFind && String(rawFind).trim()[0] !== "/" ? `/${rawFind}/${flags}` : String(rawFind || "");
  const disabled = s.disabled !== undefined ? s.disabled : s.enabled !== undefined ? !toBool(s.enabled, true) : false;
  const replacementSource = s.rawReplacement != null ? "rawReplacement" : s.replacement != null ? "replacement" : s.replaceString != null ? "replaceString" : s.replace_string != null ? "replace_string" : "";
  const rawReplacement = s.rawReplacement ?? s.replacement ?? s.replaceString ?? s.replace_string ?? "";
  const replaceString = s.replaceString ?? s.replace_string ?? rawReplacement;
  const markdownOnly = toBool(s.markdownOnly ?? s.markdown_only);
  const minD = s.minDepth ?? s.min_depth, maxD = s.maxDepth ?? s.max_depth;
  return {
    scriptName: s.scriptName || s.script_name || s.name || "Script",
    findRegex, regex: s.regex || "", flags: flags || "", replaceString, rawReplacement, replacementSource,
    placement: normalizeRegexPlacement(s.placement, [2]),
    disabled: toBool(disabled), markdownOnly, promptOnly: markdownOnly ? false : toBool(s.promptOnly ?? s.prompt_only),
    runOnEdit: toBool(s.runOnEdit ?? s.run_on_edit, false),
    minDepth: minD == null ? null : toNumber(minD, null), maxDepth: maxD == null ? null : toNumber(maxD, null),
    id: s.id || "", scope: s.scope || "character",
    ...(Array.isArray(s.trimStrings) ? { trimStrings: s.trimStrings.map(String) } : {}),
    ...(s.substituteRegex !== undefined || s.substitute_regex !== undefined ? { substituteRegex: s.substituteRegex ?? s.substitute_regex } : {}),
  };
}

export function exportRegexScript(script) {
  const n = normalizeRegexScript(script), parts = getRegexParts(n.findRegex || "");
  const hasLiteral = /^\/[\s\S]*\/([gimsuy]*)$/.test(String(n.findRegex || "").trim());
  const rep = n.replaceString ?? n.rawReplacement ?? "";
  return {
    id: n.id, name: n.scriptName, scriptName: n.scriptName,
    regex: parts.pattern || n.regex || n.findRegex || "", flags: hasLiteral ? parts.flags : (n.flags || "g"),
    findRegex: n.findRegex || "", replacement: rep, replaceString: rep,
    placement: n.placement, enabled: !n.disabled, markdownOnly: !!n.markdownOnly, promptOnly: !!n.promptOnly,
    runOnEdit: !!n.runOnEdit, minDepth: n.minDepth, maxDepth: n.maxDepth, scope: n.scope || "character", disabled: !!n.disabled,
    ...(Array.isArray(n.trimStrings) ? { trimStrings: n.trimStrings.slice() } : {}),
    ...(n.substituteRegex !== undefined ? { substituteRegex: n.substituteRegex } : {}),
  };
}

export function mergePreserveRegexScript(oldScript = {}, newScript = {}) {
  const merged = { ...oldScript, ...newScript };
  if (hasOwnProp(newScript, "enabled") && !hasOwnProp(newScript, "disabled")) merged.disabled = !toBool(newScript.enabled, true);
  if (hasOwnProp(newScript, "findRegex") && !hasOwnProp(newScript, "flags") && !hasOwnProp(newScript, "regexFlags")) {
    const trimmed = String(newScript.findRegex || "").trim();
    if (/^\/[\s\S]*\/([gimsuy]*)$/.test(trimmed)) merged.flags = getRegexParts(trimmed).flags;
  }
  const hasRaw = hasOwnProp(newScript, "rawReplacement") || hasOwnProp(newScript, "replacement");
  const hasEdit = hasOwnProp(newScript, "replaceString") || hasOwnProp(newScript, "replace_string");
  if (hasRaw && !hasEdit) merged.replaceString = newScript.rawReplacement ?? newScript.replacement;
  for (const k of ["id", "scope", "enabled", "disabled", "markdownOnly", "promptOnly", "runOnEdit", "minDepth", "maxDepth", "placement", "flags", "replacementSource"]) copyIfMissing(merged, oldScript, k);
  for (const [c, s] of [["markdownOnly", "markdown_only"], ["promptOnly", "prompt_only"], ["runOnEdit", "run_on_edit"], ["minDepth", "min_depth"], ["maxDepth", "max_depth"]]) {
    if (!hasOwnProp(newScript, c) && !hasOwnProp(newScript, s)) copyIfMissing(merged, oldScript, c);
  }
  if (!hasRaw && !hasEdit) {
    ["rawReplacement", "replaceString", "replacementSource"].forEach((k) => copyIfMissing(merged, oldScript, k));
  } else if (!hasRaw && hasEdit) {
    merged.rawReplacement = newScript.replaceString ?? newScript.replace_string;
    merged.replacementSource = "replaceString";
  }
  return normalizeRegexScript(merged);
}

export function isDowngradedRphubRegex(s) {
  if (!s) return false;
  const rep = String(s.rawReplacement ?? s.replacement ?? ""), repStr = String(s.replaceString ?? s.replace_string ?? "");
  if (!rep || !repStr || rep.length >= repStr.length || repStr.length <= 1000) return false;
  return !!(s.id || s.scope || s.scriptName || s.name || s.runOnEdit !== undefined || s.substituteRegex !== undefined)
    && /(<!DOCTYPE|<html|<style|style=|\$\d)/i.test(rep + repStr);
}

export function findDowngradedRphubRegexScripts(character) {
  return (Array.isArray(character?.regexScripts) ? character.regexScripts : [])
    .map((script, idx) => ({ idx, script })).filter(({ script }) => isDowngradedRphubRegex(script));
}

export function extractCardRegexScripts(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean);
  const d = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  for (const src of [d?.extensions?.regex_scripts, d?.regexScripts, d?.regex_scripts, d?.scripts]) {
    if (Array.isArray(src) && src.filter(Boolean).length) return src.filter(Boolean);
  }
  return [];
}

export function normalizeRegexModifiers(pattern, flags = "g") {
  let nf = String(flags || "");
  const np = String(pattern || "").replace(/\(\?([sim]+)\)/g, (_, mods) => {
    for (const ch of mods) if (!nf.includes(ch)) nf += ch;
    return "";
  });
  return { pattern: np, flags: nf };
}

const UNSAFE_REDOS_PATTERNS = [
  /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/, // nested quantifiers e.g. (a+)+
  /\\[1-9]\s*[+*{]/,                                 // quantified backreference e.g. (\w+)\1+
];
const QUANTIFIED_ALT_RE = /\((?:\?:)?((?:[^()|\\]|\\.)+\|(?:[^()\\]|\\.)*)\)[+*{]/g;
const ALT_META_RE = /[.*+?[\]{}^$]|\\[dwsDWSbBpP0-9]/;

function hasUnsafeQuantifiedAlternation(pattern) {
  QUANTIFIED_ALT_RE.lastIndex = 0;
  let m;
  while ((m = QUANTIFIED_ALT_RE.exec(pattern)) !== null) {
    const branches = m[1].split("|");
    const literals = [];
    for (const b of branches) {
      if (!b) return true;
      if (ALT_META_RE.test(b.replace(/\\[^dwsDWSbBpP0-9]/g, "_"))) return true;
      literals.push(b.replace(/\\([^dwsDWSbBpP0-9])/g, "$1"));
    }
    literals.sort();
    for (let i = 0; i < literals.length - 1; i++) {
      if (literals[i + 1].startsWith(literals[i])) return true;
    }
  }
  return false;
}

export function isPotentiallyUnsafeRegex(pattern) {
  const s = String(pattern || "");
  if (s.length > 20000) return true;
  if (UNSAFE_REDOS_PATTERNS.some((r) => r.test(s))) return true;
  return hasUnsafeQuantifiedAlternation(s);
}

export function splitProtectedText(text) {
  return String(text || "").split(PROTECTED_CONTENT_RE).filter(Boolean).map((t) => ({ text: t, protected: EXACT_PROTECTED_RE.test(t) }));
}

const WHOLE_TEXT_WRAP_RE = /^\^\s*\(?\s*\[\\s\\S\][+*]\s*\)?\s*\$$/;

export function applySafeRegex(text, script) {
  if (!script || script.disabled || script.enabled === false) return String(text || "");
  const rawFind = script.findRegex || script.regex || "";
  if (!rawFind) return String(text || "");
  const parsed = getRegexParts(rawFind);
  const hasLit = /^\/[\s\S]*\/([gimsuy]*)$/.test(String(rawFind).trim());
  const explicit = script.flags != null ? String(script.flags) : "";
  const rawFlags = hasLit ? parsed.flags : (explicit || parsed.flags || "g");
  const mod = normalizeRegexModifiers(parsed.pattern, rawFlags);
  if (isPotentiallyUnsafeRegex(mod.pattern)) return String(text || "");
  try {
    const re = new RegExp(mod.pattern, mod.flags), rep = script.replaceString ?? script.replacement ?? "";
    const src = String(text || "");
    if (WHOLE_TEXT_WRAP_RE.test(mod.pattern.trim()) || /[<>`]/.test(mod.pattern)) return src.replace(re, rep);
    return splitProtectedText(src).map((p) => (p.protected ? p.text : p.text.replace(re, rep))).join("");
  } catch { return String(text || ""); }
}
