import { toBool, toNumber } from "./worldbook.js";

export function cloneObject(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

export function stripUiCodeFence(value) {
  const text = String(value || "").trim();
  const match = text.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\s*```$/);
  return (match ? match[1] : text).trim();
}

export function normalizeUiVariableSchema(schema, variables = {}) {
  if (Array.isArray(schema)) return structuredClone(schema);
  if (schema && typeof schema === "object") return structuredClone(schema);
  const text = String(schema || "").trim();
  if (text) return text;
  return Object.keys(variables).map((key) => ({ key, label: key, type: "text" }));
}

function isPlainDict(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function normalizeUiTemplate(template = {}, createId = () => "") {
  const initialVariables = isPlainDict(template.initialVariableState)
    ? cloneObject(template.initialVariableState)
    : isPlainDict(template.variableState)
      ? cloneObject(template.variableState)
      : isPlainDict(template.variables)
        ? cloneObject(template.variables)
        : {};
  const currentVariables = isPlainDict(template.variableState) ? cloneObject(template.variableState) : cloneObject(initialVariables);
  const placement = template.placement === "top" || template.placement === "bottom" ? template.placement : "bottom";
  const scope = template.scope === "global" ? "global" : "character";
  return {
    id: template.id || createId(),
    name: template.name || "UI模板",
    enabled: toBool(template.enabled, true),
    scope,
    order: toNumber(template.order, 100),
    placement,
    htmlTemplate: stripUiCodeFence(template.htmlTemplate || template.template || template.html || ""),
    initialVariableState: initialVariables,
    variableState: currentVariables,
    variableSchema: normalizeUiVariableSchema(template.variableSchema || template.schema || "", initialVariables),
    changeLog: Array.isArray(template.changeLog) ? template.changeLog : [],
    updateMode: template.updateMode || "merge",
  };
}

export function isValidUiTemplate(template) {
  return !!(template && ((template.htmlTemplate && template.htmlTemplate.trim()) || (template.name && template.name.trim())));
}

export function exportUiTemplate(template) {
  const normalized = normalizeUiTemplate(template);
  return {
    id: normalized.id,
    name: normalized.name,
    enabled: normalized.enabled,
    scope: normalized.scope,
    order: normalized.order,
    placement: normalized.placement,
    htmlTemplate: normalized.htmlTemplate,
    initialVariableState: cloneObject(normalized.initialVariableState),
    variableState: cloneObject(normalized.variableState),
    variableSchema: normalized.variableSchema,
    updateMode: normalized.updateMode,
  };
}

export function sanitizeUiTemplateImportEntry(template) {
  const clean = { ...(template || {}) };
  delete clean.changeLog;
  delete clean.model;
  delete clean.version;
  return clean;
}

export function extractCardUiTemplates(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean);
  const data = raw && raw.data && typeof raw.data === "object" ? raw.data : raw;
  const sources = [
    data && data.uiTemplates,
    data && data.ui_templates,
    data && data.extensions && data.extensions.rp_hub_ui_templates,
    data && data.extensions && data.extensions.ui_templates,
    data && data.templates,
  ];
  for (const source of sources) {
    const entries = Array.isArray(source) ? source.filter(Boolean) : [];
    if (entries.length) return entries;
  }
  return [];
}

export function scanUiTemplateVariables(html) {
  const variables = new Set();
  String(html || "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, key) => {
    variables.add(key);
    return _match;
  });
  String(html || "").replace(/data-var=["']([\w.-]+)["']/g, (_match, key) => {
    variables.add(key);
    return _match;
  });
  return [...variables];
}
