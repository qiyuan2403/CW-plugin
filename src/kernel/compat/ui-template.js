import { toBool, toNumber } from "./worldbook.js";

const isPlainDict = (v) => !!v && typeof v === "object" && !Array.isArray(v);
export const cloneObject = (v) => JSON.parse(JSON.stringify(v || {}));

function parsePlainDict(v) {
  if (isPlainDict(v)) return cloneObject(v);
  if (typeof v === "string") {
    const s = stripUiCodeFence(v);
    if (s.startsWith("{")) {
      try { const p = JSON.parse(s); if (isPlainDict(p)) return cloneObject(p); } catch {}
    }
  }
  return null;
}

export function stripUiCodeFence(value) {
  const text = String(value || "").trim();
  const m = text.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\s*```$/);
  return (m ? m[1] : text).trim();
}

export function normalizeUiVariableSchema(schema, variables = {}) {
  if (Array.isArray(schema) || (schema && typeof schema === "object")) return structuredClone(schema);
  const text = String(schema || "").trim();
  return text || Object.keys(variables).map((key) => ({ key, label: key, type: "text" }));
}

export function normalizeUiTemplate(t = {}, createId = () => "") {
  const initVars = parsePlainDict(t.initialVariableState) || parsePlainDict(t.variableState) || parsePlainDict(t.variables) || {};
  const cssTemplate = stripUiCodeFence(t.cssTemplate ?? t.css ?? "");
  const jsTemplate = stripUiCodeFence(t.jsTemplate ?? t.script ?? t.js ?? "");
  return {
    id: t.id || createId(), name: t.name || "UI模板", enabled: toBool(t.enabled, true),
    scope: t.scope === "global" ? "global" : "character",
    order: toNumber(t.order, 100),
    placement: (t.placement || t.position) === "top" || (t.placement || t.position) === "bottom" ? (t.placement || t.position) : "bottom",
    htmlTemplate: stripUiCodeFence(t.htmlTemplate || t.template || t.html || ""),
    ...(cssTemplate ? { cssTemplate } : {}),
    ...(jsTemplate ? { jsTemplate } : {}),
    initialVariableState: initVars,
    variableState: parsePlainDict(t.variableState) || cloneObject(initVars),
    variableSchema: normalizeUiVariableSchema(t.variableSchema || t.schema || "", initVars),
    changeLog: Array.isArray(t.changeLog) ? t.changeLog : [],
    updateMode: t.updateMode || "merge",
  };
}

export const isValidUiTemplate = (t) => !!(t && (t.htmlTemplate?.trim() || t.name?.trim()));

export function exportUiTemplate(template) {
  const n = normalizeUiTemplate(template);
  let html = String(n.htmlTemplate || "");
  if (n.cssTemplate && !html.includes(n.cssTemplate)) {
    html = `<style>${n.cssTemplate}</style>${html ? `\n${html}` : ""}`;
  }
  if (n.jsTemplate && !html.includes(n.jsTemplate)) {
    html = `${html ? `${html}\n` : ""}<script>${n.jsTemplate}</script>`;
  }
  return {
    id: n.id, name: n.name, enabled: n.enabled, scope: n.scope, order: n.order, placement: n.placement,
    htmlTemplate: html, initialVariableState: cloneObject(n.initialVariableState),
    variableState: cloneObject(n.variableState), variableSchema: n.variableSchema, updateMode: n.updateMode,
  };
}

export function sanitizeUiTemplateImportEntry(t) {
  const { changeLog, model, version, ...clean } = t || {};
  return clean;
}

export function extractCardUiTemplates(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean);
  const d = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  for (const src of [d?.uiTemplates, d?.ui_templates, d?.extensions?.rp_hub_ui_templates, d?.extensions?.myrp_ui_templates, d?.extensions?.ui_templates, d?.templates]) {
    if (Array.isArray(src) && src.filter(Boolean).length) return src.filter(Boolean);
  }
  return [];
}

export function scanUiTemplateVariables(html) {
  const vars = new Set(), s = String(html || "");
  s.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k) => { vars.add(k); return m; });
  s.replace(/data-var=["']([\w.-]+)["']/g, (m, k) => { vars.add(k); return m; });
  return [...vars];
}
