// RP-Hub / Canary UI Template Engine: safe own-property path resolver, nested {{#each}}...{{else}}...{{/each}}, and triggerSlash sandbox bridge

const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function splitUiTemplatePath(expr) {
  const raw = String(expr || "").trim();
  if (!raw || raw === "." || raw === "this") return [];
  const segs = [];
  const re = /([^.[\]]+)|\[(?:"([^"]*)"|'([^']*)'|(\d+))\]/g;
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
  if (raw === "this" || raw === ".") return top.value;
  if (raw === "@index") return top.index;
  if (raw === "@number") return typeof top.index === "number" ? top.index + 1 : undefined;
  if (raw === "@first") return top.first;
  if (raw === "@last") return top.last;
  if (raw === "@key") return top.key;

  let scopeIdx = scopes.length - 1;
  let pathStr = raw;
  if (pathStr.startsWith("root.")) {
    scopeIdx = 0;
    pathStr = pathStr.slice(5);
  } else {
    while (pathStr.startsWith("../") && scopeIdx > 0) {
      scopeIdx--;
      pathStr = pathStr.slice(3);
    }
  }

  const segs = splitUiTemplatePath(pathStr);
  if (!segs.length) return scopes[scopeIdx]?.value;
  if (segs.some((s) => UNSAFE_SEGMENTS.has(s))) return undefined;

  const hasOwnKey = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  // Check alias bindings from innermost scope outward
  for (let i = scopeIdx; i >= 0; i--) {
    const sc = scopes[i];
    if (sc?.alias && segs[0] === sc.alias) {
      let cur = sc.value;
      for (let k = 1; k < segs.length; k++) {
        if (cur == null || typeof cur !== "object" || !hasOwnKey(cur, segs[k])) return undefined;
        cur = cur[segs[k]];
      }
      return cur;
    }
  }

  // Resolve against target scope, falling back to root scope (own properties only — never leaks Object.prototype)
  const tryWalk = (base) => {
    let cur = base;
    for (const seg of segs) {
      if (cur == null || typeof cur !== "object" || !hasOwnKey(cur, seg)) return undefined;
      cur = cur[seg];
    }
    return cur;
  };
  const val = tryWalk(scopes[scopeIdx]?.value);
  return val !== undefined ? val : tryWalk(scopes[0]?.value);
}

function findMatchingClose(tpl, startPos) {
  const tagRe = /\{\{(#each\b|\/each\}\}|else\}\})/g;
  tagRe.lastIndex = startPos;
  let depth = 1;
  let elsePos = -1;
  let m;
  while ((m = tagRe.exec(tpl)) !== null) {
    if (m[1].startsWith("#each")) depth++;
    else if (m[1] === "else}}" && depth === 1 && elsePos === -1) elsePos = m.index;
    else if (m[1] === "/each}}") {
      depth--;
      if (depth === 0) return { elsePos, closeStart: m.index, closeEnd: m.index + m[0].length };
    }
  }
  return null;
}

function renderScopes(tpl, scopes) {
  let out = "";
  let pos = 0;
  while (pos < tpl.length) {
    const openIdx = tpl.indexOf("{{#each ", pos);
    if (openIdx === -1) {
      out += renderSimpleVars(tpl.slice(pos), scopes);
      break;
    }
    out += renderSimpleVars(tpl.slice(pos, openIdx), scopes);
    const headEnd = tpl.indexOf("}}", openIdx);
    if (headEnd === -1) {
      out += tpl.slice(openIdx);
      break;
    }
    const header = tpl.slice(openIdx + 8, headEnd).trim();
    const matchClose = findMatchingClose(tpl, headEnd + 2);
    if (!matchClose) {
      out += tpl.slice(openIdx);
      break;
    }
    const asMatch = header.match(/^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)$/);
    const expr = asMatch ? asMatch[1].trim() : header;
    const alias = asMatch ? asMatch[2] : null;
    const bodyBlock = matchClose.elsePos >= 0 ? tpl.slice(headEnd + 2, matchClose.elsePos) : tpl.slice(headEnd + 2, matchClose.closeStart);
    const elseBlock = matchClose.elsePos >= 0 ? tpl.slice(matchClose.elsePos + 8, matchClose.closeStart) : "";

    const target = getUiTemplateValue(expr, scopes);
    if (Array.isArray(target) && target.length) {
      target.forEach((item, idx) => {
        out += renderScopes(bodyBlock, [
          ...scopes,
          { value: item, alias, index: idx, key: String(idx), first: idx === 0, last: idx === target.length - 1 },
        ]);
      });
    } else if (target && typeof target === "object" && Object.keys(target).length) {
      const keys = Object.keys(target);
      keys.forEach((k, idx) => {
        out += renderScopes(bodyBlock, [
          ...scopes,
          { value: target[k], alias, index: idx, key: k, first: idx === 0, last: idx === keys.length - 1 },
        ]);
      });
    } else if (elseBlock) {
      out += renderScopes(elseBlock, scopes);
    }
    pos = matchClose.closeEnd;
  }
  return out;
}

function escHtmlVar(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderSimpleVars(chunk, scopes) {
  return chunk.replace(/\{\{\{([^{}]+)\}\}\}|\{\{([^{}]+)\}\}/g, (full, rawInner, escInner) => {
    const isRaw = rawInner !== undefined;
    const val = getUiTemplateValue(isRaw ? rawInner : escInner, scopes);
    if (val === undefined || val === null) return full;
    let str;
    if (typeof val === "object") {
      try { str = JSON.stringify(val); } catch { str = "[Object]"; }
    } else {
      str = String(val);
    }
    return isRaw ? str : escHtmlVar(str);
  });
}

export function renderUiTemplateString(template, data = {}) {
  return renderScopes(String(template || ""), [{ value: data, alias: null }]);
}

export function wrapSandboxPreviewHtml(renderedHtml) {
  const bridge = `<script>
window.triggerSlash = function(cmd) {
  try { window.parent.postMessage({ type: "cw-ui-trigger-slash", command: String(cmd || "") }, "*"); } catch (e) {}
};
document.addEventListener("click", function(e) {
  var el = e.target && e.target.closest ? e.target.closest("[data-slash],[data-trigger-slash],[data-command]") : null;
  if (!el) return;
  var cmd = el.getAttribute("data-slash") || el.getAttribute("data-trigger-slash") || el.getAttribute("data-command");
  if (cmd) { e.preventDefault(); window.triggerSlash(cmd); }
});
<\/script>`;
  if (/<\/body>/i.test(renderedHtml)) return renderedHtml.replace(/<\/body>/i, `${bridge}</body>`);
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:12px;font-family:system-ui,sans-serif;}</style></head><body>${renderedHtml}${bridge}</body></html>`;
}
