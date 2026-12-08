// LAYER 1: PURE PRIMITIVES (Zero-DOM, Zero-Dependency Core Algorithms)
// ============================================================================
const PROFILE_FIELDS = [
  { key: "name", label: "角色名称", multiline: false },
  { key: "description", label: "简短描述", multiline: true, rows: 4 },
  { key: "personality", label: "人物设定", multiline: true, rows: 5 },
  { key: "scenario", label: "场景背景", multiline: true, rows: 4 },
  { key: "first_mes", label: "开场白", multiline: true, rows: 5 },
  { key: "mes_example", label: "对话范例", multiline: true, rows: 4 },
];
const PROMPT_FIELDS = [
  { key: "system_prompt", label: "系统提示", multiline: true, rows: 4 },
  { key: "post_history_instructions", label: "后续指令", multiline: true, rows: 3 },
  { key: "creator_notes", label: "作者注释", multiline: true, rows: 3 },
  { key: "avatar_prompt", label: "立绘提示词", multiline: true, rows: 3 },
];
const ALL_TEXT_FIELDS = [...PROFILE_FIELDS, ...PROMPT_FIELDS];
const AGENTS_MAX_CHARS = 4000;
const AGENTS_WARN_CHARS = Math.floor(AGENTS_MAX_CHARS * 0.85);
const MAX_SCREENSHOTS = 10;
const DEFAULT_MAX_STEPS = 25;
const MAX_CONSECUTIVE_TOOL_ERRORS = 3;
const DEFAULT_TOOL_TIMEOUT_MS = 15000;

const uid = (p = "n") => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ellipsize = (t, n = 84) => { const s = String(t || "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : `${s.slice(0, n - 1)}…`; };
const fmtTime = (ts) => { const d = new Date(ts || Date.now()); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, "0")).join(":"); };
const fieldLabel = (k) => (k === "depth_prompt" ? "深度提示词" : k === "worldInfo" ? "世界书" : ALL_TEXT_FIELDS.find((f) => f.key === k)?.label || k);
const posLabel = (pos, depth) => ({ 0: "角色前", 1: "角色后", 4: `深度 @${depth ?? 0}`, before_char: "角色前", after_char: "角色后", at_depth: `深度 @${depth ?? 0}`, system_top: "系统顶部", global_note: "全局注释", user_top: "用户前", assistant_top: "助手前" }[pos] || String(pos || "角色后"));

// A2: CJK-aware token estimation (CJK ~0.85 tok/char, non-CJK ~0.28 tok/char; used for fallback & post-usage deltas)
function estTokens(t) {
  if (!t) return 0;
  const s = String(t);
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0x3400 && code <= 0x9FFF) || (code >= 0xF900 && code <= 0xFAFF) || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) cjk++;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk * 0.85 + other * 0.28);
}

const pruneForLlm = (t, n = 1500) => {
  const s = String(t || "");
  if (s.length <= n) return s;
  const h = Math.floor(n * 0.65), tl = Math.floor(n * 0.25);
  return `${s.slice(0, h)}\n...[已截断 ${s.length - h - tl} 字]...\n${tl > 0 ? s.slice(-tl) : ""}`;
};

const defaultCanonicalJson = (v) => (
  v === null || typeof v !== "object"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(defaultCanonicalJson).join(",")}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${defaultCanonicalJson(v[k])}`).join(",")}}`
);

function withTimeout(promise, ms, label = "tool") {
  if (!ms || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`TOOL_TIMEOUT: ${label} exceeded ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Safe GFM-subset Markdown renderer (with progress guarantee against streaming boundary loops)
function renderMarkdown(raw) {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return "";
  const codeBlocks = [];
  const s = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, body) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="pi2-md-pre"><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${esc(body.replace(/\n$/, ""))}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });
  const inlineFmt = (line) => {
    const inlineCodes = [];
    let out = line.replace(/`([^`\n]+)`/g, (_, c) => {
      const i = inlineCodes.length;
      inlineCodes.push(`<code class="pi2-md-code">${esc(c)}</code>`);
      return `@@INLINECODE_${i}@@`;
    });
    out = esc(out)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w*])\*([^\n*]+?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/~~([^\n~]+?)~~/g, "<del>$1</del>");
    return out.replace(/@@INLINECODE_(\d+)@@/g, (_, i) => inlineCodes[Number(i)] || "");
  };

  const lines = s.split("\n"), html = [];
  let i = 0;
  while (i < lines.length) {
    const prevI = i;
    const line = lines[i];
    const cbM = line.trim().match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbM) { html.push(codeBlocks[Number(cbM[1])]); i++; continue; }
    if (!line.trim()) { i++; continue; }
    if (/^---+$|^\*\*\*+$/.test(line.trim())) { html.push('<hr class="pi2-md-hr" />'); i++; continue; }
    const hM = line.match(/^(#{1,4})\s+(.+)$/);
    if (hM) { const lv = Math.min(4, hM[1].length); html.push(`<h${lv + 2} class="pi2-md-h pi2-md-h${lv}">${inlineFmt(hM[2])}</h${lv + 2}>`); i++; continue; }
    if (/^>\s?/.test(line)) {
      const bq = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { bq.push(inlineFmt(lines[i].replace(/^>\s?/, ""))); i++; }
      html.push(`<blockquote class="pi2-md-bq">${bq.join("<br/>")}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inlineFmt(c.trim()));
      const headers = splitRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) { bodyRows.push(splitRow(lines[i])); i++; }
      html.push(`<div class="pi2-md-tbl-wrap"><table class="pi2-md-tbl"><thead><tr>${headers.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${bodyRows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { items.push(`<li>${inlineFmt(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`); i++; }
      html.push(`<ul class="pi2-md-ul">${items.join("")}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { items.push(`<li>${inlineFmt(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`); i++; }
      html.push(`<ol class="pi2-md-ol">${items.join("")}</ol>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|---+$|\*\*\*+$|@@CODEBLOCK_\d+@@$)/.test(lines[i])) {
      if (lines[i].includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1])) break;
      para.push(inlineFmt(lines[i]));
      i++;
    }
    if (i === prevI) { para.push(inlineFmt(lines[i])); i++; }
    html.push(`<p class="pi2-md-p">${para.join("<br/>")}</p>`);
  }
  return html.join("").replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || "");
}

// Block-Memoized Incremental Streaming Markdown Compiler (O(L) total work)
class IncrementalMarkdownStream {
  constructor() { this.reset(); }
  reset() { this.committedHtml = []; this.committedLen = 0; this.inFence = false; }
  update(fullText) {
    const src = String(fullText || "");
    if (src.length < this.committedLen) this.reset();
    const tail = src.slice(this.committedLen);
    let fenceOpen = this.inFence;
    const lines = tail.split("\n"), newlyCommitted = [];
    let blockLines = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^```/.test(l.trim())) fenceOpen = !fenceOpen;
      blockLines.push(l);
      if (!fenceOpen && l.trim() === "" && i < lines.length - 1) {
        const blockStr = blockLines.join("\n");
        const html = renderMarkdown(blockStr);
        if (html) { this.committedHtml.push(html); newlyCommitted.push(html); }
        this.committedLen += blockStr.length + 1;
        blockLines = [];
      }
    }
    return { newlyCommitted, committedCount: this.committedHtml.length, activeHtml: renderMarkdown(blockLines.join("\n")) };
  }
  getFullHtml(fullText) { const { activeHtml } = this.update(fullText); return this.committedHtml.join("") + activeHtml; }
}

// Myers LCS Line Diff (zero dependencies, 0 false positives on insertions/deletions)
function myersLineDiff(beforeText, afterText, maxLines = 24) {
  const a = String(beforeText || "").split("\n"), b = String(afterText || "").split("\n");
  const n = a.length, m = b.length, max = n + m;
  if (max > 4000) {
    const out = [];
    for (let i = 0; i < Math.max(n, m) && out.length < maxLines; i++) {
      if (a[i] === b[i]) continue;
      if (a[i] !== undefined) out.push({ type: "del", text: a[i] });
      if (b[i] !== undefined) out.push({ type: "add", text: b[i] });
    }
    return out;
  }
  const v = new Map([[1, 0]]), trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0))) ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  const edits = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d], k = x - y;
    const prevK = (k === -d || (k !== d && (prev.get(k - 1) ?? 0) < (prev.get(k + 1) ?? 0))) ? k + 1 : k - 1;
    const prevX = prev.get(prevK) ?? 0, prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; }
    if (x === prevX) edits.push({ type: "add", text: b[prevY] });
    else edits.push({ type: "del", text: a[prevX] });
    x = prevX; y = prevY;
  }
  return edits.reverse().slice(0, maxLines);
}

function flexFind(haystack, needle) {
  const src = String(haystack || ""), q = String(needle || "");
  if (!q) return { ok: false };
  const findAllLines = (text, sub) => {
    const lines = [];
    let pos = 0;
    while (pos <= text.length) {
      const hit = text.indexOf(sub, pos);
      if (hit < 0) break;
      lines.push(text.slice(0, hit).split("\n").length);
      pos = hit + Math.max(1, sub.length);
    }
    return lines;
  };
  if (src.includes(q)) {
    const lines = findAllLines(src, q);
    if (lines.length > 1) return { ok: false, ambiguous: true, count: lines.length, lines };
    return { ok: true, matched: q };
  }
  const rawLines = src.split("\n"), trimQ = q.split("\n").map((l) => l.trimEnd()).join("\n");
  const trimSrc = rawLines.map((l) => l.trimEnd()).join("\n"), idx = trimSrc.indexOf(trimQ);
  if (trimQ && idx >= 0) {
    const lines = findAllLines(trimSrc, trimQ);
    if (lines.length > 1) return { ok: false, ambiguous: true, count: lines.length, lines };
    const prefix = trimSrc.slice(0, idx), lastNl = prefix.lastIndexOf("\n");
    const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1, startCol = lastNl < 0 ? idx : idx - lastNl - 1, qLines = trimQ.split("\n");
    const cand = qLines.length === 1 ? (rawLines[lineBase] || "").slice(startCol, startCol + trimQ.length) : (() => {
      const s = rawLines.slice(lineBase, lineBase + qLines.length);
      s[0] = (s[0] || "").slice(startCol); s[s.length - 1] = (s[s.length - 1] || "").slice(0, qLines[qLines.length - 1].length);
      return s.join("\n");
    })();
    if (cand && src.includes(cand)) return { ok: true, matched: cand };
  }
  return { ok: false };
}

function extractBalancedJsonObject(str) {
  const text = String(str || "");
  let start = -1, depth = 0, inStr = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"' && depth > 0) { inStr = true; continue; }
    if (ch === "{") { if (depth === 0) start = i; depth++; }
    else if (ch === "}" && depth > 0 && --depth === 0 && start >= 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { start = -1; } }
  }
  return null;
}

function summarizeDiffFields(prevData, nextData) {
  if (!prevData || !nextData) return [];
  const changed = [];
  for (const f of ALL_TEXT_FIELDS) {
    const a = String(prevData[f.key] || ""), b = String(nextData[f.key] || "");
    if (a !== b) changed.push({ field: f.key, label: f.label, delta: b.length - a.length, preview: ellipsize(b, 140) });
  }
  if (JSON.stringify(prevData.depth_prompt || {}) !== JSON.stringify(nextData.depth_prompt || {})) changed.push({ field: "depth_prompt", label: "深度提示词", delta: 0, preview: ellipsize(nextData.depth_prompt?.prompt || "", 120) });
  if (JSON.stringify(prevData.worldInfo || []) !== JSON.stringify(nextData.worldInfo || [])) changed.push({ field: "worldInfo", label: "世界书", delta: (nextData.worldInfo?.length || 0) - (prevData.worldInfo?.length || 0), preview: `共 ${nextData.worldInfo?.length || 0} 条` });
  return changed;
}

function splitLegacyTreeByTopBranches(legacyTree) {
  if (!legacyTree?.rootId || !legacyTree.nodes?.[legacyTree.rootId]) return [];
  const root = legacyTree.nodes[legacyTree.rootId];
  const topChildren = Object.values(legacyTree.nodes).filter((n) => n && n.parentId === root.id);
  if (topChildren.length <= 1) return [legacyTree];
  const byParent = new Map();
  for (const n of Object.values(legacyTree.nodes)) {
    if (!n?.parentId) continue;
    if (!byParent.has(n.parentId)) byParent.set(n.parentId, []);
    byParent.get(n.parentId).push(n);
  }
  const splitTrees = [];
  for (const child of topChildren) {
    const subNodes = { [root.id]: structuredClone(root) };
    let latest = child;
    const stack = [child];
    while (stack.length) {
      const cur = stack.pop();
      subNodes[cur.id] = structuredClone(cur);
      if ((cur.createdAt || 0) >= (latest.createdAt || 0)) latest = cur;
      for (const ch of byParent.get(cur.id) || []) stack.push(ch);
    }
    const activeId = subNodes[legacyTree.activeId] ? legacyTree.activeId : latest.id;
    splitTrees.push({ rootId: root.id, activeId, nodes: subNodes, pinnedSystemPrompt: legacyTree.pinnedSystemPrompt || null });
  }
  return splitTrees;
}

// ============================================================================
// LAYER 3: A2 REAL-USAGE-ANCHORED + O(1) INCREMENTAL TOKEN TRACKER
// ============================================================================
function createTokenTracker() {
  let cachedCardKey = "", cachedCardTokens = 0;
  let cachedPathKey = "", cachedPathStats = null;

  function getCardTokens(card) {
    if (!card) return 0;
    const key = `${card.id}:${card.rev}`;
    if (key === cachedCardKey) return cachedCardTokens;
    const d = card.data || {};
    cachedCardTokens = estTokens(
      ALL_TEXT_FIELDS.map((f) => String(d[f.key] || "")).join("\n") +
      String(d.depth_prompt?.prompt || "") +
      (d.worldInfo || []).filter((w) => w.enabled !== false).map((w) => `${w.comment || ""}\n${w.content || ""}`).join("\n")
    );
    cachedCardKey = key;
    return cachedCardTokens;
  }

  function getPathStats(path, getCtxMsgsFn) {
    const tailId = path.length ? path[path.length - 1].id : "";
    const key = `${path.length}:${tailId}`;
    if (key === cachedPathKey && cachedPathStats) return cachedPathStats;
    const ctxMsgs = getCtxMsgsFn(path);
    let chat = 0, tool = 0;
    for (const m of ctxMsgs) {
      const txt = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
      if (m.role === "tool" || txt.startsWith("[工具 ")) tool += estTokens(txt);
      else chat += estTokens(txt);
    }
    // Anchor on latest real provider usage.input if available since last compaction
    let lastUsagePrompt = 0, lastUsageIdx = -1;
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].role === "compact") break;
      const u = path[i].role === "assistant" && path[i].usage ? path[i].usage : null;
      if (u && ((u.input || 0) > 0 || (u.cacheRead || 0) > 0)) {
        const isInclusive = u.cacheExclusive === true
          ? false
          : ((u.input || 0) >= (u.cacheRead || 0) && !(u.cacheWrite > 0) && (!u.total || u.total === (u.input || 0) + (u.output || 0)));
        lastUsagePrompt = isInclusive ? (u.input || 0) : (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        lastUsageIdx = i;
        break;
      }
    }
    let deltaAfterUsage = 0;
    if (lastUsageIdx >= 0) {
      for (const n of path.slice(lastUsageIdx)) {
        if (n.role === "assistant") deltaAfterUsage += (n.usage?.output || estTokens(n.text));
        else if (n.role === "user" || n.role === "coedit") deltaAfterUsage += estTokens(n.text);
        else if (n.role === "tool") deltaAfterUsage += estTokens(n.llmContent || n.text);
      }
    }
    cachedPathKey = key;
    cachedPathStats = { chat, tool, msgCount: ctxMsgs.length, anchoredTotal: lastUsagePrompt > 0 ? lastUsagePrompt + deltaAfterUsage : 0, anchored: lastUsagePrompt > 0 };
    return cachedPathStats;
  }

  return {
    compute(sysPrompt, card, path, contextWindow, getCtxMsgsFn) {
      const sys = estTokens(sysPrompt);
      const cardTok = getCardTokens(card);
      const ps = getPathStats(path, getCtxMsgsFn);
      const estSum = Math.max(1, sys + ps.chat + ps.tool);
      const used = ps.anchored ? Math.max(1, ps.anchoredTotal) : estSum;
      const win = Number(contextWindow) || 128000;
      const pctOf = (v) => ((v / estSum) * 100).toFixed(1);
      return {
        window: win, used, est: estSum, anchored: ps.anchored, left: Math.max(0, win - used),
        pct: Math.min(100, (used / win) * 100).toFixed(1), ratio: used / win,
        sys, card: cardTok, cardTokens: cardTok, chat: ps.chat, tool: ps.tool,
        sysPct: pctOf(sys), cardPct: "0.0", chatPct: pctOf(ps.chat), toolPct: pctOf(ps.tool),
        msgCount: ps.msgCount,
      };
    },
    invalidate() { cachedCardKey = ""; cachedPathKey = ""; cachedPathStats = null; },
  };
}

export {
  PROFILE_FIELDS, PROMPT_FIELDS, ALL_TEXT_FIELDS,
  AGENTS_MAX_CHARS, AGENTS_WARN_CHARS, MAX_SCREENSHOTS,
  DEFAULT_MAX_STEPS, MAX_CONSECUTIVE_TOOL_ERRORS, DEFAULT_TOOL_TIMEOUT_MS,
  uid, esc, ellipsize, fmtTime, fieldLabel, posLabel,
  estTokens, pruneForLlm, defaultCanonicalJson, withTimeout,
  renderMarkdown, IncrementalMarkdownStream, myersLineDiff,
  flexFind, extractBalancedJsonObject, summarizeDiffFields,
  splitLegacyTreeByTopBranches, createTokenTracker,
};
