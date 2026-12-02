import { esc } from "../kernel/esc.js";

const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwnKey = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

export function splitUiTemplatePath(expr) {
  const raw = String(expr || "").trim();
  if (!raw || raw === "." || raw === "this") return [];
  const segs = [], re = /([^.[\]]+)|\[(?:"([^"]*)"|'([^']*)'|(\d+))\]/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const seg = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (seg !== undefined && seg !== "") segs.push(seg);
  }
  return segs;
}

export function getUiTemplateValue(expr, scopes) {
  const raw = String(expr || "").trim();
  if (!raw) return undefined;
  const top = scopes[scopes.length - 1] || {};
  const meta = { this: top.value, ".": top.value, "@index": top.index, "@number": typeof top.index === "number" ? top.index + 1 : undefined, "@first": top.first, "@last": top.last, "@key": top.key };
  if (hasOwnKey(meta, raw)) return meta[raw];

  let scopeIdx = scopes.length - 1, pathStr = raw, explicitScope = false;
  if (pathStr.startsWith("root.")) { scopeIdx = 0; pathStr = pathStr.slice(5); explicitScope = true; }
  else if (pathStr.startsWith("../")) {
    explicitScope = true;
    while (pathStr.startsWith("../")) {
      if (scopeIdx <= 0) return undefined;
      scopeIdx--; pathStr = pathStr.slice(3);
    }
  }

  const segs = splitUiTemplatePath(pathStr);
  if (!segs.length) return scopes[scopeIdx]?.value;
  if (segs.some((s) => UNSAFE_SEGMENTS.has(s))) return undefined;

  const walk = (base, list) => {
    let cur = base;
    for (const seg of list) {
      if (cur == null || typeof cur !== "object" || !hasOwnKey(cur, seg)) return undefined;
      cur = cur[seg];
    }
    return cur;
  };
  if (!explicitScope) {
    for (let i = scopeIdx; i >= 0; i--) {
      if (scopes[i]?.alias && segs[0] === scopes[i].alias) return walk(scopes[i].value, segs.slice(1));
    }
  }
  const val = walk(scopes[scopeIdx]?.value, segs);
  return val !== undefined || explicitScope ? val : walk(scopes[0]?.value, segs);
}

function findMatchingClose(tpl, startPos) {
  const tagRe = /\{\{(#each\b|\/each\}\}|else\}\})/g;
  tagRe.lastIndex = startPos;
  let depth = 1, elsePos = -1, m;
  while ((m = tagRe.exec(tpl)) !== null) {
    if (m[1].startsWith("#each")) depth++;
    else if (m[1] === "else}}" && depth === 1 && elsePos === -1) elsePos = m.index;
    else if (m[1] === "/each}}" && --depth === 0) return { elsePos, closeStart: m.index, closeEnd: m.index + m[0].length };
  }
  return null;
}

function renderSimpleVars(chunk, scopes) {
  return chunk.replace(/\{\{\{([^{}]+)\}\}\}|\{\{([^{}]+)\}\}/g, (full, rawInner, escInner) => {
    const isRaw = rawInner !== undefined, val = getUiTemplateValue(isRaw ? rawInner : escInner, scopes);
    if (val == null) return full;
    let str = typeof val === "object" ? (() => { try { return JSON.stringify(val); } catch { return "[Object]"; } })() : String(val);
    return isRaw ? str : esc(str);
  });
}

function renderScopes(tpl, scopes) {
  let out = "", pos = 0;
  while (pos < tpl.length) {
    const openIdx = tpl.indexOf("{{#each ", pos);
    if (openIdx === -1) return out + renderSimpleVars(tpl.slice(pos), scopes);
    out += renderSimpleVars(tpl.slice(pos, openIdx), scopes);
    const headEnd = tpl.indexOf("}}", openIdx);
    const matchClose = headEnd !== -1 ? findMatchingClose(tpl, headEnd + 2) : null;
    if (!matchClose) return out + tpl.slice(openIdx);
    const header = tpl.slice(openIdx + 8, headEnd).trim();
    const asMatch = header.match(/^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)$/);
    const expr = asMatch ? asMatch[1].trim() : header, alias = asMatch ? asMatch[2] : null;
    const bodyBlock = tpl.slice(headEnd + 2, matchClose.elsePos >= 0 ? matchClose.elsePos : matchClose.closeStart);
    const elseBlock = matchClose.elsePos >= 0 ? tpl.slice(matchClose.elsePos + 8, matchClose.closeStart) : "";
    const target = getUiTemplateValue(expr, scopes);
    const entries = Array.isArray(target) ? target.map((v, i) => [String(i), v]) : (target && typeof target === "object" ? Object.entries(target) : []);
    if (entries.length) {
      entries.forEach(([k, v], idx) => {
        out += renderScopes(bodyBlock, [...scopes, { value: v, alias, index: idx, key: k, first: idx === 0, last: idx === entries.length - 1 }]);
      });
    } else if (elseBlock) {
      out += renderScopes(elseBlock, scopes);
    }
    pos = matchClose.closeEnd;
  }
  return out;
}

export const renderUiTemplateString = (template, data = {}) => renderScopes(String(template || ""), [{ value: data, alias: null }]);

export function wrapSandboxPreviewHtml(renderedHtml) {
  const bridge = `<script>window.triggerSlash=function(c){try{window.parent.postMessage({type:"cw-ui-trigger-slash",command:String(c||"")},"*");}catch(e){}};document.addEventListener("click",function(e){var el=e.target&&e.target.closest?e.target.closest("[data-slash],[data-trigger-slash],[data-command]"):null;var c=el&&(el.getAttribute("data-slash")||el.getAttribute("data-trigger-slash")||el.getAttribute("data-command"));if(c){e.preventDefault();window.triggerSlash(c);}});<\/script>`;
  const lastBodyIdx = renderedHtml.search(/<\/body>(?![\s\S]*<\/body>)/i);
  return lastBodyIdx >= 0
    ? `${renderedHtml.slice(0, lastBodyIdx)}${bridge}${renderedHtml.slice(lastBodyIdx)}`
    : `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:12px;font-family:system-ui,sans-serif;}</style></head><body>${renderedHtml}${bridge}</body></html>`;
}
