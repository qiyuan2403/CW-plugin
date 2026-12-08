import { esc } from "../kernel/esc.js";
import { buildEndpointModelMetaMap } from "../runtime/model-catalog.js";
import { normalizeApiBaseUrl, sanitizeApiKey } from "../runtime/ai-driver.js";
import { buildCreateCardSystemPrompt, buildDiffCardSystemPrompt } from "../kernel/rphub-prompts.js";
import { effect } from "../runtime/signal.js";
import { fixAndParse, parseFindReplaceDiffs, diffText, compactDiffParts } from "../kernel/patch-engine.js";
import { parseWorldInfoKeysText, normalizeWorldbookPosition } from "../kernel/compat/worldbook.js";
import { applySafeRegex, getRegexParts, normalizeRegexModifiers, isPotentiallyUnsafeRegex } from "../kernel/compat/regex.js";
import { extractCharaDataFromPng, injectCharacterIntoPng, ensurePngBytes, isPngBytes } from "../storage/png-chara.js";
import { compileCardForSillyTavern, buildRphubProtectedPng } from "../kernel/compat/st-compiler.js";
import { runTavilyActiveToolLoop } from "../features/prompt-lab.js";
import { renderUiTemplateString, wrapSandboxPreviewHtml } from "../features/ui-template-engine.js";
import { runInComputeWorker } from "../runtime/compute-worker.js";
import {
  createWorkshopStore,
  getGreetingText,
  addAlternateGreeting,
  promoteGreetingToPrimary,
  deleteAlternateGreeting,
} from "./workshop-store.js";

const $ = (id) => document.getElementById(id);
const setT = (id, v) => { const el = $(id); if (el) el.textContent = String(v ?? ""); };
const setV = (id, v) => { const el = $(id); if (el) el.value = String(v ?? ""); };
const setC = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const sanitizeExportPart = (name, fb = "item") => String(name || fb).replace(/[<>:"/\\|?*\x00-\x1F\s]+/g, "_").slice(0, 48) || fb;

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function syncInputValue(el, val) {
  const s = String(val ?? "");
  if (el && document.activeElement !== el && el.value !== s) el.value = s;
}

const BACKUP_KV_KEYS = [
  ["ui_theme", "ui", "theme"], ["ai_config", "ai", "config"], ["ai_providers", "ai", "providers"],
  ["ws_templates", "ws", "custom_templates"], ["ws_prefs", "ws", "preferences"],
  ["presets_fw", "presets", "frameworks"], ["presets_ext", "presets", "ext_prompts"],
  ["profiles", "profiles", "list"], ["prompt_lab", "prompt_lab", "segments"],
  ["avatar_gallery", "media", "avatar_gallery"], ["seed_list", "media", "seed_list"],
  ["nai_mode", "image", "nai_mode"], ["nai_config", "nai", "config"],
];
const DIFF_FIELDS = [
  ["description", "角色描述"], ["personality", "性格"], ["scenario", "场景"], ["first_mes", "开场白"],
  ["mes_example", "对话示例"], ["creator_notes", "作者备注"], ["system_prompt", "系统提示"], ["post_history_instructions", "后置指令"],
];
const FIELD_MAP = {
  "c-name": "name", "c-desc": "description", "c-personality": "personality", "c-first-mes": "first_mes",
  "c-scenario": "scenario", "c-mes-example": "mes_example", "c-system-prompt": "system_prompt",
  "c-post-history": "post_history_instructions", "c-creator-notes": "creator_notes",
  "c-depth-prompt": "depth_prompt.prompt", "c-depth-val": "depth_prompt.depth", "c-depth-role": "depth_prompt.role",
};
const RX_FLAG_IDS = [["rx-fg", "g"], ["rx-fi", "i"], ["rx-fm", "m"], ["rx-fs", "s"], ["rx-fu", "u"], ["rx-fy", "y"]];
const DEFAULT_PLUGIN_REGISTRY_URL = "https://raw.githubusercontent.com/qiyuan2403/CW-plugin/main/CW-plugin/registry.json";
const DEFAULT_PLUGIN_REGISTRY_MIRROR = "https://cdn.jsdelivr.net/gh/qiyuan2403/CW-plugin@main/CW-plugin/registry.json";
const BETA_PLUGIN_REGISTRY_URL = "https://raw.githubusercontent.com/qiyuan2403/CW-plugin/feat/author-craft-polish/CW-plugin/registry.json";
const BETA_PLUGIN_REGISTRY_MIRROR = "https://cdn.jsdelivr.net/gh/qiyuan2403/CW-plugin@feat/author-craft-polish/CW-plugin/registry.json";

export function remapPluginRegistryItemsForUrl(items = [], registryUrl = "") {
  const list = Array.isArray(items) ? items : [];
  const rawMatch = String(registryUrl || "").match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+?)\/CW-plugin\/registry\.json$/i);
  const cdnMatch = !rawMatch ? String(registryUrl || "").match(/^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@(.+?)\/CW-plugin\/registry\.json$/i) : null;
  const m = rawMatch || cdnMatch;
  if (!m) return list;
  const [, owner, repo, branch] = m;
  if (!branch || branch === "main") return list;
  const rawMainPrefix = `https://raw.githubusercontent.com/${owner}/${repo}/main/`;
  const rawBranchPrefix = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/`;
  const cdnMainPrefix = `https://cdn.jsdelivr.net/gh/${owner}/${repo}@main/`;
  const cdnBranchPrefix = `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/`;
  return list.map((it) => {
    if (!it || typeof it !== "object") return it;
    const nextUrl = String(it.url || "").startsWith(rawMainPrefix)
      ? rawBranchPrefix + String(it.url).slice(rawMainPrefix.length)
      : it.url;
    const nextMirror = String(it.mirrorUrl || "").startsWith(cdnMainPrefix)
      ? cdnBranchPrefix + String(it.mirrorUrl).slice(cdnMainPrefix.length)
      : it.mirrorUrl;
    return { ...it, url: nextUrl, mirrorUrl: nextMirror };
  });
}

export function createImeCompositionGuard(onFieldInput) {
  let composing = false;
  return {
    isComposing: () => composing,
    onCompositionStart() { composing = true; },
    onCompositionEnd(target) {
      composing = false;
      if (target) onFieldInput(target, { fromCompositionEnd: true });
    },
    onInput(event) {
      if (composing || event?.isComposing) return false;
      if (event?.target) onFieldInput(event.target, { fromCompositionEnd: false });
      return true;
    },
  };
}

export async function mountSignalRenderer({ kernel, plugins, aiConfigSignal, store: externalStore = null }) {
  const store = externalStore || createWorkshopStore({ kernel, aiConfigSignal });
  await store.hydratePersistedStore();

  const {
    metaList, activeId, activeCard, activeTab, activeStab, mode, drawerOpen,
    filterText, pendingDiffs, diffTargets, theme, apiStatus,
    wiFilter, rxFilter, wiPage, rxPage, customWiPageSize, customRxPageSize,
    viewportTick, editingWiIndex, editingRxIndex, editingUiIndex, activeGreetingIdx, cardOrderSignal,
  } = store;
  const flushPendingFieldCommit = () => store.flushPendingFieldCommit();
  const queueFieldCommit = (f, v) => store.queueFieldCommit(f, v);
  const selectCardById = (id) => store.selectCardById(id);
  const refreshList = (id) => store.refreshList(id);

  let pendingDiffCardId = null, confirmCallback = null, avatarRenderToken = 0;
  let aiAbort = null, syncTimer = null, resizeTimer = null;
  let remoteRegistryItems = [];
  let selectiveExportState = { kind: "world", items: [], selected: [] };
  const avatarObjectUrls = new Map();

  async function readBlobBytes(hash) {
    if (!hash) return null;
    try {
      const rec = await kernel.blobs?.get(hash);
      if (rec?.data) return rec.data instanceof Blob ? new Uint8Array(await rec.data.arrayBuffer()) : new Uint8Array(rec.data);
    } catch {}
    const cached = await kernel.kv.get("blobs_cache", hash);
    return Array.isArray(cached) && cached.length ? new Uint8Array(cached) : null;
  }

  const avatarUrlPending = new Map();
  async function resolveAvatarUrl(hash) {
    if (!hash) return "";
    if (avatarObjectUrls.has(hash)) {
      const hit = avatarObjectUrls.get(hash);
      avatarObjectUrls.delete(hash);
      avatarObjectUrls.set(hash, hit);
      return hit;
    }
    if (avatarUrlPending.has(hash)) return avatarUrlPending.get(hash);
    const p = (async () => {
      const bytes = await readBlobBytes(hash);
      if (!bytes) return "";
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      avatarObjectUrls.set(hash, url);
      if (avatarObjectUrls.size > 64) {
        const oldestKey = avatarObjectUrls.keys().next().value;
        const oldestUrl = avatarObjectUrls.get(oldestKey);
        avatarObjectUrls.delete(oldestKey);
        if (oldestUrl) { try { URL.revokeObjectURL(oldestUrl); } catch {} }
      }
      return url;
    })().finally(() => avatarUrlPending.delete(hash));
    avatarUrlPending.set(hash, p);
    return p;
  }

  function toast(msg, type = "info") {
    const wrap = $("toast-wrap");
    if (!wrap) return;
    const text = String(msg ?? "");
    const existing = [...wrap.children].find((n) => n.textContent === text);
    if (existing) { clearTimeout(existing._toastTimer); existing._toastTimer = setTimeout(() => existing.remove(), 2200); return; }
    while (wrap.children.length >= 2) { clearTimeout(wrap.firstElementChild._toastTimer); wrap.firstElementChild.remove(); }
    const el = document.createElement("div");
    el.className = `toast ${type === "error" || type === "err" ? "toast-err" : type === "success" ? "toast-ok" : ""}`;
    el.textContent = text;
    wrap.appendChild(el);
    el._toastTimer = setTimeout(() => el.remove(), 2200);
  }
  store.setToastHandler(toast);

  const modelsEndpoint = (u) => { const s = normalizeApiBaseUrl(u); return !s ? "" : `${s}/models`; };
  const currentActiveModel = (cfg) => cfg.slots?.[cfg.slot || "balanced"] || cfg.model || "未选择模型";
  const openModal = (id) => $(id)?.classList.add("open");
  const modalSnapshots = new Map();
  const serializeModalInputs = (id) => {
    const root = $(id);
    if (!root) return "";
    return [...root.querySelectorAll("input, textarea, select")]
      .map((el) => `${el.id || el.name || ""}:${el.type === "checkbox" || el.type === "radio" ? el.checked : el.value}`)
      .join("\u0001");
  };
  const captureModalSnapshot = (id) => { if (id) modalSnapshots.set(id, serializeModalInputs(id)); };
  const isModalDirty = (id) => modalSnapshots.has(id) && modalSnapshots.get(id) !== serializeModalInputs(id);
  const closeModal = (id) => {
    if (id) {
      modalSnapshots.delete(id);
      $(id)?.classList.remove("open");
      document.dispatchEvent(new CustomEvent("cw:modal-closed", { detail: { id } }));
    } else {
      modalSnapshots.clear();
      document.querySelectorAll(".modal-backdrop.open").forEach((m) => {
        m.classList.remove("open");
        document.dispatchEvent(new CustomEvent("cw:modal-closed", { detail: { id: m.id } }));
      });
    }
  };
  const dismissModal = (id, { confirmDirty = false } = {}) => {
    if (!id) return false;
    if (confirmDirty && (id === "modal-wi" || id === "modal-rx") && isModalDirty(id)) {
      if (typeof window !== "undefined" && typeof window.confirm === "function") {
        if (!window.confirm("当前编辑内容尚未保存，确定放弃修改并关闭弹窗吗？")) return false;
      }
    }
    if (id === "modal-wi") editingWiIndex.set(-1);
    else if (id === "modal-rx") editingRxIndex.set(-1);
    else if (id === "modal-ui") editingUiIndex.set(-1);
    closeModal(id);
    return true;
  };
  const closeDropdowns = (except = null) => document.querySelectorAll(".dropdown.open").forEach((w) => { if (w !== except) w.classList.remove("open"); });
  const askConfirm = (title, message, onOk) => { setT("confirm-title", title || "确认操作"); setT("confirm-msg", message || ""); confirmCallback = onOk; openModal("modal-confirm"); };

  function populateModelSelects(cfg) {
    const models = Array.isArray(cfg.models) ? cfg.models : [];
    for (const [elId, slotKey, infoId] of [["s-mq", "quality", "mi-q"], ["s-mb", "balanced", "mi-b"], ["s-mf", "fast", "mi-f"]]) {
      const sel = $(elId);
      if (sel) {
        const curVal = cfg.slots?.[slotKey] || cfg.model || "", list = models.length ? models : (curVal ? [curVal] : []);
        sel.innerHTML = list.map((m) => `<option value="${esc(m)}"${m === curVal ? " selected" : ""}>${esc(m)}</option>`).join("") || '<option value="">请先获取模型列表</option>';
      }
      setT(infoId, cfg.slots?.[slotKey] || "未设置");
    }
    for (const [auxId, defaultLabel] of [["ui-analyze-model", "自动：当前主模型"], ["s-ext-model", "(使用当前选中的模型)"]]) {
      const auxSel = $(auxId);
      if (auxSel) {
        const curAux = auxSel.value || "";
        const opts = [...new Set([...models, ...(curAux ? [curAux] : [])])];
        auxSel.innerHTML = `<option value="">${defaultLabel}</option>` + opts.map((m) => `<option value="${esc(m)}"${m === curAux ? " selected" : ""}>${esc(m)}</option>`).join("");
      }
    }
  }

  const resolvePageSize = (el, raw) => { const n = Number(raw); return Number.isFinite(n) && n >= 1 && n <= 500 ? Math.floor(n) : ((el?.clientHeight || 0) >= 52 ? Math.max(3, Math.floor(el.clientHeight / 52)) : 8); };

  function renderFilters(kind, opts, sig) {
    const box = $(`${kind}-filter-checks`);
    if (!box) return;
    const active = sig();
    box.innerHTML = opts.map(([v, l]) => `<label class="chk-row"><input class="checkbox" type="checkbox" data-${kind}-filter="${v}"${active.has(v) ? " checked" : ""}><span>${l}</span></label>`).join("");
    const cnt = $(`${kind}-filter-count`), clr = $(`${kind}-filter-clear`);
    if (cnt) { cnt.textContent = active.size ? String(active.size) : ""; cnt.classList.toggle("hidden", !active.size); }
    if (clr) clr.classList.toggle("hidden", !active.size);
  }
  const renderWIFilters = () => renderFilters("wi", [["constant", "常驻"], ["selective", "选择性触发"], ["useRegex", "正则匹配"], ["enabled", "已启用"], ["disabled", "已关闭"]], wiFilter);
  const renderRXFilters = () => renderFilters("rx", [["enabled", "已启用"], ["disabled", "已停用"], ["markdownOnly", "仅 Markdown"], ["promptOnly", "仅提示词"]], rxFilter);
  const getRxModalFlags = () => RX_FLAG_IDS.filter(([id]) => $(id)?.checked).map(([, f]) => f).join("");

  async function runRxTest() {
    const pattern = $("rx-e-find")?.value || "", replacement = $("rx-e-replace")?.value ?? "", input = $("rx-test-input")?.value || "";
    const errEl = $("rx-test-error");
    if (errEl) { errEl.textContent = ""; errEl.style.display = "none"; }
    if (!pattern) return setT("rx-test-count", "请先输入正则表达式");
    try {
      const parsed = getRegexParts(pattern);
      const hasLit = /^\/[\s\S]*\/([gimsuy]*)$/.test(String(pattern).trim());
      const flags = hasLit ? parsed.flags : (getRxModalFlags() || parsed.flags || "g");
      const mod = normalizeRegexModifiers(parsed.pattern, flags);
      if (isPotentiallyUnsafeRegex(mod.pattern)) throw new Error("检测到潜在高回溯风险的正则模式");
      new RegExp(mod.pattern, mod.flags);
      // Execute live regex matching inside hard-timeout Blob Worker (terminates without main-thread fallback on runaway backtracking)
      const evalRes = await runInComputeWorker(
        ({ pat, flg, rep, txt }) => {
          const gFlags = flg.includes("g") ? flg : flg + "g";
          const matches = txt.match(new RegExp(pat, gFlags)) || [];
          const replaced = txt.replace(new RegExp(pat, flg || "g"), rep);
          return { count: matches.length, replaced };
        },
        { pat: mod.pattern, flg: mod.flags, rep: replacement, txt: input },
        ({ pat, flg, txt }) => {
          const gFlags = flg.includes("g") ? flg : flg + "g";
          return { count: (txt.match(new RegExp(pat, gFlags)) || []).length, replaced: null };
        },
        { timeoutMs: 1200 }
      );
      setT("rx-test-count", `命中 ${evalRes.count} 处`);
      if ($("rx-test-result-wrap")) $("rx-test-result-wrap").style.display = "";
      const safeOut = applySafeRegex(input, { findRegex: pattern, flags, replaceString: replacement, disabled: false });
      setT("rx-test-result", safeOut);
    } catch (err) {
      if (errEl) { errEl.textContent = `正则执行错误：${err.message}`; errEl.style.display = ""; }
      setT("rx-test-count", "");
    }
  }

  function openSelectiveExportModal(kind) {
    const card = activeCard.peek();
    if (!card) return;
    const items = kind === "world" ? (card.data?.worldInfo || []) : kind === "regex" ? (card.data?.regexScripts || []) : (card.data?.uiTemplates || []);
    const label = kind === "world" ? "世界书条目" : kind === "regex" ? "正则脚本" : "UI 模板";
    if (!items.length) return toast(`当前角色卡暂无${label}`, "error");
    selectiveExportState = { kind, items, selected: items.map(() => true) };
    setT("select-export-head", `选择性导出${label}（共 ${items.length} 项）`);
    renderSelectiveExportBody();
    openModal("modal-ui-export");
  }

  function renderSelectiveExportBody() {
    const box = $("ui-export-body");
    if (!box) return;
    const { kind, items, selected } = selectiveExportState;
    box.innerHTML = `<div style="display:flex;flex-direction:column;gap:6px;">${items.map((item, idx) => {
      const name = kind === "world" ? (item.comment || item.name || item.keys?.[0] || `世界书条目 #${idx + 1}`) : kind === "regex" ? (item.scriptName || item.name || `正则脚本 #${idx + 1}`) : (item.name || `UI 模板 #${idx + 1}`);
      const sub = kind === "world" ? `关键词: ${(item.keys || []).slice(0, 4).join("、") || "无"}` : kind === "regex" ? (item.findRegex || item.regex || "") : `${String(item.htmlTemplate || item.html || "").length} 字符`;
      return `<label class="chk-row" style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-sm);background:var(--bg-inset);align-items:flex-start;"><input class="checkbox" type="checkbox" data-sel-exp-idx="${idx}" ${selected[idx] ? "checked" : ""} /><div style="min-width:0;flex:1;"><div style="font-size:13px;font-weight:600;">${esc(name)}</div><div style="font-size:11px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(sub)}</div></div></label>`;
    }).join("")}</div>`;
  }

  function sortMetaByCustomOrder(items) {
    const order = cardOrderSignal();
    if (!order.length) return items;
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...items].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function renderSidebarWindow(container) {
    const st = container.__cwVirtState;
    if (!st) return;
    const { items, currentId } = st, H = 54, useVirtual = items.length > 24;
    const startIdx = useVirtual ? Math.max(0, Math.floor((container.scrollTop || 0) / H) - 6) : 0;
    const endIdx = useVirtual ? Math.min(items.length, Math.ceil(((container.scrollTop || 0) + (container.clientHeight || 600)) / H) + 6) : items.length;
    const existing = new Map();
    for (const node of [...container.children]) if (node.dataset?.cardId) existing.set(node.dataset.cardId, node);
    const frag = document.createDocumentFragment(), keep = new Set();
    const addSpacer = (tag, px) => { const s = document.createElement("div"); s.dataset.virtSpacer = tag; s.style.cssText = `height:${px}px;flex-shrink:0;`; frag.appendChild(s); };
    if (useVirtual && startIdx > 0) addSpacer("top", startIdx * H);
    for (let i = startIdx; i < endIdx; i++) {
      const m = items[i];
      keep.add(m.id);
      let row = existing.get(m.id);
      if (!row) {
        row = document.createElement("div"); row.className = "sidebar-item"; row.dataset.cardId = m.id; row.draggable = true;
        row.innerHTML = `<div class="avatar"><span></span></div><div class="sidebar-item-name"></div><button class="btn btn-g btn-icon btn-xs" data-del-card="${esc(m.id)}" type="button" title="删除" style="opacity:.45">×</button>`;
      }
      row.classList.toggle("active", m.id === currentId);
      const avWrap = row.querySelector(".avatar"), av = row.querySelector(".avatar span"), nm = row.querySelector(".sidebar-item-name");
      if (av && av.textContent !== (m.name || "未").slice(0, 1)) av.textContent = (m.name || "未").slice(0, 1);
      row.dataset.avatarHash = m.avatarHash || "";
      if (avWrap) {
        const th = avWrap.querySelector("img");
        if (m.avatarHash) {
          const wantHash = m.avatarHash;
          resolveAvatarUrl(wantHash).then((url) => {
            if (!url || row.dataset.avatarHash !== wantHash) return;
            let img = avWrap.querySelector("img");
            if (!img) { img = document.createElement("img"); img.style.cssText = "width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;"; avWrap.appendChild(img); }
            img.src = url; if (av) av.style.display = "none";
          });
        } else { th?.remove(); if (av) av.style.display = ""; }
      }
      if (nm && nm.textContent !== (m.name || "未命名角色")) nm.textContent = m.name || "未命名角色";
      frag.appendChild(row);
    }
    if (useVirtual && endIdx < items.length) addSpacer("bottom", (items.length - endIdx) * H);
    for (const [id, node] of existing) if (!keep.has(id)) node.remove();
    container.replaceChildren(frag);
  }

  function reconcileSidebar(container, rawItems, currentId) {
    if (!container) return;
    container.__cwVirtState = { items: sortMetaByCustomOrder(rawItems), currentId };
    if (!container.__cwVirtBound) {
      container.__cwVirtBound = true;
      let raf = false, dragCardId = null;
      container.addEventListener("scroll", () => { if (!raf) { raf = true; requestAnimationFrame(() => { raf = false; renderSidebarWindow(container); }); } }, { passive: true });
      container.addEventListener("dragstart", (ev) => {
        const row = ev.target.closest(".sidebar-item[data-card-id]");
        if (!row) return;
        dragCardId = row.dataset.cardId; row.style.opacity = "0.5";
        try { ev.dataTransfer.setData("text/plain", dragCardId); ev.dataTransfer.effectAllowed = "move"; } catch {}
      });
      container.addEventListener("dragend", (ev) => { const r = ev.target.closest(".sidebar-item[data-card-id]"); if (r) r.style.opacity = ""; dragCardId = null; });
      container.addEventListener("dragover", (ev) => { const r = ev.target.closest(".sidebar-item[data-card-id]"); if (dragCardId && r && r.dataset.cardId !== dragCardId) ev.preventDefault(); });
      container.addEventListener("drop", async (ev) => {
        const target = dragCardId && ev.target.closest(".sidebar-item[data-card-id]");
        if (!target || target.dataset.cardId === dragCardId) return;
        ev.preventDefault();
        const ids = (container.__cwVirtState?.items || []).map((x) => x.id);
        const fromIdx = ids.indexOf(dragCardId), toIdx = ids.indexOf(target.dataset.cardId);
        if (fromIdx < 0 || toIdx < 0) return;
        ids.splice(toIdx, 0, ...ids.splice(fromIdx, 1));
        cardOrderSignal.set(ids);
        await kernel.kv.set("ui", "card_order", ids);
        toast("已更新角色排序", "info");
      });
    }
    renderSidebarWindow(container);
  }

  function renderPagedList({ kind, items, filterSig, pageSig, sizeSig, matchFn, rowFn }) {
    const listEl = $(`${kind}-list`);
    if (!listEl) return;
    const activeF = filterSig ? filterSig() : null;
    const matched = items.map((item, idx) => [item, idx]).filter(([item]) => !activeF?.size || matchFn(item, activeF));
    if ($(`${kind}-empty`)) $(`${kind}-empty`).style.display = items.length ? "none" : "";
    if ($(`${kind}-filter-empty`)) $(`${kind}-filter-empty`).style.display = items.length && !matched.length ? "" : "none";
    let slice = matched;
    if (pageSig) {
      const pageSize = resolvePageSize(listEl, sizeSig()), totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
      const curPage = Math.min(Math.max(1, pageSig.peek()), totalPages);
      if (curPage !== pageSig.peek()) pageSig.set(curPage);
      const pagerEl = $(`${kind}-pagination`);
      if (pagerEl) {
        pagerEl.classList.toggle("hidden", totalPages <= 1);
        pagerEl.innerHTML = totalPages <= 1 ? "" : `<button class="btn btn-o btn-sm" type="button" data-page-kind="${kind}" data-page-to="${curPage - 1}"${curPage <= 1 ? " disabled" : ""}>上一页</button><span class="pg-status">${curPage} / ${totalPages} 页 · 共 ${matched.length} 条</span><button class="btn btn-o btn-sm" type="button" data-page-kind="${kind}" data-page-to="${curPage + 1}"${curPage >= totalPages ? " disabled" : ""}>下一页</button>`;
      }
      slice = matched.slice((curPage - 1) * pageSize, curPage * pageSize);
    }
    const frag = document.createDocumentFragment();
    slice.forEach(([item, idx]) => frag.appendChild(rowFn(item, idx)));
    listEl.replaceChildren(frag);
  }

  const makeEntryRow = ({ disabled, attr, idx, draggable, title, sub, badge }) => {
    const row = document.createElement("div");
    row.className = `entry-row${disabled ? " disabled" : ""}`;
    row.dataset[attr] = String(idx);
    if (draggable) row.draggable = true;
    row.innerHTML = `<div class="entry-body"><div class="entry-title">${esc(title)}</div><div class="entry-sub">${esc(sub)}</div></div><span class="badge" style="flex-shrink:0;align-self:center;font-size:10px;opacity:.75">${badge}</span>`;
    return row;
  };

  const renderWorldbookList = (card) => renderPagedList({
    kind: "wi", items: card?.data?.worldInfo || [], filterSig: wiFilter, pageSig: wiPage, sizeSig: customWiPageSize,
    matchFn: (e, f) => (!f.has("constant") || e.constant) && (!f.has("selective") || e.selective) && (!f.has("useRegex") || e.use_regex || e.useRegex) && (!f.has("enabled") || e.enabled !== false) && (!f.has("disabled") || e.enabled === false),
    rowFn: (e, idx) => makeEntryRow({ disabled: e.enabled === false, attr: "editWi", idx, draggable: true, title: e.comment || `条目 #${idx + 1}`, sub: `${Array.isArray(e.keys) && e.keys.length ? e.keys.join(", ") : "无关键词"} · ${(e.content || "").length} 字`, badge: e.constant ? "常驻" : e.enabled === false ? "关闭" : "触发" }),
  });
  const renderRegexList = (card) => renderPagedList({
    kind: "rx", items: card?.data?.regexScripts || [], filterSig: rxFilter, pageSig: rxPage, sizeSig: customRxPageSize,
    matchFn: (r, f) => { const dis = !!(r.disabled || r.enabled === false); return (!f.has("enabled") || !dis) && (!f.has("disabled") || dis) && (!f.has("markdownOnly") || r.markdownOnly) && (!f.has("promptOnly") || r.promptOnly); },
    rowFn: (r, idx) => { const dis = !!(r.disabled || r.enabled === false); return makeEntryRow({ disabled: dis, attr: "editRx", idx, draggable: true, title: r.name || r.scriptName || `正则 #${idx + 1}`, sub: r.regex || r.findRegex || "未设置正则", badge: dis ? "停用" : "启用" }); },
  });
  const renderUiTemplateList = (card) => {
    const items = card?.data?.uiTemplates || [];
    const targetSel = $("ui-target");
    if (targetSel) {
      const prev = targetSel.value;
      targetSel.innerHTML = items.length
        ? items.map((u, idx) => `<option value="${idx}"${String(idx) === prev ? " selected" : ""}>#${idx + 1} ${esc(u.name || `模板 #${idx + 1}`)}</option>`).join("")
        : '<option value="">暂无可改造模板</option>';
    }
    return renderPagedList({
      kind: "ui", items,
      rowFn: (u, idx) => makeEntryRow({ disabled: u.enabled === false, attr: "editUi", idx, title: u.name || `模板 #${idx + 1}`, sub: u.description || "RP-Hub UI 模板", badge: u.enabled === false ? "停用" : "启用" }),
    });
  };

  let editingWiCardId = null, editingRxCardId = null, editingUiCardId = null;

  const isDesktopWiSplit = () => typeof window !== "undefined" && window.innerWidth >= 1024;

  function openWiEditor(idx) {
    const card = activeCard.peek(), e = card?.data?.worldInfo?.[idx];
    if (!e) return;
    editingWiIndex.set(idx);
    editingWiCardId = card.id;
    const keysText = Array.isArray(e.keys) ? e.keys.join(", ") : String(e.keyInput || "");
    const norm = normalizeWorldbookPosition(e.position, 1), normPos = String({ before_char: "0", after_char: "1", at_depth: "4" }[norm] ?? norm);
    setT("wi-e-idx", `#${idx + 1}`);
    setC("wi-e-enabled", e.enabled !== false); setC("wi-e-const", e.constant); setC("wi-e-sel", e.selective !== false);
    setC("wi-e-regex", e.useRegex || e.use_regex); setC("wi-e-use-probability", (e.useProbability ?? e.use_probability) !== false); setC("wi-e-overflow", e.overflowAlert ?? e.overflow_alert);
    setV("wi-e-comment", e.comment || e.name || ""); setV("wi-e-keys", keysText); setV("wi-e-content", e.content || "");
    if ($("wi-e-pos")) $("wi-e-pos").value = [...$("wi-e-pos").options].some((o) => o.value === normPos) ? normPos : "1";
    setV("wi-e-order", e.insertion_order ?? e.order ?? 100); setV("wi-e-prob", e.probability ?? 100);
    setV("wi-e-depth", e.depth ?? 4); setV("wi-e-scan-depth", e.scanDepth ?? e.scan_depth ?? 2);
    setV("wi-e-group", e.group || ""); setV("wi-e-ctxpct", e.contextPercent ?? e.context_percent ?? 100); setV("wi-e-budget", e.budgetCap ?? e.budget_cap ?? 0);

    const detailWrap = $("wi-detail"), detailEmpty = $("wi-detail-empty"), detailEditor = $("wi-detail-editor");
    if (isDesktopWiSplit() && detailWrap && detailEditor && getComputedStyle(detailWrap).display !== "none") {
      detailEmpty?.classList.add("hidden"); detailEditor.classList.remove("hidden");
      detailEditor.innerHTML = `<div class="flex items-c justify-b gap-8" style="margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--bd)"><div class="flex items-c gap-8"><span class="badge mono">#${idx + 1}</span><strong style="font-size:14px">${esc(e.comment || e.name || "未命名条目")}</strong></div><div class="flex items-c gap-6"><button type="button" class="btn btn-g btn-xs" id="wi-split-modal-btn">完整弹窗</button><button type="button" class="btn btn-err btn-xs" id="wi-split-del-btn">删除</button><button type="button" class="btn btn-p btn-xs" id="wi-split-save-btn">保存条目</button></div></div>
        <div class="flex flex-col" style="gap:10px">
          <div class="form-row-h"><span style="font-size:13px;font-weight:700">启用此条目</span><input class="toggle toggle-sm" id="wi-sp-enabled" type="checkbox" ${e.enabled !== false ? "checked" : ""}></div>
          <div class="form-row"><label class="lbl">标题 / 备注</label><input class="input input-sm" id="wi-sp-comment" type="text" value="${esc(e.comment || e.name || "")}"></div>
          <div class="form-row"><label class="lbl">触发关键词（逗号分隔）</label><input class="input input-sm mono" id="wi-sp-keys" type="text" value="${esc(keysText)}"></div>
          <div class="grid-2" style="gap:8px">
            <div class="form-row"><label class="lbl">插入位置</label><select class="select select-sm" id="wi-sp-pos"><option value="system_top" ${normPos === "system_top" ? "selected" : ""}>系统顶部</option><option value="global_note" ${normPos === "global_note" ? "selected" : ""}>全局备注</option><option value="0" ${normPos === "0" ? "selected" : ""}>角色前</option><option value="1" ${normPos === "1" ? "selected" : ""}>角色后</option><option value="4" ${normPos === "4" ? "selected" : ""}>按深度</option><option value="user_top" ${normPos === "user_top" ? "selected" : ""}>用户消息顶部</option><option value="assistant_top" ${normPos === "assistant_top" ? "selected" : ""}>AI消息顶部</option></select></div>
            <div class="form-row"><label class="lbl">排序权重</label><input class="input input-sm mono" id="wi-sp-order" type="number" value="${esc(String(e.insertion_order ?? e.order ?? 100))}"></div>
          </div>
          <div class="flex items-c gap-12" style="font-size:12px"><label class="flex items-c gap-4"><input type="checkbox" id="wi-sp-const" ${e.constant ? "checked" : ""}> 常驻触发</label><label class="flex items-c gap-4"><input type="checkbox" id="wi-sp-regex" ${e.useRegex || e.use_regex ? "checked" : ""}> 正则匹配</label></div>
          <div class="form-row"><label class="lbl">条目内容</label><textarea class="textarea" id="wi-sp-content" rows="10" style="min-height:200px">${esc(e.content || "")}</textarea></div>
        </div>`;
      detailEditor.querySelector("#wi-split-modal-btn")?.addEventListener("click", () => {
        setC("wi-e-enabled", !!detailEditor.querySelector("#wi-sp-enabled")?.checked);
        setV("wi-e-comment", detailEditor.querySelector("#wi-sp-comment")?.value ?? "");
        setV("wi-e-keys", detailEditor.querySelector("#wi-sp-keys")?.value ?? "");
        setC("wi-e-const", !!detailEditor.querySelector("#wi-sp-const")?.checked);
        setC("wi-e-regex", !!detailEditor.querySelector("#wi-sp-regex")?.checked);
        setV("wi-e-order", detailEditor.querySelector("#wi-sp-order")?.value ?? "100");
        setV("wi-e-content", detailEditor.querySelector("#wi-sp-content")?.value ?? "");
        const spPos = detailEditor.querySelector("#wi-sp-pos")?.value;
        if ($("wi-e-pos") && spPos !== undefined) $("wi-e-pos").value = spPos;
        captureModalSnapshot("modal-wi");
        openModal("modal-wi");
      });
      const editorCardId = card.id, targetUid = e.uid != null ? String(e.uid) : (e.id != null ? String(e.id) : null);
      const sigOf = (x) => `${x.comment || x.name || ""}\u0000${x.content || ""}\u0000${Array.isArray(x.keys) ? x.keys.join(", ") : String(x.keyInput || "")}`;
      let targetSig = sigOf(e);
      const resolveLiveIdx = (list) => {
        if (targetUid !== null) { const byUid = list.findIndex((x) => (x?.uid != null && String(x.uid) === targetUid) || (x?.id != null && String(x.id) === targetUid)); if (byUid >= 0) return byUid; }
        return list[idx] && sigOf(list[idx]) === targetSig ? idx : list.findIndex((x) => x && sigOf(x) === targetSig);
      };
      detailEditor.querySelector("#wi-split-del-btn")?.addEventListener("click", () => {
        const c = activeCard.peek();
        if (!c || c.id !== editorCardId) return toast("已切换角色，请重新选择条目", "error");
        const liveIdx = resolveLiveIdx(c.data.worldInfo || []);
        if (liveIdx < 0) return toast("该条目已被移除，请刷新列表", "error");
        const entryTitle = c.data.worldInfo?.[liveIdx]?.comment || c.data.worldInfo?.[liveIdx]?.name || `#${liveIdx + 1}`;
        askConfirm("删除世界书条目", `确定删除世界书条目「${entryTitle}」？此操作不可撤销。`, async () => {
          const cur = activeCard.peek();
          if (!cur || cur.id !== editorCardId) return toast("已切换角色，请重新选择条目", "error");
          const curIdx = resolveLiveIdx(cur.data.worldInfo || []);
          if (curIdx < 0) return toast("该条目已被移除，请刷新列表", "error");
          await store.mutateActiveCard([{ type: "worldbook", action: "delete", index: curIdx }], { reason: "wi-delete", toastMsg: "已删除世界书条目" });
          editingWiIndex.set(-1); detailEditor.classList.add("hidden"); detailEmpty?.classList.remove("hidden");
        });
      });
      detailEditor.querySelector("#wi-split-save-btn")?.addEventListener("click", async () => {
        const c = activeCard.peek();
        if (!c || c.id !== editorCardId) return toast("已切换角色，请重新选择条目", "error");
        const liveIdx = resolveLiveIdx(c.data.worldInfo || []);
        if (liveIdx < 0) return toast("该条目已被删除或变更，已阻止误覆写", "error");
        const useRx = !!detailEditor.querySelector("#wi-sp-regex")?.checked;
        const rawPos = detailEditor.querySelector("#wi-sp-pos")?.value ?? "1";
        const mappedPos = { "0": "before_char", "1": "after_char", "4": "at_depth" }[rawPos] ?? rawPos;
        const entryPatch = {
          enabled: !!detailEditor.querySelector("#wi-sp-enabled")?.checked,
          comment: detailEditor.querySelector("#wi-sp-comment")?.value || "",
          keys: parseWorldInfoKeysText(detailEditor.querySelector("#wi-sp-keys")?.value || "", useRx),
          content: detailEditor.querySelector("#wi-sp-content")?.value || "",
          constant: !!detailEditor.querySelector("#wi-sp-const")?.checked,
          useRegex: useRx,
          position: mappedPos,
          order: Number(detailEditor.querySelector("#wi-sp-order")?.value || 100),
        };
        const updated = await store.mutateActiveCard([{ type: "worldbook", action: "update", index: liveIdx, entry: entryPatch }], { reason: "wi-edit", toastMsg: "世界书条目已保存" });
        if (updated?.data?.worldInfo?.[liveIdx]) targetSig = sigOf(updated.data.worldInfo[liveIdx]);
      });
      return;
    }
    captureModalSnapshot("modal-wi");
    openModal("modal-wi");
  }

  function openRxEditor(idx) {
    const card = activeCard.peek(), r = card?.data?.regexScripts?.[idx];
    if (!r) return;
    editingRxIndex.set(idx);
    editingRxCardId = card.id;
    setT("rx-e-idx", `#${idx + 1}`);
    setC("rx-e-disabled", !(r.disabled || r.enabled === false));
    setV("rx-e-name", r.name || r.scriptName || ""); setV("rx-e-find", r.regex || r.findRegex || ""); setV("rx-e-replace", r.replacement ?? r.replaceString ?? "");
    const fl = String(r.flags || "g"), pl = Array.isArray(r.placement) ? r.placement.map(Number) : [2], md = !!(r.markdownOnly ?? r.markdown_only);
    RX_FLAG_IDS.forEach(([id, c]) => setC(id, fl.includes(c)));
    setC("rx-p1", pl.includes(1)); setC("rx-p2", pl.includes(2)); setC("rx-md", md);
    setC("rx-po", !!(r.promptOnly ?? r.prompt_only) && !md); setC("rx-re", r.runOnEdit ?? r.run_on_edit);
    setV("rx-mind", (r.minDepth ?? r.min_depth) != null ? (r.minDepth ?? r.min_depth) : "");
    setV("rx-maxd", (r.maxDepth ?? r.max_depth) != null ? (r.maxDepth ?? r.max_depth) : "");
    captureModalSnapshot("modal-rx");
    openModal("modal-rx");
  }

  function openUiEditor(idx) {
    const card = activeCard.peek(), u = card?.data?.uiTemplates?.[idx];
    if (!u) return;
    editingUiIndex.set(idx);
    editingUiCardId = card.id;
    const varsObj = u.initialVariableState || u.variableState || {};
    setT("ui-e-idx", `#${idx + 1}`); setC("ui-e-enabled", u.enabled !== false); setV("ui-e-name", u.name || "");
    setV("ui-e-scope", u.scope === "global" ? "global" : "character"); setV("ui-e-placement", u.placement === "top" ? "top" : "bottom");
    setV("ui-e-order", u.order ?? 100); setV("ui-e-html", u.htmlTemplate || u.html || "");
    setV("ui-e-vars", JSON.stringify(varsObj, null, 2)); setT("ui-e-var-count", `${Object.keys(varsObj || {}).length} 个变量`);
    setV("ui-e-schema", typeof u.variableSchema === "string" ? u.variableSchema : JSON.stringify(u.variableSchema || "", null, 2));
    openModal("modal-ui");
  }

  function renderPluginList() {
    const box = $("plugin-runtime-list");
    if (!box) return;
    const ids = plugins.list ? plugins.list() : [];
    box.innerHTML = !ids.length
      ? '<div class="muted" style="font-size:13px;">暂未安装扩展模块。可在上方拉取清单一键安装。</div>'
      : ids.map((st) => `<div class="entry-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:default;"><div class="entry-main" style="flex:1;min-width:0;"><div class="entry-title" style="white-space:normal;word-break:break-word;line-height:1.35;">${esc(st.id)}</div><div class="entry-sub" style="white-space:normal;word-break:break-word;line-height:1.4;margin-top:2px;${st.lastError ? "color:var(--err);" : ""}">${st.lastError ? `加载失败：${esc(st.lastError)}` : (st.active ? "已启用" : "已停用")}${st.sandboxed ? " · 沙盒隔离" : " · 工作台扩展"}</div></div><div style="display:flex;gap:6px;flex-shrink:0;"><button class="btn btn-o btn-sm" data-toggle-plugin="${esc(st.id)}">${st.active ? "停用" : "启用"}</button><button class="btn btn-o btn-sm" data-remove-plugin="${esc(st.id)}" style="color:var(--err);">卸载</button></div></div>`).join("");
  }

  const toJsDelivrFallback = (rawUrl) => {
    if (/^\.?\/CW-plugin\/registry\.json$/i.test(String(rawUrl || "").trim())) return DEFAULT_PLUGIN_REGISTRY_MIRROR;
    const knownSuffix = String(rawUrl || "").match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+?)\/(CW-plugin\/[^?#]+)$/i);
    if (knownSuffix) return `https://cdn.jsdelivr.net/gh/${knownSuffix[1]}/${knownSuffix[2]}@${knownSuffix[3]}/${knownSuffix[4]}`;
    const m = String(rawUrl || "").match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
    return m ? `https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${m[4]}` : "";
  };

  async function fetchTextWithFallback(primaryUrl, mirrorUrl = "") {
    let lastErr = null;
    for (const u of [primaryUrl, mirrorUrl || toJsDelivrFallback(primaryUrl)].filter(Boolean)) {
      try { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return { text: await r.text(), usedUrl: u }; } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error("拉取失败");
  }

  function renderRemoteRegistryList() {
    const box = $("plugin-registry-list");
    if (!box) return;
    if (!remoteRegistryItems.length) { box.innerHTML = ""; return; }
    const installedIds = new Set((plugins.list ? plugins.list() : []).map((p) => p.id));
    box.innerHTML = remoteRegistryItems.map((it, idx) => `<div class="entry-row" style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;cursor:default;padding:10px 8px;"><div class="entry-main" style="flex:1;min-width:0;"><div class="entry-title" style="white-space:normal;word-break:break-word;line-height:1.35;">${esc(it.name || it.id)} <span class="muted" style="font-weight:400;font-size:11px;">v${esc(it.version || "1.0.0")} · ${it.mode === "sandbox" ? "沙盒" : "主壳"}</span></div><div class="entry-sub" style="white-space:normal;word-break:break-word;line-height:1.45;margin-top:3px;">${esc(it.description || "")}</div></div><div style="display:flex;gap:6px;flex-shrink:0;padding-top:2px;"><button class="btn btn-o btn-sm" type="button" data-install-remote-plugin="${idx}">${installedIds.has(it.id) ? "更新" : "安装"}</button></div></div>`).join("");
  }

  async function installAndPersistPluginCode(rawCode, { useSandbox = false, forcedId = "" } = {}) {
    const ids = await plugins.install(rawCode, { useSandbox, forcedId });
    renderPluginList(); renderRemoteRegistryList();
    return ids;
  }

  function bindListDragReorder(listId, dataAttr, mutateType, label) {
    const el = $(listId);
    if (!el || el.__cwDndBound) return;
    el.__cwDndBound = true;
    let dragIdx = -1;
    el.addEventListener("dragstart", (ev) => {
      const row = ev.target.closest(`[data-${dataAttr}]`);
      if (!row) return;
      dragIdx = Number(row.getAttribute(`data-${dataAttr}`)); row.style.opacity = "0.5";
      try { ev.dataTransfer.setData("text/plain", String(dragIdx)); ev.dataTransfer.effectAllowed = "move"; } catch {}
    });
    el.addEventListener("dragend", (ev) => { const r = ev.target.closest(`[data-${dataAttr}]`); if (r) r.style.opacity = ""; dragIdx = -1; });
    el.addEventListener("dragover", (ev) => { const r = ev.target.closest(`[data-${dataAttr}]`); if (dragIdx >= 0 && r && Number(r.getAttribute(`data-${dataAttr}`)) !== dragIdx) ev.preventDefault(); });
    el.addEventListener("drop", async (ev) => {
      const row = dragIdx >= 0 && ev.target.closest(`[data-${dataAttr}]`), toIdx = row ? Number(row.getAttribute(`data-${dataAttr}`)) : NaN;
      if (!Number.isFinite(toIdx) || toIdx === dragIdx) return;
      ev.preventDefault();
      await store.mutateActiveCard(
        [{ type: mutateType, action: "reorder", fromIndex: dragIdx, toIndex: toIdx }],
        { reason: `${mutateType}-reorder`, toastMsg: `已调整${label}顺序` }
      );
    });
  }
  bindListDragReorder("wi-list", "edit-wi", "worldbook", "世界书条目");
  bindListDragReorder("rx-list", "edit-rx", "regex", "正则脚本");

  effect(() => {
    const bar = $("diff-target-bar");
    if (!bar) return;
    const show = mode() === "diff", sel = diffTargets();
    bar.classList.toggle("hidden", !show); bar.style.display = show ? "flex" : "none";
    bar.querySelectorAll("[data-diff-target]").forEach((b) => { const on = sel.has(b.dataset.diffTarget); b.classList.toggle("btn-p", on); b.classList.toggle("btn-g", !on); });
  });
  effect(() => document.documentElement.setAttribute("data-theme", theme()));
  effect(() => { const open = drawerOpen(); $("sidebar-m")?.classList.toggle("open", open); $("drawer-overlay")?.classList.toggle("open", open); });
  effect(() => {
    const tab = activeTab();
    document.querySelectorAll(".tab-item[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tab}`));
    const cardNow = activeCard.peek();
    if (cardNow) {
      if (tab === "world") { renderWorldbookList(cardNow); setTimeout(() => renderWorldbookList(activeCard.peek()), 0); }
      else if (tab === "regex") { renderRegexList(cardNow); setTimeout(() => renderRegexList(activeCard.peek()), 0); }
      else if (tab === "uitemplate") renderUiTemplateList(cardNow);
    }
    const activeBtn = document.querySelector(`.tab-item[data-tab="${tab}"]`), glider = $("tab-glider");
    if (activeBtn && glider) { glider.style.width = `${activeBtn.offsetWidth}px`; glider.style.transform = `translateX(${activeBtn.offsetLeft}px)`; }
  });
  effect(() => {
    const st = activeStab();
    document.querySelectorAll(".s-tab[data-stab]").forEach((b) => b.classList.toggle("active", b.dataset.stab === st));
    document.querySelectorAll(".s-pane").forEach((p) => p.classList.toggle("active", p.id === `sp-${st}`));
    if (st === "plugins") { renderPluginList(); kernel.kv.get("plugins", "registryUrl").then((u) => { if (u && $("plugin-registry-url")) $("plugin-registry-url").value = u; }).catch(() => {}); }
  });
  effect(() => {
    const isDiff = mode() === "diff";
    $("mode-toggle")?.classList.toggle("active", isDiff); setT("mode-text", isDiff ? "Diff" : "创作");
    for (const [id, show] of [["prompt-create", !isDiff], ["prompt-diff", isDiff], ["create-tools", !isDiff], ["diff-tools", isDiff]]) if ($(id)) $(id).style.display = show ? "" : "none";
  });
  effect(() => {
    const cfg = aiConfigSignal(), st = apiStatus();
    setT("model-name", currentActiveModel(cfg));
    setT("ss-status", st === "ok" ? "连接正常" : st === "error" ? "连接失败" : "未测试");
    setT("ss-stream", cfg.stream !== false ? "开启" : "关闭");
    setT("ss-mcount", (cfg.models || []).length); setT("ss-slot", cfg.slot || "balanced");
    populateModelSelects(cfg);
  });
  effect(() => { wiPage(); viewportTick(); renderWIFilters(); if (activeTab.peek() === "world") renderWorldbookList(activeCard.peek()); });
  effect(() => { rxPage(); viewportTick(); renderRXFilters(); if (activeTab.peek() === "regex") renderRegexList(activeCard.peek()); });
  effect(() => {
    const q = filterText().trim().toLowerCase(), curId = activeId();
    const items = metaList().filter((m) => !q || (m.name || "").toLowerCase().includes(q));
    reconcileSidebar($("char-list-d"), items, curId); reconcileSidebar($("char-list-m"), items, curId);
  });
  effect(() => {
    const card = activeCard();
    if (!card) return;
    const d = card.data, letterEl = $("avatar-letter"), imgEl = $("avatar-img");
    setT("char-title", d.name || "未命名角色");
    if (letterEl) letterEl.textContent = (d.name || "A").slice(0, 1).toUpperCase();
    const tok = ++avatarRenderToken;
    if (card.avatarHash && imgEl) {
      resolveAvatarUrl(card.avatarHash).then((url) => {
        if (tok !== avatarRenderToken) return;
        if (url) { imgEl.src = url; imgEl.style.cssText = "display:block;width:100%;height:100%;object-fit:cover;"; if (letterEl) letterEl.style.display = "none"; }
        else { imgEl.style.display = "none"; if (letterEl) letterEl.style.display = ""; }
      });
    } else { if (imgEl) { imgEl.removeAttribute("src"); imgEl.style.display = "none"; } if (letterEl) letterEl.style.display = ""; }
    for (const [id, f] of Object.entries(FIELD_MAP)) {
      if (id === "c-first-mes") continue;
      syncInputValue($(id), f === "depth_prompt.prompt" ? (d.depth_prompt?.prompt || "") : f === "depth_prompt.depth" ? (d.depth_prompt?.depth ?? 4) : f === "depth_prompt.role" ? (d.depth_prompt?.role || "system") : d[f]);
    }
    setT("wi-count", card.meta.worldInfoCount || 0); setT("rx-count", card.meta.regexCount || 0); setT("ui-count", card.meta.uiCount || 0);
    if ($("char-key-stats")) {
      $("char-key-stats").innerHTML = [["总字数", card.meta.contentLen], ["头像", card.avatarHash ? "已设置" : "未上传"], ["数据体积", fmtBytes(JSON.stringify(d).length)], ["导出 PNG", card.avatarHash ? "就绪" : "需传头像"], ["世界书", `${card.meta.worldInfoCount} 条`], ["正则 / 界面", `${card.meta.regexCount} / ${card.meta.uiCount}`]]
        .map(([k, v]) => `<div class="key-stat"><span>${k}</span><strong>${v}</strong></div>`).join("");
    }
    const t = activeTab.peek();
    if (t === "world") renderWorldbookList(card); else if (t === "regex") renderRegexList(card); else if (t === "uitemplate") renderUiTemplateList(card);
  });

  let lastRenderedGreetingKey = "";
  effect(() => {
    const card = activeCard();
    if (!card) return;
    const d = card.data || {};
    const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
    const maxIdx = alts.length;
    let idx = Math.max(0, Number(activeGreetingIdx()) || 0);
    if (idx > maxIdx) {
      idx = maxIdx;
      activeGreetingIdx.set(idx);
      return;
    }
    const bar = $("greeting-tabs-bar");
    if (bar) {
      const tabsHtml = [
        `<button type="button" class="greeting-tab-btn${idx === 0 ? " active" : ""}" data-greeting-idx="0">#1 主开场</button>`,
        ...alts.map((_, i) => `<button type="button" class="greeting-tab-btn${idx === i + 1 ? " active" : ""}" data-greeting-idx="${i + 1}">#${i + 2}</button>`),
      ].join("");
      const actionsHtml = [
        `<button type="button" class="btn btn-o btn-xs" data-action="greeting-add">+ 新增分支</button>`,
        ...(idx > 0 ? [
          `<button type="button" class="btn btn-o btn-xs" data-action="greeting-promote">设为#1主开场</button>`,
          `<button type="button" class="btn btn-err btn-xs" data-action="greeting-del">删除分支</button>`,
        ] : []),
      ].join("");
      bar.innerHTML = `<div class="greeting-tabs-scroll">${tabsHtml}</div><div class="greeting-tabs-actions">${actionsHtml}</div>`;
    }
    const hintEl = $("greeting-rphub-hint");
    if (hintEl) {
      if (alts.length > 0) {
        hintEl.textContent = `共 ${alts.length + 1} 条开场（酒馆/Pi试聊全支持，RP-Hub主站默认读 #1）`;
        hintEl.classList.remove("hidden");
      } else {
        hintEl.textContent = "";
        hintEl.classList.add("hidden");
      }
    }
    const val = getGreetingText(d, idx);
    const ta = $("c-first-mes");
    const renderKey = `${card.id}:${idx}`;
    if (ta) {
      if (renderKey !== lastRenderedGreetingKey) {
        ta.value = val;
        lastRenderedGreetingKey = renderKey;
      } else {
        syncInputValue(ta, val);
      }
    }
    setT("greeting-char-count", `${(ta && document.activeElement === ta ? ta.value : val).length} 字`);
  });

  async function handleSendAi() {
    if (aiAbort) { aiAbort.abort(); aiAbort = null; return toast("已中断当前 AI 生成", "info"); }
    await flushPendingFieldCommit();
    const cur = activeCard.peek();
    if (!cur) return;
    const isDiff = mode.peek() === "diff", inp = isDiff ? $("prompt-diff") : $("prompt-create"), q = String(inp?.value || "").trim();
    if (!q) return toast("请输入创作或修改指令", "error");
    aiAbort = new AbortController();
    const pWrap = $("progress-wrap"), pText = $("progress-text");
    const setProgressBar = (pctNum) => {
      const clamped = Math.max(0, Math.min(100, Math.round(pctNum)));
      setT("progress-pct", `${clamped}%`);
      if ($("progress-fill")) $("progress-fill").style.width = `${clamped}%`;
    };
    if (pWrap) { pWrap.classList.remove("hidden"); pWrap.classList.add("show"); }
    if (pText) pText.textContent = "AI 生成中...";
    setProgressBar(8);
    const tGenStart = Date.now();
    try {
      const selectedDiffFields = isDiff && diffTargets.peek().size > 0 ? [...diffTargets.peek()] : DIFF_FIELDS.map(([k]) => k);
      const scopedCardObj = Object.fromEntries([["name", cur.data.name], ...selectedDiffFields.map((f) => [f, cur.data[f]])]);
      const savedFws = store.frameworks.peek(), curFwId = store.activeFwId.peek();
      const activeFw = Array.isArray(savedFws) && savedFws.length ? (savedFws.find((f) => f.id === curFwId) || savedFws[0]) : null;
      const presetItems = Array.isArray(activeFw?.items) ? activeFw.items : null;
      const sys = isDiff ? buildDiffCardSystemPrompt({ selectedDiffFields, presetItems }) : buildCreateCardSystemPrompt({ presetItems });
      const userMsg = isDiff ? `当前角色（已限定定向 Diff 范围：${selectedDiffFields.join(", ")}）：\n${JSON.stringify(scopedCardObj)}\n\n修改要求：${q}` : q;
      let res = await runTavilyActiveToolLoop({
        kernel, messages: [{ role: "system", content: sys }, { role: "user", content: userMsg }],
        stream: aiConfigSignal.peek().stream !== false, signal: aiAbort.signal,
        onChunk: ({ think, output }) => {
          const totalLen = (output?.length || 0) + (think?.length || 0);
          setProgressBar(Math.min(92, 12 + Math.floor(16 * Math.log2(1 + totalLen / 90))));
          if (pText) pText.textContent = `生成中 (${output.length} 字${think ? ` · 思考 ${think.length} 字` : ""})...`;
          if ($("core2-progress-think") && think) $("core2-progress-think").textContent = think.slice(-48000);
          if ($("core2-progress-output") && output) $("core2-progress-output").textContent = output.slice(-48000);
        },
        onStatus: (st) => { if (pText) pText.textContent = st; },
      });
      setProgressBar(100);
      let rawOut = res.output || res.text || "";
      const safeParseOut = (txt) => { try { return fixAndParse(txt); } catch { return null; } };
      let parsed = safeParseOut(rawOut);
      if (!isDiff && (!parsed || typeof parsed !== "object") && aiConfigSignal.peek().stream !== false) {
        if (pText) pText.textContent = "流式输出不完整，自动切换非流式重试...";
        res = await kernel.ai.invoke({ messages: [{ role: "system", content: sys }, { role: "user", content: userMsg }], stream: false, signal: aiAbort.signal });
        rawOut = res.output || res.text || ""; parsed = safeParseOut(rawOut);
      }
      store.lastAiTrace = {
        ts: Date.now(),
        elapsedMs: Date.now() - tGenStart,
        mode: isDiff ? "Diff修改" : "一键做卡",
        model: aiConfigSignal.peek().model || "",
        think: String(res?.think || ""),
        output: String(rawOut || ""),
        usage: res?.usage || null,
      };
      const allowedDiffFields = new Set(selectedDiffFields);
      const isOpInSelectedFields = (d) => { const f = String(d?.field || (typeof d?.path === "string" ? d.path.split(".")[0] : "")).trim(); return !f || allowedDiffFields.has(f); };
      if (isDiff && (!Array.isArray(parsed) || !parsed.length)) { const frOps = parseFindReplaceDiffs(rawOut, cur.data).filter(isOpInSelectedFields); if (frOps.length) parsed = frOps; }
      if (isDiff && Array.isArray(parsed)) {
        parsed = parsed.filter(isOpInSelectedFields);
        const preview = await kernel.patch.preview(cur.id, parsed);
        pendingDiffCardId = cur.id;
        pendingDiffs.set(preview.items.map((it, idx) => {
          const parts = it.ok ? compactDiffParts(diffText(it.before ?? it.matched ?? "", it.after ?? it.replace ?? "")) : [];
          return { ...it, idx, selected: it.ok, parts, added: parts.reduce((s, p) => s + (p.type === "add" ? p.text.length : 0), 0), removed: parts.reduce((s, p) => s + (p.type === "del" ? p.text.length : 0), 0) };
        }));
        if ($("diff-list")) {
          $("diff-list").innerHTML = pendingDiffs.peek().map((d) => {
            const inlineHtml = d.parts?.length
              ? `<div class="diff-inline" style="white-space:pre-wrap;font-size:12.5px;line-height:1.55;margin-top:6px;padding:8px;border-radius:var(--r-xs);background:var(--bg-inset);">${d.parts.map((p) => p.type === "del" ? `<del style="background:var(--err-s);color:var(--err);text-decoration:line-through;padding:0 2px;">${esc(p.text)}</del>` : p.type === "add" ? `<ins style="background:var(--ok-s);color:var(--ok);text-decoration:none;padding:0 2px;">${esc(p.text)}</ins>` : p.type === "gap" ? `<span style="color:var(--tx3);padding:0 4px;">${esc(p.text)}</span>` : esc(p.text)).join("")}</div>`
              : `${d.matched ? `<pre class="diff-old">${esc(d.matched)}</pre>` : ""}${d.replace ? `<pre class="diff-new">${esc(d.replace)}</pre>` : ""}`;
            return `<div class="diff-card"><label style="display:flex;align-items:center;justify-content:space-between;gap:8px;"><span><input type="checkbox" data-diff-idx="${d.idx}" ${d.selected ? "checked" : ""} ${d.ok ? "" : "disabled"} /> ${esc(d.field)} (${d.ok ? "匹配成功" : d.error})</span>${d.ok ? `<span class="mono" style="font-size:11px;"><span style="color:var(--ok);">+${d.added}</span> <span style="color:var(--err);">-${d.removed}</span></span>` : ""}</label>${inlineHtml}</div>`;
          }).join("");
        }
        const okCnt = pendingDiffs.peek().filter((d) => d.selected).length;
        setT("diff-count", `${pendingDiffs.peek().length} 处变更`); setT("diff-apply-text", `确认修改 (${okCnt})`);
        if ($("diff-apply")) $("diff-apply").disabled = okCnt === 0;
        openModal("modal-diff");
      } else if (parsed && typeof parsed === "object") {
        const curHasContent = Boolean(String(cur.data.description || "").trim() || String(cur.data.first_mes || "").trim());
        const target = curHasContent ? await kernel.cards.create({ ...parsed }, { reason: "ai-create" }) : await kernel.cards.commit(cur.id, cur.rev, { ...cur.data, ...parsed }, { reason: "ai-create" });
        if (curHasContent) activeId.set(target.id);
        activeCard.set(target); metaList.set(await kernel.cards.listMeta());
        if (inp) inp.value = "";
        toast(curHasContent ? "已自动新建角色卡并写入 AI 创作" : "AI 创作已写入并自动保存快照", "success");
      }
    } catch (e) { if (e?.name !== "AbortError") toast(e.message, "error"); }
    finally { aiAbort = null; if (pWrap) { pWrap.classList.remove("show"); pWrap.classList.add("hidden"); } }
  }

  const toggleAllDiffs = (selAll) => {
    const next = pendingDiffs.peek().map((d) => ({ ...d, selected: selAll && d.ok }));
    pendingDiffs.set(next);
    document.querySelectorAll("#diff-list input[data-diff-idx]").forEach((cb) => { if (!cb.disabled) cb.checked = selAll; });
    setT("diff-apply-text", `确认修改 (${next.filter((d) => d.selected).length})`);
  };
  const makeDelEditor = (sig, mutateType, reason, label, modalId) => async () => {
    const idx = sig.peek();
    if (idx >= 0) await store.mutateActiveCard([{ type: mutateType, action: "delete", index: idx }], { reason, toastMsg: `已删除${label}` });
    sig.set(-1); closeModal(modalId);
  };
  const fetchApiModelsReq = () => {
    const url = normalizeApiBaseUrl($("s-url")?.value || aiConfigSignal.peek().baseUrl);
    if ($("s-url") && url && $("s-url").value !== url) $("s-url").value = url;
    let key = "";
    try {
      key = sanitizeApiKey($("s-key")?.value || "", "API 密钥");
      if ($("s-key") && $("s-key").value !== key) $("s-key").value = key;
    } catch (err) {
      toast(err.message, "error");
      return null;
    }
    if (key) kernel.vault.set("apiKey", key);
    if (!url) { toast("请先填写 API 地址", "error"); return null; }
    return { url, req: fetch(modelsEndpoint(url), { headers: key ? { Authorization: `Bearer ${key}` } : {} }) };
  };

  store.registerActions({
    "close-drawer": () => drawerOpen.set(false),
    "diff-target-clear": () => diffTargets.set(new Set()),
    "open-settings": async () => {
      drawerOpen.set(false);
      const cfg = aiConfigSignal.peek(), secs = (await kernel.kv.get("secrets", "keys")) || {};
      syncInputValue($("s-url"), cfg.baseUrl);
      if ($("s-mb")) {
        if (cfg.model && ![...$("s-mb").options].some((o) => o.value === cfg.model)) { const opt = document.createElement("option"); opt.value = opt.textContent = cfg.model; $("s-mb").appendChild(opt); }
        syncInputValue($("s-mb"), cfg.model);
      }
      for (const [id, k] of [["s-key", "apiKey"], ["s-img-key", "imgKey"], ["s-tool-tavily-key", "tavilyKey"], ["s-ext-key", "extKey"]]) syncInputValue($(id), secs[k] || "");
      setC("s-tool-web-enabled", !!cfg.webEnabled);
      renderPluginList(); openModal("modal-settings");
    },
    "close-settings": async (btn) => {
      const prevSecs = (await kernel.kv.get("secrets", "keys")) || {};
      let nextSecs;
      try {
        nextSecs = {
          ...prevSecs,
          apiKey: sanitizeApiKey($("s-key")?.value || "", "API 密钥"),
          imgKey: sanitizeApiKey($("s-img-key")?.value || "", "生图密钥"),
          tavilyKey: sanitizeApiKey($("s-tool-tavily-key")?.value || "", "Tavily 密钥"),
          extKey: sanitizeApiKey($("s-ext-key")?.value || "", "提取模型密钥"),
        };
      } catch (err) {
        return toast(err.message, "error");
      }
      for (const [id, k] of [["s-key", "apiKey"], ["s-img-key", "imgKey"], ["s-tool-tavily-key", "tavilyKey"], ["s-ext-key", "extKey"]]) {
        if ($(id) && $(id).value !== nextSecs[k]) $(id).value = nextSecs[k];
      }
      for (const [k, v] of Object.entries(nextSecs)) v ? kernel.vault.set(k, v) : kernel.vault.delete?.(k);
      await kernel.kv.set("secrets", "keys", nextSecs);
      const prev = aiConfigSignal.peek(), rawUrlEl = $("s-url"), urlVal = rawUrlEl ? normalizeApiBaseUrl(rawUrlEl.value) : undefined, modelVal = $("s-mb")?.value?.trim();
      if (rawUrlEl && urlVal !== undefined && rawUrlEl.value !== urlVal) rawUrlEl.value = urlVal;
      const webEnabled = $("s-tool-web-enabled") ? !!$("s-tool-web-enabled").checked : !!prev.webEnabled;
      const nextCfg = { ...prev, baseUrl: urlVal !== undefined ? urlVal : prev.baseUrl, model: modelVal || prev.model, webEnabled };
      aiConfigSignal.set(nextCfg); await kernel.kv.set("ai", "config", nextCfg);
      const mb = btn?.closest?.(".modal-backdrop"); mb ? closeModal(mb.id) : closeModal();
    },
    "close-modal": async (btn) => (btn?.closest?.("#modal-settings") ? store.dispatchAction("close-settings", btn) : closeModal(btn?.closest?.(".modal-backdrop")?.id)),
    "toggle-dark": async () => { const n = theme.peek() === "dark" ? "light" : "dark"; theme.set(n); await kernel.kv.set("ui", "theme", n); },
    "toggle-mode": () => mode.set(mode.peek() === "diff" ? "create" : "diff"),
    "toggle-dd": (btn) => { const t = btn.dataset.dd ? $(btn.dataset.dd) : btn.closest(".dropdown"); closeDropdowns(t); t?.classList.toggle("open"); },
    "set-model": async (btn) => {
      const slot = btn.dataset.val || "balanced", prev = aiConfigSignal.peek();
      const next = { ...prev, slot, model: prev.slots?.[slot] || prev.model };
      aiConfigSignal.set(next); await kernel.kv.set("ai", "config", next); closeDropdowns(); toast(`已切换模型档位：${slot === "quality" ? "质量优先" : slot === "fast" ? "速度优先" : "均衡"}`, "success");
    },
    "test-api": async () => {
      const p = fetchApiModelsReq();
      if (!p) return;
      try { const r = await p.req; apiStatus.set(r.ok ? "ok" : "error"); toast(r.ok ? "API 连接成功" : `连接失败 (${r.status})`, r.ok ? "success" : "error"); }
      catch (err) { apiStatus.set("error"); toast(`连接异常：${err.message}`, "error"); }
    },
    "fetch-models": async () => {
      const p = fetchApiModelsReq();
      if (!p) return;
      try {
        const r = await p.req;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json(), rawItems = Array.isArray(d?.data) ? d.data : (Array.isArray(d) ? d : []);
        const list = rawItems.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
        apiStatus.set("ok");
        const prev = aiConfigSignal.peek(), firstM = list[0] || prev.model, pick = (v, fb) => (v && list.includes(v) ? v : fb);
        const modelMeta = buildEndpointModelMetaMap(rawItems, prev.modelMeta);
        const next = { ...prev, baseUrl: p.url, models: list, modelMeta, model: pick(prev.model, firstM), slots: { quality: pick(prev.slots?.quality, firstM), balanced: pick(prev.slots?.balanced, list[1] || firstM), fast: pick(prev.slots?.fast, list[list.length - 1] || firstM) } };
        aiConfigSignal.set(next); await kernel.kv.set("ai", "config", next); toast(`获取到 ${list.length} 个模型（已自动解析参数）`, "success");
      } catch (err) { apiStatus.set("error"); toast(`获取模型失败：${err.message}`, "error"); }
    },
    "clear-wi-filter": () => { wiFilter.set(new Set()); closeDropdowns(); },
    "clear-rx-filter": () => { rxFilter.set(new Set()); closeDropdowns(); },
    "ui-mode": (btn) => {
      const v = btn.dataset.val || "create";
      document.querySelectorAll("[data-action='ui-mode']").forEach((el) => el.classList.toggle("active", el.dataset.val === v));
      for (const [id, show] of [["ui-target-wrap", v === "diff"], ["ui-source-wrap", v === "fromHtml" || v === "html"]]) if ($(id)) { $(id).classList.toggle("hidden", !show); $(id).style.display = show ? "" : "none"; }
    },
    "preview-ui-editor": () => {
      const pv = $("preview-frame") || document.querySelector("#modal-preview iframe");
      if (pv) {
        let vars = { char: activeCard.peek()?.data?.name || "角色", user: "用户" };
        try { const parsed = JSON.parse($("ui-e-vars")?.value?.trim() || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) vars = { ...vars, ...parsed }; } catch {}
        const rawHtml = $("ui-e-html")?.value || "<p style='padding:16px;font-family:sans-serif'>空模板预览</p>";
        pv.srcdoc = wrapSandboxPreviewHtml(renderUiTemplateString(rawHtml, vars));
      }
      openModal("modal-preview");
    },
    "del-ui-editor": makeDelEditor(editingUiIndex, "ui_template", "del-ui", " UI 模板", "modal-ui"),
    "del-wi-editor": makeDelEditor(editingWiIndex, "worldbook", "del-wi", "世界书条目", "modal-wi"),
    "del-rx-editor": makeDelEditor(editingRxIndex, "regex", "del-rx", "正则脚本", "modal-rx"),
    "export-wi": () => openSelectiveExportModal("world"),
    "export-rx": () => openSelectiveExportModal("regex"),
    "export-ui": () => openSelectiveExportModal("ui"),
    "ui-export-toggle-all": () => {
      const allSel = selectiveExportState.selected.length > 0 && selectiveExportState.selected.every(Boolean);
      selectiveExportState.selected = selectiveExportState.items.map(() => !allSel);
      renderSelectiveExportBody();
    },
    "ui-export-confirm": () => {
      const card = activeCard.peek();
      const chosen = selectiveExportState.items.filter((_, i) => selectiveExportState.selected[i]);
      if (!card) return;
      if (!chosen.length) return toast("请至少勾选一项再导出", "error");
      const charPart = sanitizeExportPart(card.data?.name, "character");
      if (selectiveExportState.kind === "world") {
        const suffix = chosen.length === 1 ? sanitizeExportPart(chosen[0].comment || chosen[0].name, "entry") : `${chosen.length}items`;
        downloadBlob(new Blob([JSON.stringify({ entries: chosen }, null, 2)], { type: "application/json" }), `${charPart}_world_info_${suffix}.json`);
        toast(`已选择性导出 ${chosen.length} 条世界书`, "success");
      } else if (selectiveExportState.kind === "regex") {
        const suffix = chosen.length === 1 ? sanitizeExportPart(chosen[0].scriptName || chosen[0].name, "script") : `${chosen.length}items`;
        downloadBlob(new Blob([JSON.stringify(chosen, null, 2)], { type: "application/json" }), `${charPart}_regex_scripts_${suffix}.json`);
        toast(`已选择性导出 ${chosen.length} 条正则脚本`, "success");
      } else {
        const suffix = chosen.length === 1 ? sanitizeExportPart(chosen[0].name, "ui") : `${chosen.length}items`;
        downloadBlob(new Blob([JSON.stringify(chosen, null, 2)], { type: "application/json" }), `${charPart}_ui_templates_${suffix}.json`);
        toast(`已选择性导出 ${chosen.length} 个 UI 模板`, "success");
      }
      closeModal("modal-ui-export");
    },
    "new-char": async () => { const c = await kernel.cards.create({ name: "新角色" }); await refreshList(c.id); drawerOpen.set(false); toast("已新建角色", "success"); },
    "import-char": () => $("f-import")?.click(),
    "pick-avatar": () => $("f-avatar")?.click(),
    "backup-import": () => $("f-backup")?.click(),
    "backup-export": async () => {
      await flushPendingFieldCommit();
      const metas = await kernel.cards.listMeta(), chars = [], charAvatars = [], avatars = {}, snapshots = {}, snapshotsByIndex = {};
      const u8ToB64 = (u8) => { let bin = ""; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, Math.min(i + 0x8000, u8.length))); return btoa(bin); };
      for (let i = 0; i < metas.length; i++) {
        const m = metas[i];
        chars.push((await kernel.cards.exportRphub(m.id)).payload); charAvatars.push(m.avatarHash || "");
        if (m.avatarHash && !avatars[m.avatarHash]) { const u8 = await readBlobBytes(m.avatarHash); if (u8) avatars[m.avatarHash] = u8ToB64(u8); }
        snapshotsByIndex[String(i)] = snapshots[m.name || m.id] = await kernel.snapshots.list(m.id);
      }
      const kvDump = {};
      for (const [alias, ns, k] of BACKUP_KV_KEYS) {
        const val = await kernel.kv.get(ns, k);
        kvDump[alias] = alias === "ai_providers" ? (val || []).map((p) => (p && typeof p === "object" ? { ...p, apiKey: "" } : p)) : val;
      }
      if (plugins.exportBackup) kvDump.plugins = await plugins.exportBackup();
      downloadBlob(new Blob([JSON.stringify({ version: 4, exportedAt: Date.now(), characters: chars, charAvatars, avatars, snapshotsByIndex, snapshots, kv: kvDump }, null, 2)], { type: "application/json" }), "char-workshop-2-full-backup.json");
      toast(`已导出全量备份（${chars.length} 角色 + 头像/快照/模板/插件，已自动剔除密钥）`, "success");
    },
    "export-json": async () => { await flushPendingFieldCommit(); const cur = activeCard.peek(); if (!cur) return; downloadBlob(new Blob([JSON.stringify((await kernel.cards.exportRphub(cur.id)).payload, null, 2)], { type: "application/json" }), `${cur.data.name || "character"}.json`); toast("已导出 RP-Hub/V3 兼容 JSON", "success"); },
    "export-png": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek();
      if (!cur?.avatarHash) return toast("请先上传一张头像", "error");
      const rawBytes = await readBlobBytes(cur.avatarHash);
      if (!rawBytes) return toast("请重新上传头像后导出", "error");
      const pngBytes = isPngBytes(rawBytes) ? rawBytes : await ensurePngBytes(rawBytes);
      downloadBlob(new Blob([injectCharacterIntoPng(pngBytes, (await kernel.cards.exportRphub(cur.id)).payload)], { type: "image/png" }), `${cur.data.name || "character"}.png`);
      toast("已导出 PNG 角色卡", "success");
    },
    "export-png-locked": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek();
      if (!cur?.avatarHash) return toast("请先上传一张头像", "error");
      const rawBytes = await readBlobBytes(cur.avatarHash);
      if (!rawBytes) return toast("请重新上传头像后导出", "error");
      const pngBytes = isPngBytes(rawBytes) ? rawBytes : await ensurePngBytes(rawBytes);
      const payload = (await kernel.cards.exportRphub(cur.id)).payload;
      const locked = buildRphubProtectedPng(pngBytes, payload, { author: cur.data?.creator || "角色卡工坊" });
      downloadBlob(new Blob([locked], { type: "image/png" }), `${cur.data.name || "character"}.rphub-locked.png`);
      toast("已导出 RP-Hub 1.6 软锁防盗 PNG", "success");
    },
    "export-st-json": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek();
      if (!cur) return;
      const compiled = compileCardForSillyTavern(cur.data);
      downloadBlob(new Blob([JSON.stringify(compiled, null, 2)], { type: "application/json" }), `${cur.data.name || "character"}.st-v3.json`);
      toast("已导出酒馆兼容卡（ST V3 JSON）", "success");
    },
    "export-st-png": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek();
      if (!cur?.avatarHash) return toast("请先上传一张头像", "error");
      const rawBytes = await readBlobBytes(cur.avatarHash);
      if (!rawBytes) return toast("请重新上传头像后导出", "error");
      const pngBytes = isPngBytes(rawBytes) ? rawBytes : await ensurePngBytes(rawBytes);
      const compiled = compileCardForSillyTavern(cur.data);
      downloadBlob(new Blob([injectCharacterIntoPng(pngBytes, compiled)], { type: "image/png" }), `${cur.data.name || "character"}.st-v3.png`);
      toast("已导出酒馆兼容卡（ST V3 PNG）", "success");
    },
    "greeting-add": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek();
      if (!cur) return;
      const res = addAlternateGreeting(cur.data, "");
      await store.mutateActiveCard([{ type: "field", field: "alternate_greetings", value: res.alternate_greetings }], { reason: "greeting-add", toastMsg: `已新增开场白 #${res.nextIdx + 1}` });
      activeGreetingIdx.set(res.nextIdx);
      $("c-first-mes")?.focus();
    },
    "greeting-promote": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek(), idx = activeGreetingIdx.peek();
      if (!cur || idx <= 0) return;
      const res = promoteGreetingToPrimary(cur.data, idx);
      if (!res) return;
      await store.mutateActiveCard([
        { type: "field", field: "first_mes", value: res.first_mes },
        { type: "field", field: "alternate_greetings", value: res.alternate_greetings },
      ], { reason: "greeting-promote", toastMsg: `已将分支 #${idx + 1} 设为 #1 主开场` });
      activeGreetingIdx.set(0);
    },
    "greeting-del": async () => {
      await flushPendingFieldCommit();
      const cur = activeCard.peek(), idx = activeGreetingIdx.peek();
      if (!cur || idx <= 0) return;
      askConfirm("删除开场白分支", `确定删除开场白分支 #${idx + 1}？此操作不可撤销。`, async () => {
        const latest = activeCard.peek();
        if (!latest || latest.id !== cur.id) return;
        const res = deleteAlternateGreeting(latest.data, idx);
        if (!res) return;
        await store.mutateActiveCard([{ type: "field", field: "alternate_greetings", value: res.alternate_greetings }], { reason: "greeting-del", toastMsg: `已删除开场白分支 #${idx + 1}` });
        activeGreetingIdx.set(res.nextIdx);
      });
    },
    "cancel-modal": (btn) => {
      const id = btn?.closest?.(".modal-backdrop")?.id;
      if (id) dismissModal(id, { confirmDirty: false });
      else closeModal();
    },
    send: handleSendAi,
    "add-wi": () => store.mutateActiveCard(
      [{ type: "worldbook", action: "add", entry: { comment: `新条目 ${(activeCard.peek()?.data?.worldInfo?.length || 0) + 1}`, keys: [], content: "", enabled: true } }],
      { reason: "add-wi", toastMsg: "已新建世界书条目" }
    ),
    "close-wi": async () => {
      const idx = editingWiIndex.peek();
      if (idx >= 0 && (!editingWiCardId || editingWiCardId === activeCard.peek()?.id)) {
        const useRx = !!$("wi-e-regex")?.checked;
        const keys = parseWorldInfoKeysText($("wi-e-keys")?.value || "", useRx), pv = $("wi-e-pos")?.value;
        await store.mutateActiveCard([{
          type: "worldbook", action: "update", index: idx,
          entry: {
            enabled: $("wi-e-enabled") ? $("wi-e-enabled").checked : true,
            comment: $("wi-e-comment")?.value || "",
            useRegex: useRx, keys, keyInput: keys.join(", "),
            content: $("wi-e-content")?.value || "",
            constant: !!$("wi-e-const")?.checked,
            selective: $("wi-e-sel") ? $("wi-e-sel").checked : true,
            useProbability: $("wi-e-use-probability") ? $("wi-e-use-probability").checked : true,
            ...(pv !== undefined ? { position: { 0: "before_char", 1: "after_char", 4: "at_depth" }[pv] ?? pv } : {}),
            order: Number($("wi-e-order")?.value || 100),
            probability: Number($("wi-e-prob")?.value ?? 100),
            depth: Number($("wi-e-depth")?.value || 0),
            scanDepth: Number($("wi-e-scan-depth")?.value ?? 2),
            group: $("wi-e-group")?.value || "",
            contextPercent: Number($("wi-e-ctxpct")?.value ?? 100),
            budgetCap: Number($("wi-e-budget")?.value ?? 0),
            overflowAlert: !!$("wi-e-overflow")?.checked,
          },
        }], { reason: "edit-wi" });
      }
      editingWiIndex.set(-1); closeModal("modal-wi");
    },
    "add-rx": async () => {
      const u = await store.mutateActiveCard(
        [{ type: "regex", action: "add", script: { scriptName: `新正则 ${(activeCard.peek()?.data?.regexScripts?.length || 0) + 1}`, findRegex: "", flags: "g", replaceString: "", enabled: true } }],
        { reason: "add-rx" }
      );
      if (u) openRxEditor(u.data.regexScripts.length - 1);
    },
    "close-rx": async () => {
      const idx = editingRxIndex.peek();
      if (idx >= 0 && (!editingRxCardId || editingRxCardId === activeCard.peek()?.id)) {
        const pl = [...($("rx-p1")?.checked ? [1] : []), ...($("rx-p2")?.checked ? [2] : [])];
        const minRaw = $("rx-mind")?.value?.trim(), maxRaw = $("rx-maxd")?.value?.trim(), dis = !$("rx-e-disabled")?.checked, md = !!$("rx-md")?.checked;
        await store.mutateActiveCard([{
          type: "regex", action: "update", index: idx,
          script: {
            disabled: dis, enabled: !dis,
            scriptName: $("rx-e-name")?.value || "",
            findRegex: $("rx-e-find")?.value || "",
            replaceString: $("rx-e-replace")?.value || "",
            flags: getRxModalFlags() || "g",
            placement: pl.length ? pl : [2],
            markdownOnly: md,
            promptOnly: md ? false : !!$("rx-po")?.checked,
            runOnEdit: !!$("rx-re")?.checked,
            minDepth: minRaw ? Number(minRaw) : null,
            maxDepth: maxRaw ? Number(maxRaw) : null,
          },
        }], { reason: "edit-rx" });
      }
      editingRxIndex.set(-1); closeModal("modal-rx");
    },
    "add-ui": async () => {
      const u = await store.mutateActiveCard(
        [{ type: "ui_template", action: "add", template: { name: `新模板 ${(activeCard.peek()?.data?.uiTemplates?.length || 0) + 1}`, htmlTemplate: "", enabled: true } }],
        { reason: "add-ui" }
      );
      if (u) openUiEditor(u.data.uiTemplates.length - 1);
    },
    "close-ui": async () => {
      const idx = editingUiIndex.peek();
      if (idx >= 0 && (!editingUiCardId || editingUiCardId === activeCard.peek()?.id)) {
        const hVal = $("ui-e-html")?.value || "";
        const patchTpl = {
          enabled: $("ui-e-enabled") ? $("ui-e-enabled").checked : true,
          name: $("ui-e-name")?.value || "",
          scope: $("ui-e-scope")?.value === "global" ? "global" : "character",
          placement: $("ui-e-placement")?.value === "top" ? "top" : "bottom",
          order: Number($("ui-e-order")?.value ?? 100),
          htmlTemplate: hVal,
        };
        if ($("ui-e-vars")) { try { const pv = JSON.parse($("ui-e-vars").value.trim() || "{}"); patchTpl.initialVariableState = pv; patchTpl.variableState = structuredClone(pv); } catch {} }
        if ($("ui-e-schema")) { const s = $("ui-e-schema").value.trim(); try { patchTpl.variableSchema = s ? JSON.parse(s) : ""; } catch { patchTpl.variableSchema = s; } }
        await store.mutateActiveCard([{ type: "ui_template", action: "update", index: idx, template: patchTpl }], { reason: "edit-ui" });
      }
      editingUiIndex.set(-1); closeModal("modal-ui");
    },
    "cancel-ui": () => { editingUiIndex.set(-1); closeModal("modal-ui"); },
    "diff-sel-all": () => toggleAllDiffs(true),
    "diff-sel-none": () => toggleAllDiffs(false),
    "apply-diff": async () => {
      const cur = activeCard.peek(), chosen = pendingDiffs.peek().filter((d) => d.selected);
      if (cur && chosen.length) {
        if (pendingDiffCardId && cur.id !== pendingDiffCardId) return toast("当前角色卡已切换，请重新生成修改方案", "error");
        const stale = chosen.find((d) => d.before !== undefined && String(cur.data?.[d.field] || "") !== String(d.before || ""));
        if (stale) return toast(`字段 ${stale.field} 已发生变化，请重新生成修改方案`, "error");
        const res = await kernel.patch.apply(cur.id, cur.rev, chosen, { reason: "standalone-diff" });
        activeCard.set(res.card); metaList.set(await kernel.cards.listMeta()); toast(`已写入 ${res.appliedCount} 处修改`, "success");
      }
      closeModal("modal-diff");
    },
    "clear-all": () => askConfirm("清空所有数据", "确定清空当前全部角色卡？此操作不可撤销。", async () => {
      for (const m of metaList.peek()) await kernel.cards.remove(m.id);
      await refreshList(); drawerOpen.set(false); toast("已清空", "success");
    }),
    "fetch-plugin-registry": async () => {
      const url = String($("plugin-registry-url")?.value || DEFAULT_PLUGIN_REGISTRY_URL).trim();
      if (!url) return;
      await kernel.kv.set("plugins", "registryUrl", url);
      const box = $("plugin-registry-list");
      if (box) box.innerHTML = '<div class="muted" style="font-size:12px;">正在拉取插件清单...</div>';
      try {
        const mirror = url === DEFAULT_PLUGIN_REGISTRY_URL
          ? DEFAULT_PLUGIN_REGISTRY_MIRROR
          : url === BETA_PLUGIN_REGISTRY_URL
            ? BETA_PLUGIN_REGISTRY_MIRROR
            : toJsDelivrFallback(url);
        const { text, usedUrl } = await fetchTextWithFallback(url, mirror);
        const parsed = JSON.parse(text);
        const rawItems = (Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.plugins) ? parsed.plugins : [])).filter((x) => x?.url);
        remoteRegistryItems = remapPluginRegistryItemsForUrl(rawItems, url);
        renderPluginList(); renderRemoteRegistryList();
        toast(`已加载 ${remoteRegistryItems.length} 个网络插件${usedUrl.includes("jsdelivr") ? "（已自动切换镜像）" : ""}`, "success");
      } catch (err) {
        remoteRegistryItems = [];
        if (box) box.innerHTML = `<div class="muted" style="font-size:12px;color:var(--err);">拉取失败：${esc(err.message)}</div>`;
        toast(`拉取插件清单失败: ${err.message}`, "error");
      }
    },
    "use-main-plugin-registry": async () => {
      setV("plugin-registry-url", DEFAULT_PLUGIN_REGISTRY_URL);
      await store.dispatchAction("fetch-plugin-registry");
    },
    "use-beta-plugin-registry": async () => {
      setV("plugin-registry-url", BETA_PLUGIN_REGISTRY_URL);
      await store.dispatchAction("fetch-plugin-registry");
    },
    "import-plugin-file": () => $("f-plugin-js")?.click(),
    "install-plugin-code": async () => {
      const raw = $("plugin-code-input")?.value;
      if (!String(raw || "").trim()) return;
      try { await installAndPersistPluginCode(raw, { useSandbox: !!$("plugin-sandbox-mode")?.checked }); toast("外部插件已安装、启用并持久化保存", "success"); }
      catch (err) { toast(`插件执行失败: ${err.message}`, "error"); }
    },
    "toggle-collapse": (btn) => { const id = btn.dataset.target; if (id) { $(id)?.classList.toggle("open"); btn.classList.toggle("open"); } },
  });

  // Mobile keyboard focus comfort & Escape modal dismissal (consolidated from former ux-polish patch)
  document.addEventListener("focusin", (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "")) {
      setTimeout(() => { try { e.target.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch {} }, 80);
    }
  }, true);

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const opened = [...document.querySelectorAll(".modal-backdrop.open")];
    const top = opened[opened.length - 1];
    if (top) dismissModal(top.id, { confirmDirty: true });
  });

  let swipeStartX = 0, swipeStartY = 0, swipeTracking = false, swipeMode = "", suppressSwipeClick = false;
  document.addEventListener("click", async (e) => {
    if (suppressSwipeClick) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.target?.classList?.contains("modal-backdrop") && e.target.classList.contains("open")) {
      return dismissModal(e.target.id, { confirmDirty: true });
    }
    const cl = (s) => e.target.closest(s);
    if (!cl(".dropdown")) closeDropdowns();
    if (cl("#menu-btn")) return drawerOpen.set(!drawerOpen.peek());
    const greetTab = cl("[data-greeting-idx]");
    if (greetTab) {
      await flushPendingFieldCommit();
      const nextIdx = Math.max(0, Number(greetTab.dataset.greetingIdx) || 0);
      activeGreetingIdx.set(nextIdx);
      return;
    }
    if (cl(".tab-item[data-tab]")) return activeTab.set(cl(".tab-item[data-tab]").dataset.tab);
    if (cl(".s-tab[data-stab]")) return activeStab.set(cl(".s-tab[data-stab]").dataset.stab);
    const diffTargetBtn = cl("[data-diff-target]");
    if (diffTargetBtn) {
      const next = new Set(diffTargets.peek());
      next.has(diffTargetBtn.dataset.diffTarget) ? next.delete(diffTargetBtn.dataset.diffTarget) : next.add(diffTargetBtn.dataset.diffTarget);
      return diffTargets.set(next);
    }
    if (cl("[data-del-card]")) { e.stopPropagation(); const id = cl("[data-del-card]").dataset.delCard; return askConfirm("删除角色卡", "确定删除该角色卡及其快照？", async () => { await kernel.cards.remove(id); await refreshList(); toast("已删除", "success"); }); }
    const pgBtn = cl("[data-page-kind]");
    if (pgBtn && !pgBtn.disabled) { const to = Number(pgBtn.dataset.pageTo); if (pgBtn.dataset.pageKind === "wi") wiPage.set(to); else if (pgBtn.dataset.pageKind === "rx") rxPage.set(to); return; }
    if (cl("[data-edit-wi]")) return openWiEditor(Number(cl("[data-edit-wi]").dataset.editWi));
    if (cl("[data-edit-rx]")) return openRxEditor(Number(cl("[data-edit-rx]").dataset.editRx));
    if (cl("[data-edit-ui]")) return openUiEditor(Number(cl("[data-edit-ui]").dataset.editUi));
    if (cl(".sidebar-item[data-card-id]")) { await selectCardById(cl(".sidebar-item[data-card-id]").dataset.cardId); return drawerOpen.set(false); }
    if (cl("[data-toggle-plugin]")) {
      const pid = cl("[data-toggle-plugin]").dataset.togglePlugin, st = plugins.status(pid);
      await plugins.setEnabled(pid, !st?.active);
      return renderPluginList();
    }
    if (cl("[data-remove-plugin]")) {
      const pid = cl("[data-remove-plugin]").dataset.removePlugin;
      await plugins.uninstall(pid);
      renderPluginList(); return toast(`已卸载插件 ${pid}（刷新后不再加载）`, "success");
    }
    const installRemote = cl("[data-install-remote-plugin]");
    if (installRemote) {
      const item = remoteRegistryItems[Number(installRemote.dataset.installRemotePlugin)];
      if (!item?.url) return;
      installRemote.disabled = true; installRemote.textContent = "拉取中...";
      try {
        const { text: code } = await fetchTextWithFallback(item.url, item.mirrorUrl || "");
        await installAndPersistPluginCode(code, { useSandbox: item.mode === "sandbox", forcedId: item.id || "" });
        toast(`已从网络源安装并启用：${item.name || item.id}`, "success");
      } catch (err) { toast(`远程插件安装失败: ${err.message}`, "error"); }
      finally { renderRemoteRegistryList(); }
      return;
    }
    if (cl("#rx-test-run")) return runRxTest();
    if (cl("#rx-test-clear")) { setV("rx-test-input", ""); setT("rx-test-result", ""); setT("rx-test-count", ""); if ($("rx-test-error")) $("rx-test-error").style.display = "none"; return; }
    if (cl("#confirm-ok")) { closeModal("modal-confirm"); const fn = confirmCallback; confirmCallback = null; if (fn) await fn(); return; }
    const actBtn = cl("[data-action]");
    if (actBtn) {
      try { await store.dispatchAction(actBtn.dataset.action, actBtn, e); }
      catch (err) { toast(err?.message || String(err), "error"); }
    }
  });

  const handleFieldTargetInput = (target) => {
    if (!target) return;
    const id = target.id;
    if (id === "c-first-mes") {
      setT("greeting-char-count", `${String(target.value || "").length} 字`);
      const gIdx = activeGreetingIdx.peek();
      if (gIdx > 0) {
        const cur = activeCard.peek();
        const nextAlts = Array.isArray(cur?.data?.alternate_greetings) ? cur.data.alternate_greetings.map((g) => String(g ?? "")) : [];
        while (nextAlts.length < gIdx) nextAlts.push("");
        nextAlts[gIdx - 1] = target.value;
        queueFieldCommit("alternate_greetings", nextAlts);
      } else {
        queueFieldCommit("first_mes", target.value);
      }
      return;
    }
    if (FIELD_MAP[id]) queueFieldCommit(FIELD_MAP[id], target.value);
    if (id === "core2-sidebar-filter-d" || id === "core2-sidebar-filter-m") filterText.set(target.value);
  };
  const imeGuard = createImeCompositionGuard(handleFieldTargetInput);
  document.addEventListener("compositionstart", () => imeGuard.onCompositionStart(), true);
  document.addEventListener("compositionend", (e) => imeGuard.onCompositionEnd(e.target), true);
  document.addEventListener("input", (e) => {
    if (e.target?.id === "c-first-mes") setT("greeting-char-count", `${String(e.target.value || "").length} 字`);
    imeGuard.onInput(e);
  });

  document.addEventListener("change", async (e) => {
    const selExpCb = e.target.closest("#ui-export-body input[data-sel-exp-idx]");
    if (selExpCb) {
      selectiveExportState.selected[Number(selExpCb.dataset.selExpIdx)] = selExpCb.checked;
      return;
    }
    const cb = e.target.closest("#diff-list input[data-diff-idx]");
    if (cb) {
      const idx = Number(cb.dataset.diffIdx), next = pendingDiffs.peek().map((d) => (d.idx === idx ? { ...d, selected: cb.checked } : d));
      pendingDiffs.set(next);
      const cnt = next.filter((d) => d.selected).length;
      setT("diff-apply-text", `确认修改 (${cnt})`); if ($("diff-apply")) $("diff-apply").disabled = cnt === 0;
      return;
    }
    for (const [attr, sig, pg] of [["wiFilter", wiFilter, wiPage], ["rxFilter", rxFilter, rxPage]]) {
      if (e.target.dataset?.[attr]) { const next = new Set(sig.peek()); e.target.checked ? next.add(e.target.dataset[attr]) : next.delete(e.target.dataset[attr]); pg.set(1); sig.set(next); return; }
    }
    const id = e.target.id;
    if (["s-mq", "s-mb", "s-mf", "s-stream"].includes(id)) {
      const prev = aiConfigSignal.peek(), slots = { ...(prev.slots || {}) };
      if (id === "s-mq") slots.quality = e.target.value; if (id === "s-mb") slots.balanced = e.target.value; if (id === "s-mf") slots.fast = e.target.value;
      const next = { ...prev, slots, stream: id === "s-stream" ? e.target.checked : prev.stream, model: slots[prev.slot || "balanced"] || prev.model };
      aiConfigSignal.set(next); return kernel.kv.set("ai", "config", next);
    }
    const file = e.target.files?.[0];
    if (!file) return;
    if (id === "f-import" || id === "f-backup") {
      try {
        const showImportPreview = (previewObj, pngBuf, onConfirm) => {
          const m = $("modal-imp-pv"), bd = $("imp-pv-bd"), ft = $("imp-pv-ft");
          if (!m || !bd || !ft) return onConfirm();
          const d = previewObj?.data || previewObj || {};
          const wiN = Array.isArray(d.character_book?.entries) ? d.character_book.entries.length : (d.worldInfo?.length || 0);
          const rxN = Array.isArray(d.extensions?.regex_scripts) ? d.extensions.regex_scripts.length : (d.regexScripts?.length || 0);
          if (m.__cwPreviewUrl) { try { URL.revokeObjectURL(m.__cwPreviewUrl); } catch {} m.__cwPreviewUrl = ""; }
          const imgUrl = pngBuf ? URL.createObjectURL(new Blob([pngBuf], { type: "image/png" })) : "";
          m.__cwPreviewUrl = imgUrl;
          bd.innerHTML = `<div style="display:flex;gap:12px;align-items:flex-start;">${imgUrl ? `<img src="${imgUrl}" style="width:76px;height:102px;object-fit:cover;border-radius:var(--r-md);border:1px solid var(--bd);flex-shrink:0;" />` : ""}<div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;"><strong style="font-size:15px;">${esc(d.name || "未命名角色")}</strong><div style="font-size:12px;color:var(--tx2);">世界书 ${wiN} 条 · 正则 ${rxN} 条</div><div style="font-size:12px;color:var(--tx3);white-space:pre-wrap;max-height:110px;overflow:auto;">${esc(String(d.description || "").slice(0, 220) || "(无描述)")}</div></div></div>`;
          ft.innerHTML = '<button class="btn btn-o btn-sm" id="imp-pv-cancel" type="button">取消</button><button class="btn btn-p btn-sm" id="imp-pv-ok" type="button">确认导入</button>';
          m.classList.add("open");
          const cleanup = () => { if (m.__cwPreviewUrl) { try { URL.revokeObjectURL(m.__cwPreviewUrl); } catch {} m.__cwPreviewUrl = ""; } m.classList.remove("open"); };
          $("imp-pv-cancel").onclick = cleanup; $("imp-pv-ok").onclick = async () => { cleanup(); await onConfirm(); };
        };
        if (file.name.toLowerCase().endsWith(".png")) {
          const buf = new Uint8Array(await file.arrayBuffer()), extracted = extractCharaDataFromPng(buf);
          showImportPreview(extracted, buf, async () => {
            const created = await kernel.cards.importRphub(extracted, "png-import");
            await kernel.cards.setAvatar(created.id, created.rev, buf, "image/png");
            await refreshList(created.id); toast(`已导入 PNG 角色卡：${created.data.name}`, "success");
          });
        } else {
          const parsed = JSON.parse(await file.text());
          if (Array.isArray(parsed.characters)) {
            const importedByName = new Map(), hashToBytes = new Map(), importedByIndex = [];
            for (const [h, val] of Object.entries(parsed.avatars || {})) {
              const u8 = typeof val === "string" && val.length ? Uint8Array.from(atob(val), (c) => c.charCodeAt(0)) : (Array.isArray(val) && val.length ? new Uint8Array(val) : null);
              if (u8?.length) { await kernel.blobs.put(u8, "image/png"); hashToBytes.set(h, u8); }
            }
            for (let idx = 0; idx < parsed.characters.length; idx++) {
              const raw = parsed.characters[idx], created = await kernel.cards.importRphub(raw, "backup-import");
              importedByIndex.push(created); importedByName.set(created.data.name || created.id, created);
              const avHash = parsed.charAvatars?.[idx] || raw?.avatarHash || raw?.data?.extensions?.avatarHash;
              if (avHash && hashToBytes.has(avHash)) await kernel.cards.setAvatar(created.id, created.rev, hashToBytes.get(avHash), "image/png");
            }
            const snapSource = parsed.snapshotsByIndex ? Object.entries(parsed.snapshotsByIndex).map(([k, v]) => [importedByIndex[Number(k)], v]) : parsed.snapshots ? Object.entries(parsed.snapshots).map(([k, v]) => [importedByName.get(k), v]) : [];
            for (const [target, snapList] of snapSource) if (target && Array.isArray(snapList)) for (const sp of snapList) await kernel.snapshots.importLegacy(target.id, sp);
            if (parsed.kv && typeof parsed.kv === "object") {
              for (const [alias, ns, k] of BACKUP_KV_KEYS) if (parsed.kv[alias] != null) await kernel.kv.set(ns, k, parsed.kv[alias]);
              if (parsed.kv.ai_config && typeof parsed.kv.ai_config === "object") aiConfigSignal.set({ ...aiConfigSignal.peek(), ...parsed.kv.ai_config });
              if (parsed.kv.ui_theme) theme.set(parsed.kv.ui_theme);
              if (parsed.kv.nai_mode) store.naiMode.set(parsed.kv.nai_mode);
              if (Array.isArray(parsed.kv.presets_fw) && parsed.kv.presets_fw.length) store.frameworks.set(parsed.kv.presets_fw);
              if (Array.isArray(parsed.kv.presets_ext) && parsed.kv.presets_ext.length) store.extPrompts.set(parsed.kv.presets_ext);
              if (Array.isArray(parsed.kv.profiles) && parsed.kv.profiles.length) store.profiles.set(parsed.kv.profiles);
              if (Array.isArray(parsed.kv.plugins) && parsed.kv.plugins.length && plugins.importBackup) {
                const hostCount = parsed.kv.plugins.filter((p) => p && !p.sandboxed).length;
                const allowImport = !hostCount || typeof window === "undefined" || typeof window.confirm !== "function"
                  || window.confirm(`备份包含 ${hostCount} 个工作台扩展脚本。确认备份来源可信时点「确定」一并恢复；点「取消」则跳过扩展，仅恢复角色卡与配置。`);
                if (allowImport) await plugins.importBackup(parsed.kv.plugins);
              }
            }
            await refreshList(); toast(`已恢复全量备份（${parsed.characters.length} 角色 + 配置/模板/插件）`, "success");
          } else {
            showImportPreview(parsed, null, async () => { const created = await kernel.cards.importRphub(parsed, "json-import"); await refreshList(created.id); toast(`已导入角色卡：${created.data.name}`, "success"); });
          }
        }
      } catch (err) { toast(`导入失败：${err.message}`, "error"); }
    } else if (id === "f-plugin-js") {
      const code = await file.text();
      setV("plugin-code-input", code);
      try { const useSandbox = !!$("plugin-sandbox-mode")?.checked; await installAndPersistPluginCode(code, { useSandbox, forcedId: useSandbox ? file.name.replace(/\.[^.]+$/, "") : "" }); toast(`已导入、启用并持久化插件：${file.name}`, "success"); }
      catch (err) { toast(`插件导入失败: ${err.message}`, "error"); }
    } else if (id === "f-avatar") {
      const cur = activeCard.peek();
      if (cur) {
        let bytes = new Uint8Array(await file.arrayBuffer());
        let mime = file.type || "image/png";
        if (!isPngBytes(bytes)) {
          try { bytes = await ensurePngBytes(bytes, mime); mime = "image/png"; } catch {}
        }
        const res = await kernel.cards.setAvatar(cur.id, cur.rev, bytes, mime);
        activeCard.set(res.card);
        toast(res.blob.deduplicated ? "头像已更新（相同原图已自动复用）" : "头像已更新", "success");
      }
    }
    e.target.value = "";
  });

  const onSwipeStart = (x, y) => { swipeStartX = x; swipeStartY = y; swipeTracking = !drawerOpen.peek() ? x <= 44 : true; swipeMode = !drawerOpen.peek() ? (x <= 44 ? "open" : "") : "close"; };
  const onSwipeEnd = (x, y) => {
    if (!swipeTracking) return;
    swipeTracking = false;
    if (Math.abs(y - swipeStartY) > 70) return;
    const dx = x - swipeStartX;
    if ((swipeMode === "open" && dx > 55) || (swipeMode === "close" && dx < -55)) { suppressSwipeClick = true; drawerOpen.set(swipeMode === "open"); setTimeout(() => { suppressSwipeClick = false; }, 120); }
  };
  document.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") onSwipeStart(e.clientX, e.clientY); }, { passive: true });
  document.addEventListener("pointerup", (e) => { if (e.pointerType === "touch") onSwipeEnd(e.clientX, e.clientY); }, { passive: true });

  const scheduleKernelSync = () => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      metaList.set(await kernel.cards.listMeta());
      const curId = activeId.peek();
      if (curId) { const fresh = await kernel.cards.read(curId); if (fresh) activeCard.set(fresh); }
    }, 30);
  };
  for (const ev of ["card:created", "card:committed", "card:deleted"]) kernel.events.on(ev, scheduleKernelSync);
  effect(() => { const id = activeId(); if (id) kernel.events.emit("card:selected", { id }); });

  for (const [id, sig, kvKey, pg] of [["core2-wi-page-size", customWiPageSize, "wiPageSize", wiPage], ["core2-rx-page-size", customRxPageSize, "rxPageSize", rxPage]]) {
    if ($(id)) { $(id).value = sig.peek(); $(id).addEventListener("change", async (e) => { const v = e.target.value.trim(); sig.set(v); await kernel.kv.set("ui", kvKey, v); pg.set(1); }); }
  }
  window.addEventListener("resize", () => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) return;
    clearTimeout(resizeTimer); resizeTimer = setTimeout(() => viewportTick.set(viewportTick.peek() + 1), 100);
  });

  await refreshList();
  requestAnimationFrame(() => activeTab.set(activeTab.peek()));
  return Object.freeze({
    store,
    getActiveCard: () => activeCard.peek(), setActiveCard: (c) => activeCard.set(c), selectCard: selectCardById,
    setTab: (tab) => activeTab.set(tab), openWiEditor, openRxEditor, openModal, closeModal, askConfirm,
    openSelectiveExport: openSelectiveExportModal,
    closeDrawer: () => drawerOpen.set(false), refreshPluginList: renderPluginList, toast,
  });
}
