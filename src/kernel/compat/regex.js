import { toBool, toNumber } from "./worldbook.js";

export function normalizeRegexPlacement(value, fallback = [2]) {
  const raw = Array.isArray(value) ? value : (value !== undefined && value !== null && value !== "" ? [value] : []);
  const filtered = [...new Set(raw.map((item) => toNumber(item, NaN)).filter((n) => n === 1 || n === 2))];
  return filtered.length ? filtered : fallback;
}

export function getRegexParts(findRegex) {
  const text = String(findRegex || "");
  if (!text.startsWith("/")) return { pattern: text, flags: "" };
  const lastSlash = text.lastIndexOf("/");
  if (lastSlash <= 0) return { pattern: text, flags: "" };
  const flags = text.slice(lastSlash + 1);
  if (!/^[gimsuy]*$/.test(flags)) return { pattern: text, flags: "" };
  return { pattern: text.slice(1, lastSlash), flags };
}

export function normalizeRegexScript(script = {}) {
  const rawFind = script.findRegex != null
    ? script.findRegex
    : script.find_regex != null
      ? script.find_regex
      : script.regex != null
        ? script.regex
        : "";
  const flags = script.flags != null ? script.flags : script.regexFlags;
  const findRegex = flags && rawFind && String(rawFind).charAt(0) !== "/" ? `/${String(rawFind)}/${String(flags)}` : String(rawFind || "");
  const disabled = script.disabled !== undefined ? script.disabled : script.enabled !== undefined ? !toBool(script.enabled, true) : false;
  const replacementSource = script.rawReplacement != null
    ? "rawReplacement"
    : script.replacement != null
      ? "replacement"
      : script.replaceString != null
        ? "replaceString"
        : script.replace_string != null
          ? "replace_string"
          : "";
  const rawReplacement = script.rawReplacement != null
    ? script.rawReplacement
    : script.replacement != null
      ? script.replacement
      : script.replaceString != null
        ? script.replaceString
        : script.replace_string != null
          ? script.replace_string
          : "";
  const replaceString = script.replaceString != null ? script.replaceString : script.replace_string != null ? script.replace_string : rawReplacement;
  const markdownOnly = toBool(script.markdownOnly != null ? script.markdownOnly : script.markdown_only);
  const promptOnly = markdownOnly ? false : toBool(script.promptOnly != null ? script.promptOnly : script.prompt_only);
  return {
    scriptName: script.scriptName || script.script_name || script.name || "Script",
    findRegex,
    regex: script.regex || "",
    flags: flags || "",
    replaceString,
    rawReplacement,
    replacementSource,
    placement: normalizeRegexPlacement(script.placement, [2]),
    disabled: toBool(disabled),
    markdownOnly,
    promptOnly,
    runOnEdit: toBool(script.runOnEdit != null ? script.runOnEdit : script.run_on_edit, false),
    minDepth: (script.minDepth != null ? script.minDepth : script.min_depth) == null ? null : toNumber(script.minDepth != null ? script.minDepth : script.min_depth, null),
    maxDepth: (script.maxDepth != null ? script.maxDepth : script.max_depth) == null ? null : toNumber(script.maxDepth != null ? script.maxDepth : script.max_depth, null),
    id: script.id || "",
    scope: script.scope || "character",
    ...(Array.isArray(script.trimStrings) ? { trimStrings: script.trimStrings.map(String) } : {}),
    ...(script.substituteRegex !== undefined || script.substitute_regex !== undefined ? { substituteRegex: script.substituteRegex ?? script.substitute_regex } : {}),
  };
}

export function exportRegexScript(script) {
  const normalized = normalizeRegexScript(script);
  const parts = getRegexParts(normalized.findRegex || "");
  const hasLiteral = /^\/[\s\S]*\/([gimsuy]*)$/.test(String(normalized.findRegex || "").trim());
  return {
    id: normalized.id,
    name: normalized.scriptName,
    scriptName: normalized.scriptName,
    regex: parts.pattern || normalized.regex || normalized.findRegex || "",
    flags: hasLiteral ? parts.flags : (normalized.flags || "g"),
    findRegex: normalized.findRegex || "",
    replacement: normalized.replaceString ?? normalized.rawReplacement ?? "",
    replaceString: normalized.replaceString ?? normalized.rawReplacement ?? "",
    placement: normalized.placement,
    enabled: !normalized.disabled,
    markdownOnly: !!normalized.markdownOnly,
    promptOnly: !!normalized.promptOnly,
    runOnEdit: !!normalized.runOnEdit,
    minDepth: normalized.minDepth,
    maxDepth: normalized.maxDepth,
    scope: normalized.scope || "character",
    disabled: !!normalized.disabled,
    ...(Array.isArray(normalized.trimStrings) ? { trimStrings: normalized.trimStrings.slice() } : {}),
    ...(normalized.substituteRegex !== undefined ? { substituteRegex: normalized.substituteRegex } : {}),
  };
}

function hasOwnProp(value, key) {
  return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function copyIfMissing(target, source, key) {
  if (!hasOwnProp(target, key) && hasOwnProp(source, key)) target[key] = source[key];
}

export function mergePreserveRegexScript(oldScript = {}, newScript = {}) {
  const merged = { ...oldScript, ...newScript };
  if (hasOwnProp(newScript, "enabled") && !hasOwnProp(newScript, "disabled")) {
    merged.disabled = !toBool(newScript.enabled, true);
  }
  if ((hasOwnProp(newScript, "rawReplacement") || hasOwnProp(newScript, "replacement")) && !hasOwnProp(newScript, "replaceString") && !hasOwnProp(newScript, "replace_string")) {
    merged.replaceString = newScript.rawReplacement != null ? newScript.rawReplacement : newScript.replacement;
  }
  ["id", "scope", "enabled", "disabled", "markdownOnly", "promptOnly", "runOnEdit", "minDepth", "maxDepth", "placement", "flags", "replacementSource"].forEach((key) => copyIfMissing(merged, oldScript, key));
  if (!hasOwnProp(newScript, "markdownOnly") && !hasOwnProp(newScript, "markdown_only")) copyIfMissing(merged, oldScript, "markdownOnly");
  if (!hasOwnProp(newScript, "promptOnly") && !hasOwnProp(newScript, "prompt_only")) copyIfMissing(merged, oldScript, "promptOnly");
  if (!hasOwnProp(newScript, "runOnEdit") && !hasOwnProp(newScript, "run_on_edit")) copyIfMissing(merged, oldScript, "runOnEdit");
  if (!hasOwnProp(newScript, "minDepth") && !hasOwnProp(newScript, "min_depth")) copyIfMissing(merged, oldScript, "minDepth");
  if (!hasOwnProp(newScript, "maxDepth") && !hasOwnProp(newScript, "max_depth")) copyIfMissing(merged, oldScript, "maxDepth");
  const hasRaw = hasOwnProp(newScript, "rawReplacement") || hasOwnProp(newScript, "replacement");
  const hasEdit = hasOwnProp(newScript, "replaceString") || hasOwnProp(newScript, "replace_string");
  if (!hasRaw && !hasEdit) {
    copyIfMissing(merged, oldScript, "rawReplacement");
    copyIfMissing(merged, oldScript, "replaceString");
    copyIfMissing(merged, oldScript, "replacementSource");
  } else if (!hasRaw && hasEdit) {
    merged.rawReplacement = newScript.replaceString != null ? newScript.replaceString : newScript.replace_string;
    merged.replacementSource = "replaceString";
  }
  return normalizeRegexScript(merged);
}

export function isDowngradedRphubRegex(script) {
  if (!script) return false;
  const replacement = String(script.rawReplacement != null ? script.rawReplacement : script.replacement != null ? script.replacement : "");
  const replaceString = String(script.replaceString != null ? script.replaceString : script.replace_string != null ? script.replace_string : "");
  if (!replacement || !replaceString) return false;
  if (replacement.length >= replaceString.length) return false;
  const hasRphubShape = !!(script.id || script.scope || script.scriptName || script.name || script.runOnEdit !== undefined || script.substituteRegex !== undefined);
  const looksLikeUi = /(<!DOCTYPE|<html|<style|style=|\$\d)/i.test(replacement + replaceString);
  return hasRphubShape && looksLikeUi && replaceString.length > 1000;
}

export function findDowngradedRphubRegexScripts(character) {
  const list = character && Array.isArray(character.regexScripts) ? character.regexScripts : [];
  const downgraded = [];
  list.forEach((script, index) => {
    if (isDowngradedRphubRegex(script)) downgraded.push({ idx: index, script });
  });
  return downgraded;
}

export function extractCardRegexScripts(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean);
  const data = raw && raw.data && typeof raw.data === "object" ? raw.data : raw;
  const sources = [
    data && data.extensions && data.extensions.regex_scripts,
    data && data.regexScripts,
    data && data.regex_scripts,
    data && data.scripts,
  ];
  for (const source of sources) {
    const entries = Array.isArray(source) ? source.filter(Boolean) : [];
    if (entries.length) return entries;
  }
  return [];
}


export function normalizeRegexModifiers(pattern, flags = "g") {
  let normalizedFlags = String(flags || "");
  const normalizedPattern = String(pattern || "").replace(/\(\?([sim]+)\)/g, (_, mods) => {
    for (const ch of mods) {
      if (!normalizedFlags.includes(ch)) normalizedFlags += ch;
    }
    return "";
  });
  return { pattern: normalizedPattern, flags: normalizedFlags };
}

const PROTECTED_CONTENT_RE = /(<!DOCTYPE html>[\s\S]*?<\/html>|<html\b[^>]*>[\s\S]*?<\/html>|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<ui_template_updates\b[^>]*>[\s\S]*?(?:<\/ui_template_updates>|$)|<(?:think|thinking|cot|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|thinking|cot|reasoning)>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?(?:```|$)|`[^`\r\n]+`|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>)/gi;
const EXACT_PROTECTED_RE = new RegExp("^" + PROTECTED_CONTENT_RE.source + "$", "i");

export function splitProtectedText(text) {
  const source = String(text || "");
  const parts = [];
  source.split(PROTECTED_CONTENT_RE).forEach((part) => {
    if (part) parts.push({ text: part, protected: EXACT_PROTECTED_RE.test(part) });
  });
  return parts;
}

export function applySafeRegex(text, script) {
  if (!script || script.disabled || script.enabled === false) return String(text || "");
  const rawFind = script.findRegex || script.regex || "";
  if (!rawFind) return String(text || "");
  const parsed = getRegexParts(rawFind);
  const hasLiteralFlags = /^\/[\s\S]*\/([gimsuy]*)$/.test(String(rawFind).trim());
  const explicitFlags = script.flags !== undefined && script.flags !== null ? String(script.flags) : "";
  const rawFlags = explicitFlags
    ? explicitFlags
    : hasLiteralFlags
      ? parsed.flags
      : (script.flags !== undefined && script.flags !== null ? "" : (parsed.flags || "g"));
  const mod = normalizeRegexModifiers(parsed.pattern, rawFlags);
  try {
    const re = new RegExp(mod.pattern, mod.flags);
    const rep = script.replaceString ?? script.replacement ?? "";
    return splitProtectedText(text)
      .map((p) => (p.protected ? p.text : p.text.replace(re, rep)))
      .join("");
  } catch {
    return String(text || "");
  }
}
