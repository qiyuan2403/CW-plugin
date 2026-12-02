import { esc } from "../kernel/esc.js";
import { buildCreateCardSystemPrompt, buildDiffCardSystemPrompt } from "../kernel/rphub-prompts.js";
import { signal, effect } from "../runtime/signal.js";
import { fixAndParse, parseFindReplaceDiffs, diffText, compactDiffParts } from "../kernel/patch-engine.js";
import { parseWorldInfoKeysText, normalizeWorldbookPosition } from "../kernel/compat/worldbook.js";
import { applySafeRegex } from "../kernel/compat/regex.js";
import { extractCharaDataFromPng, injectCharacterIntoPng } from "../storage/png-chara.js";
import { searchTavilyWeb, runTavilyActiveToolLoop } from "../features/final-parity-suite.js";

const $ = (id) => document.getElementById(id);


function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function syncInputValue(el, val) {
  if (!el) return;
  const s = String(val ?? "");
  if (document.activeElement !== el && el.value !== s) el.value = s;
}

export async function mountSignalRenderer({ kernel, plugins, aiConfigSignal, persistent = true }) {
  const metaList = signal([]);
  const activeId = signal(null);
  const activeCard = signal(null);
  const activeTab = signal("basic");
  const activeStab = signal("api");
  const mode = signal("create");
  const drawerOpen = signal(false);
  const filterText = signal("");
  const pendingDiffs = signal([]);
  let pendingDiffCardId = null;
  const theme = signal((await kernel.kv.get("ui", "theme")) || "light");
  const apiStatus = signal("");
  const wiFilter = signal(new Set());
  const rxFilter = signal(new Set());
  const wiPage = signal(1);
  const rxPage = signal(1);
  const customWiPageSize = signal((await kernel.kv.get("ui", "wiPageSize")) || "");
  const customRxPageSize = signal((await kernel.kv.get("ui", "rxPageSize")) || "");
  const viewportTick = signal(0);
  const ROW_H = 52;
  const editingWiIndex = signal(-1);
  const editingRxIndex = signal(-1);
  const editingUiIndex = signal(-1);

  let confirmCallback = null;
  let avatarObjectUrls = new Map();
  let avatarRenderToken = 0;

  async function resolveAvatarUrl(hash) {
    if (!hash) return "";
    if (avatarObjectUrls.has(hash)) return avatarObjectUrls.get(hash);
    let blob = null;
    try {
      const rec = await kernel.blobs?.get(hash);
      if (rec?.data) {
        blob = rec.data instanceof Blob ? rec.data : new Blob([rec.data], { type: rec.mime || "image/png" });
      }
    } catch {}
    if (!blob) {
      const cached = await kernel.kv.get("blobs_cache", hash);
      if (Array.isArray(cached) && cached.length) {
        blob = new Blob([new Uint8Array(cached)], { type: "image/png" });
      }
    }
    if (!blob) return "";
    const url = URL.createObjectURL(blob);
    avatarObjectUrls.set(hash, url);
    if (avatarObjectUrls.size > 64) {
      const oldestKey = avatarObjectUrls.keys().next().value;
      const oldestUrl = avatarObjectUrls.get(oldestKey);
      avatarObjectUrls.delete(oldestKey);
      if (oldestUrl) { try { URL.revokeObjectURL(oldestUrl); } catch {} }
    }
    return url;
  }

  function toast(msg, type = "info") {
    const wrap = $("toast-wrap");
    if (!wrap) return;
    const text = String(msg ?? "");
    // Deduplicate identical visible toast: refresh its timer instead of stacking duplicates
    const existing = [...wrap.children].find((n) => n.textContent === text);
    if (existing) {
      clearTimeout(existing._toastTimer);
      existing._toastTimer = setTimeout(() => existing.remove(), 2200);
      return;
    }
    while (wrap.children.length >= 2) {
      clearTimeout(wrap.firstElementChild._toastTimer);
      wrap.firstElementChild.remove();
    }
    const el = document.createElement("div");
    el.className = `toast ${type === "error" || type === "err" ? "toast-err" : type === "success" ? "toast-ok" : ""}`;
    el.textContent = text;
    wrap.appendChild(el);
    el._toastTimer = setTimeout(() => el.remove(), 2200);
  }


  function modelsEndpoint(baseUrl) {
    const u = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!u) return "";
    return u.endsWith("/models") ? u : `${u}/models`;
  }

  function currentActiveModel(cfg) {
    const slot = cfg.slot || "balanced";
    return cfg.slots?.[slot] || cfg.model || "未选择模型";
  }

  function populateModelSelects(cfg) {
    const models = Array.isArray(cfg.models) ? cfg.models : [];
    const slotIds = [["s-mq", "quality"], ["s-mb", "balanced"], ["s-mf", "fast"]];
    for (const [elId, slotKey] of slotIds) {
      const sel = $(elId);
      if (!sel) continue;
      const curVal = cfg.slots?.[slotKey] || cfg.model || "";
      const list = models.length ? models : (curVal ? [curVal] : []);
      sel.innerHTML = list.map((m) => `<option value="${esc(m)}"${m === curVal ? " selected" : ""}>${esc(m)}</option>`).join("") || `<option value="">请先获取模型列表</option>`;
    }
    if ($("mi-q")) $("mi-q").textContent = cfg.slots?.quality || "未设置";
    if ($("mi-b")) $("mi-b").textContent = cfg.slots?.balanced || "未设置";
    if ($("mi-f")) $("mi-f").textContent = cfg.slots?.fast || "未设置";
  }


  function computePageSize(listEl) {
    const h = listEl?.clientHeight || 0;
    return h >= ROW_H ? Math.max(3, Math.floor(h / ROW_H)) : 8;
  }

  function renderPager(pagerEl, kind, page, totalPages, totalItems) {
    if (!pagerEl) return;
    if (totalPages <= 1) {
      pagerEl.classList.add("hidden");
      pagerEl.innerHTML = "";
      return;
    }
    pagerEl.classList.remove("hidden");
    pagerEl.innerHTML = `
      <button class="btn btn-o btn-sm" type="button" data-page-kind="${kind}" data-page-to="${page - 1}"${page <= 1 ? " disabled" : ""}>上一页</button>
      <span class="pg-status">${page} / ${totalPages} 页 · 共 ${totalItems} 条</span>
      <button class="btn btn-o btn-sm" type="button" data-page-kind="${kind}" data-page-to="${page + 1}"${page >= totalPages ? " disabled" : ""}>下一页</button>
    `;
  }

  function renderWIFilters() {
    const box = $("wi-filter-checks");
    if (!box) return;
    const active = wiFilter();
    const opts = [
      ["constant", "常驻"],
      ["selective", "选择性触发"],
      ["useRegex", "正则匹配"],
      ["enabled", "已启用"],
      ["disabled", "已关闭"],
    ];
    box.innerHTML = opts.map(([v, l]) =>
      `<label class="chk-row"><input class="checkbox" type="checkbox" data-wi-filter="${v}"${active.has(v) ? " checked" : ""}><span>${l}</span></label>`
    ).join("");
    const cnt = $("wi-filter-count");
    const clr = $("wi-filter-clear");
    if (cnt) {
      cnt.textContent = active.size ? String(active.size) : "";
      cnt.classList.toggle("hidden", active.size === 0);
    }
    if (clr) clr.classList.toggle("hidden", active.size === 0);
  }

  function renderRXFilters() {
    const box = $("rx-filter-checks");
    if (!box) return;
    const active = rxFilter();
    const opts = [
      ["enabled", "已启用"],
      ["disabled", "已停用"],
      ["markdownOnly", "仅 Markdown"],
      ["promptOnly", "仅提示词"],
    ];
    box.innerHTML = opts.map(([v, l]) =>
      `<label class="chk-row"><input class="checkbox" type="checkbox" data-rx-filter="${v}"${active.has(v) ? " checked" : ""}><span>${l}</span></label>`
    ).join("");
    const cnt = $("rx-filter-count");
    const clr = $("rx-filter-clear");
    if (cnt) {
      cnt.textContent = active.size ? String(active.size) : "";
      cnt.classList.toggle("hidden", active.size === 0);
    }
    if (clr) clr.classList.toggle("hidden", active.size === 0);
  }

  function getRxModalFlags() {
    const map = [["rx-fg", "g"], ["rx-fi", "i"], ["rx-fm", "m"], ["rx-fs", "s"], ["rx-fu", "u"], ["rx-fy", "y"]];
    return map.filter(([id]) => $(id)?.checked).map(([, f]) => f).join("");
  }

  function runRxTest() {
    const pattern = $("rx-e-find")?.value || "";
    const replacement = $("rx-e-replace")?.value ?? "";
    const input = $("rx-test-input")?.value || "";
    const errEl = $("rx-test-error");
    const cntEl = $("rx-test-count");
    const resWrap = $("rx-test-result-wrap");
    const resEl = $("rx-test-result");
    if (errEl) { errEl.textContent = ""; errEl.style.display = "none"; }
    if (!pattern) {
      if (cntEl) cntEl.textContent = "请先输入正则表达式";
      return;
    }
    try {
      const flags = getRxModalFlags() || "g";
      const re = new RegExp(pattern, flags);
      const countRe = new RegExp(pattern, flags.includes("g") ? flags : flags + "g");
      const matches = input.match(countRe) || [];
      const replaced = input.replace(re, replacement);
      if (cntEl) cntEl.textContent = `命中 ${matches.length} 处`;
      if (resWrap) resWrap.style.display = "";
      if (resEl) resEl.textContent = replaced;
    } catch (err) {
      if (errEl) { errEl.textContent = `正则语法错误：${err.message}`; errEl.style.display = ""; }
      if (cntEl) cntEl.textContent = "";
    }
  }

  function openModal(id) {
    const el = $(id);
    if (el) el.classList.add("open");
  }

  function closeModal(id) {
    if (id) {
      const el = $(id);
      if (el) el.classList.remove("open");
    } else {
      document.querySelectorAll(".modal-backdrop.open").forEach((m) => m.classList.remove("open"));
    }
  }

  function askConfirm(title, message, onOk) {
    const t = $("confirm-title");
    const m = $("confirm-msg");
    if (t) t.textContent = title || "确认操作";
    if (m) m.textContent = message || "";
    confirmCallback = onOk;
    openModal("modal-confirm");
  }

  async function refreshList(selectId = null) {
    let list = await kernel.cards.listMeta();
    if (list.length === 0) {
      const first = await kernel.cards.create({ name: "未命名角色" });
      list = await kernel.cards.listMeta();
      selectId = first.id;
    }
    metaList.set(list);
    const target = selectId || activeId.peek() || list[0].id;
    const exists = list.some((m) => m.id === target) ? target : list[0].id;
    const tok = ++selectCardToken;
    activeId.set(exists);
    const loadedCard = await kernel.cards.read(exists);
    if (tok === selectCardToken) activeCard.set(loadedCard);
  }

  // Fine-grained debounced field commit (card-ID pinned to prevent cross-card writes)
  let commitTimer = null;
  let pendingCardId = null;
  let selectCardToken = 0;
  const pendingFieldPatch = new Map();
  async function flushPendingFieldCommit() {
    clearTimeout(commitTimer);
    commitTimer = null;
    const targetId = pendingCardId;
    if (!targetId || pendingFieldPatch.size === 0) {
      pendingCardId = null;
      pendingFieldPatch.clear();
      return;
    }
    const patchObj = Object.fromEntries(pendingFieldPatch.entries());
    pendingFieldPatch.clear();
    pendingCardId = null;
    try {
      const latest = await kernel.cards.read(targetId);
      if (!latest) return;
      const next = structuredClone(latest.data);
      for (const [k, v] of Object.entries(patchObj)) {
        if (k === "depth_prompt.prompt") next.depth_prompt = { ...(next.depth_prompt || { depth: 4, role: "system" }), prompt: v };
        else if (k === "depth_prompt.depth") next.depth_prompt = { ...(next.depth_prompt || { prompt: "", role: "system" }), depth: Number(v) || 0 };
        else if (k === "depth_prompt.role") next.depth_prompt = { ...(next.depth_prompt || { prompt: "", depth: 4 }), role: v };
        else next[k] = v;
      }
      const updated = await kernel.cards.commit(targetId, latest.rev, next, { reason: "edit", skipSnapshot: true });
      if (activeId.peek() === targetId) activeCard.set(updated);
      metaList.set(await kernel.cards.listMeta());
    } catch (e) {
      toast(e.message, "error");
    }
  }
  function queueFieldCommit(field, value) {
    const curId = activeId.peek();
    if (!curId) return;
    if (pendingCardId && pendingCardId !== curId) {
      flushPendingFieldCommit();
    }
    pendingCardId = curId;
    pendingFieldPatch.set(field, value);
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => { flushPendingFieldCommit(); }, 280);
  }

  // --- Virtualized Keyed Sidebar Reconciler + Drag-Reorder ---
  const cardOrderSignal = signal([]);
  kernel.kv.get("ui", "card_order").then((ord) => {
    if (Array.isArray(ord) && ord.length) cardOrderSignal.set(ord);
  }).catch(() => {});

  function sortMetaByCustomOrder(items) {
    const order = cardOrderSignal();
    if (!order.length) return items;
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...items].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function renderSidebarWindow(container) {
    const st = container.__cwVirtState;
    if (!st) return;
    const { items, currentId } = st;
    const ROW_H = 54;
    const OVERSCAN = 6;
    const useVirtual = items.length > 24;
    let startIdx = 0;
    let endIdx = items.length;
    if (useVirtual) {
      const scrollTop = container.scrollTop || 0;
      const viewH = container.clientHeight || 600;
      startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
      endIdx = Math.min(items.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);
    }
    const existing = new Map();
    for (const node of Array.from(container.children)) {
      if (node.dataset?.cardId) existing.set(node.dataset.cardId, node);
    }
    const frag = document.createDocumentFragment();
    if (useVirtual && startIdx > 0) {
      const topSp = document.createElement("div");
      topSp.dataset.virtSpacer = "top";
      topSp.style.height = `${startIdx * ROW_H}px`;
      topSp.style.flexShrink = "0";
      frag.appendChild(topSp);
    }
    const keep = new Set();
    for (let i = startIdx; i < endIdx; i++) {
      const m = items[i];
      keep.add(m.id);
      let row = existing.get(m.id);
      if (!row) {
        row = document.createElement("div");
        row.className = "sidebar-item";
        row.dataset.cardId = m.id;
        row.draggable = true;
        row.innerHTML = `<div class="avatar"><span></span></div><div class="sidebar-item-name"></div><button class="btn btn-g btn-icon btn-xs" data-del-card="${m.id}" type="button" title="删除" style="opacity:.45">×</button>`;
      }
      row.classList.toggle("active", m.id === currentId);
      const avWrap = row.querySelector(".avatar");
      const av = row.querySelector(".avatar span");
      const nm = row.querySelector(".sidebar-item-name");
      const letter = (m.name || "未").slice(0, 1);
      if (av && av.textContent !== letter) av.textContent = letter;
      if (avWrap) {
        let th = avWrap.querySelector("img");
        if (m.avatarHash) {
          resolveAvatarUrl(m.avatarHash).then((url) => {
            if (!url) return;
            if (!th) {
              th = document.createElement("img");
              th.style.cssText = "width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;";
              avWrap.appendChild(th);
            }
            th.src = url;
            if (av) av.style.display = "none";
          });
        } else {
          if (th) th.remove();
          if (av) av.style.display = "";
        }
      }
      if (nm && nm.textContent !== (m.name || "未命名角色")) nm.textContent = m.name || "未命名角色";
      frag.appendChild(row);
    }
    if (useVirtual && endIdx < items.length) {
      const botSp = document.createElement("div");
      botSp.dataset.virtSpacer = "bottom";
      botSp.style.height = `${(items.length - endIdx) * ROW_H}px`;
      botSp.style.flexShrink = "0";
      frag.appendChild(botSp);
    }
    for (const [id, node] of existing.entries()) {
      if (!keep.has(id)) node.remove();
    }
    container.replaceChildren(frag);
  }

  function reconcileSidebar(container, rawItems, currentId) {
    if (!container) return;
    const items = sortMetaByCustomOrder(rawItems);
    container.__cwVirtState = { items, currentId };
    if (!container.__cwVirtBound) {
      container.__cwVirtBound = true;
      let rafPending = false;
      container.addEventListener("scroll", () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          renderSidebarWindow(container);
        });
      }, { passive: true });
      let dragCardId = null;
      container.addEventListener("dragstart", (ev) => {
        const row = ev.target.closest(".sidebar-item[data-card-id]");
        if (!row) return;
        dragCardId = row.dataset.cardId;
        row.style.opacity = "0.5";
        try { ev.dataTransfer.setData("text/plain", dragCardId); ev.dataTransfer.effectAllowed = "move"; } catch {}
      });
      container.addEventListener("dragend", (ev) => {
        const row = ev.target.closest(".sidebar-item[data-card-id]");
        if (row) row.style.opacity = "";
        dragCardId = null;
      });
      container.addEventListener("dragover", (ev) => {
        if (!dragCardId) return;
        const row = ev.target.closest(".sidebar-item[data-card-id]");
        if (row && row.dataset.cardId !== dragCardId) ev.preventDefault();
      });
      container.addEventListener("drop", async (ev) => {
        if (!dragCardId) return;
        const target = ev.target.closest(".sidebar-item[data-card-id]");
        if (!target || target.dataset.cardId === dragCardId) return;
        ev.preventDefault();
        const ids = (container.__cwVirtState?.items || []).map((x) => x.id);
        const fromIdx = ids.indexOf(dragCardId);
        const toIdx = ids.indexOf(target.dataset.cardId);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = ids.splice(fromIdx, 1);
        ids.splice(toIdx, 0, moved);
        cardOrderSignal.set(ids);
        await kernel.kv.set("ui", "card_order", ids);
        toast("已更新角色排序", "info");
      });
    }
    renderSidebarWindow(container);
  }

  // --- Keyed 1:1 Worldbook / Regex / UI List Renderers (Lazy per-tab!) ---
  function renderWorldbookList(card) {
    const listEl = $("wi-list");
    const emptyEl = $("wi-empty");
    if (!listEl) return;
    const entries = card?.data?.worldInfo || [];
    const activeF = wiFilter();
    const matched = [];
    entries.forEach((e, idx) => {
      if (activeF.size) {
        if (activeF.has("constant") && !e.constant) return;
        if (activeF.has("selective") && !e.selective) return;
        if (activeF.has("useRegex") && !e.use_regex && !e.useRegex) return;
        if (activeF.has("enabled") && e.enabled === false) return;
        if (activeF.has("disabled") && e.enabled !== false) return;
      }
      matched.push([e, idx]);
    });
    if (emptyEl) emptyEl.style.display = entries.length ? "none" : "";
    const fEmpty = $("wi-filter-empty");
    if (fEmpty) fEmpty.style.display = entries.length && matched.length === 0 ? "" : "none";
    const rawCustom = listEl.id === "wi-list" ? customWiPageSize() : customRxPageSize();
    const parsedCustom = Number(rawCustom);
    const pageSize = Number.isFinite(parsedCustom) && parsedCustom >= 1 && parsedCustom <= 500 ? Math.floor(parsedCustom) : computePageSize(listEl);
    const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
    const curPage = Math.min(Math.max(1, wiPage.peek()), totalPages);
    if (curPage !== wiPage.peek()) wiPage.set(curPage);
    const slice = matched.slice((curPage - 1) * pageSize, curPage * pageSize);
    renderPager($("wi-pagination"), "wi", curPage, totalPages, matched.length);
    const frag = document.createDocumentFragment();
    slice.forEach(([e, idx]) => {
      const row = document.createElement("div");
      row.className = `entry-row${e.enabled === false ? " disabled" : ""}`;
      row.dataset.editWi = String(idx);
      row.draggable = true;
      const keysStr = Array.isArray(e.keys) && e.keys.length ? e.keys.join(", ") : "无关键词";
      const badge = e.constant ? "常驻" : (e.enabled === false ? "关闭" : "触发");
      row.innerHTML = `
        <div class="entry-body">
          <div class="entry-title">${esc(e.comment || `条目 #${idx + 1}`)}</div>
          <div class="entry-sub">${esc(keysStr)} · ${(e.content || "").length} 字</div>
        </div>
        <span class="badge" style="flex-shrink:0;align-self:center;font-size:10px;opacity:.75">${badge}</span>
      `;
      frag.appendChild(row);
    });
    listEl.replaceChildren(frag);
  }

  function renderRegexList(card) {
    const listEl = $("rx-list");
    const emptyEl = $("rx-empty");
    if (!listEl) return;
    const items = card?.data?.regexScripts || [];
    const activeF = rxFilter();
    const matched = [];
    items.forEach((r, idx) => {
      const isDis = !!(r.disabled || r.enabled === false);
      if (activeF.size) {
        if (activeF.has("enabled") && isDis) return;
        if (activeF.has("disabled") && !isDis) return;
        if (activeF.has("markdownOnly") && !r.markdownOnly) return;
        if (activeF.has("promptOnly") && !r.promptOnly) return;
      }
      matched.push([r, idx]);
    });
    if (emptyEl) emptyEl.style.display = items.length ? "none" : "";
    const fEmpty = $("rx-filter-empty");
    if (fEmpty) fEmpty.style.display = items.length && matched.length === 0 ? "" : "none";
    const rawCustom = listEl.id === "wi-list" ? customWiPageSize() : customRxPageSize();
    const parsedCustom = Number(rawCustom);
    const pageSize = Number.isFinite(parsedCustom) && parsedCustom >= 1 && parsedCustom <= 500 ? Math.floor(parsedCustom) : computePageSize(listEl);
    const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
    const curPage = Math.min(Math.max(1, rxPage.peek()), totalPages);
    if (curPage !== rxPage.peek()) rxPage.set(curPage);
    const slice = matched.slice((curPage - 1) * pageSize, curPage * pageSize);
    renderPager($("rx-pagination"), "rx", curPage, totalPages, matched.length);
    const frag = document.createDocumentFragment();
    slice.forEach(([r, idx]) => {
      const row = document.createElement("div");
      row.className = `entry-row${r.disabled || r.enabled === false ? " disabled" : ""}`;
      row.dataset.editRx = String(idx);
      row.draggable = true;
      row.innerHTML = `
        <div class="entry-body">
          <div class="entry-title">${esc(r.name || r.scriptName || `正则 #${idx + 1}`)}</div>
          <div class="entry-sub">${esc(r.regex || r.findRegex || "未设置正则")}</div>
        </div>
        <span class="badge" style="flex-shrink:0;align-self:center;font-size:10px;opacity:.75">${r.disabled || r.enabled === false ? "停用" : "启用"}</span>
      `;
      frag.appendChild(row);
    });
    listEl.replaceChildren(frag);
  }

  function renderUiTemplateList(card) {
    const listEl = $("ui-list");
    const emptyEl = $("ui-empty");
    if (!listEl) return;
    const items = card?.data?.uiTemplates || [];
    if (emptyEl) emptyEl.style.display = items.length ? "none" : "";
    const frag = document.createDocumentFragment();
    items.forEach((u, idx) => {
      const row = document.createElement("div");
      row.className = `entry-row${u.enabled === false ? " disabled" : ""}`;
      row.dataset.editUi = String(idx);
      row.innerHTML = `
        <div class="entry-body">
          <div class="entry-title">${esc(u.name || `模板 #${idx + 1}`)}</div>
          <div class="entry-sub">${esc(u.description || "RP-Hub UI 模板")}</div>
        </div>
        <span class="badge" style="flex-shrink:0;align-self:center;font-size:10px;opacity:.75">${u.enabled === false ? "停用" : "启用"}</span>
      `;
      frag.appendChild(row);
    });
    listEl.replaceChildren(frag);
  }

  function openWiEditor(idx) {
    const card = activeCard.peek();
    const e = card?.data?.worldInfo?.[idx];
    if (!e) return;
    editingWiIndex.set(idx);
    if ($("wi-e-idx")) $("wi-e-idx").textContent = `#${idx + 1}`;
    if ($("wi-e-enabled")) $("wi-e-enabled").checked = e.enabled !== false;
    if ($("wi-e-comment")) $("wi-e-comment").value = e.comment || e.name || "";
    if ($("wi-e-keys")) $("wi-e-keys").value = Array.isArray(e.keys) ? e.keys.join(", ") : String(e.keyInput || "");
    if ($("wi-e-content")) $("wi-e-content").value = e.content || "";
    if ($("wi-e-const")) $("wi-e-const").checked = !!e.constant;
    if ($("wi-e-sel")) $("wi-e-sel").checked = e.selective !== false;
    if ($("wi-e-regex")) $("wi-e-regex").checked = !!(e.useRegex || e.use_regex);
    if ($("wi-e-use-probability")) $("wi-e-use-probability").checked = (e.useProbability ?? e.use_probability) !== false;
    if ($("wi-e-pos")) {
      const sel = $("wi-e-pos");
      const norm = normalizeWorldbookPosition(e.position, 1);
      const posMap = { before_char: "0", after_char: "1", at_depth: "4" };
      const candidate = String(posMap[norm] ?? norm);
      const valid = [...sel.options].some((o) => o.value === candidate);
      sel.value = valid ? candidate : "1";
    }
    if ($("wi-e-order")) $("wi-e-order").value = String(e.insertion_order ?? e.order ?? 100);
    if ($("wi-e-prob")) $("wi-e-prob").value = String(e.probability ?? 100);
    if ($("wi-e-depth")) $("wi-e-depth").value = String(e.depth ?? 4);
    if ($("wi-e-scan-depth")) $("wi-e-scan-depth").value = String(e.scanDepth ?? e.scan_depth ?? 2);
    if ($("wi-e-group")) $("wi-e-group").value = e.group || "";
    if ($("wi-e-ctxpct")) $("wi-e-ctxpct").value = String(e.contextPercent ?? e.context_percent ?? 100);
    if ($("wi-e-budget")) $("wi-e-budget").value = String(e.budgetCap ?? e.budget_cap ?? 0);
    if ($("wi-e-overflow")) $("wi-e-overflow").checked = !!(e.overflowAlert ?? e.overflow_alert);
    const detailWrap = $("wi-detail");
    const detailEmpty = $("wi-detail-empty");
    const detailEditor = $("wi-detail-editor");
    const isDesktopSplit = window.innerWidth >= 1024 && detailWrap && detailEditor && getComputedStyle(detailWrap).display !== "none";
    if (isDesktopSplit) {
      if (detailEmpty) detailEmpty.classList.add("hidden");
      detailEditor.classList.remove("hidden");
      const keysText = Array.isArray(e.keys) ? e.keys.join(", ") : String(e.keyInput || "");
      const normPos = String({ before_char: "0", after_char: "1", at_depth: "4" }[normalizeWorldbookPosition(e.position, 1)] ?? normalizeWorldbookPosition(e.position, 1));
      detailEditor.innerHTML = `
        <div class="flex items-c justify-b gap-8" style="margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--bd)">
          <div class="flex items-c gap-8">
            <span class="badge mono">#${idx + 1}</span>
            <strong style="font-size:14px">${esc(e.comment || e.name || "未命名条目")}</strong>
          </div>
          <div class="flex items-c gap-6">
            <button type="button" class="btn btn-g btn-xs" id="wi-split-modal-btn">完整弹窗</button>
            <button type="button" class="btn btn-err btn-xs" id="wi-split-del-btn">删除</button>
            <button type="button" class="btn btn-p btn-xs" id="wi-split-save-btn">保存条目</button>
          </div>
        </div>
        <div class="flex flex-col" style="gap:10px">
          <div class="form-row-h"><span style="font-size:13px;font-weight:700">启用此条目</span><input class="toggle toggle-sm" id="wi-sp-enabled" type="checkbox" ${e.enabled !== false ? "checked" : ""}></div>
          <div class="form-row"><label class="lbl">标题 / 备注</label><input class="input input-sm" id="wi-sp-comment" type="text" value="${esc(e.comment || e.name || "")}"></div>
          <div class="form-row"><label class="lbl">触发关键词（逗号分隔）</label><input class="input input-sm mono" id="wi-sp-keys" type="text" value="${esc(keysText)}"></div>
          <div class="grid-2" style="gap:8px">
            <div class="form-row"><label class="lbl">插入位置</label><select class="select select-sm" id="wi-sp-pos"><option value="0" ${normPos === "0" ? "selected" : ""}>角色定义前</option><option value="1" ${normPos === "1" ? "selected" : ""}>角色定义后</option><option value="4" ${normPos === "4" ? "selected" : ""}>按深度插入</option></select></div>
            <div class="form-row"><label class="lbl">排序权重</label><input class="input input-sm mono" id="wi-sp-order" type="number" value="${esc(String(e.insertion_order ?? e.order ?? 100))}"></div>
          </div>
          <div class="flex items-c gap-12" style="font-size:12px">
            <label class="flex items-c gap-4"><input type="checkbox" id="wi-sp-const" ${e.constant ? "checked" : ""}> 常驻触发</label>
            <label class="flex items-c gap-4"><input type="checkbox" id="wi-sp-regex" ${e.useRegex || e.use_regex ? "checked" : ""}> 正则匹配</label>
          </div>
          <div class="form-row"><label class="lbl">条目内容</label><textarea class="textarea" id="wi-sp-content" rows="10" style="min-height:200px">${esc(e.content || "")}</textarea></div>
        </div>`;
      detailEditor.querySelector("#wi-split-modal-btn")?.addEventListener("click", () => openModal("modal-wi"));
      const editorCardId = cur.id;
      const targetUid = e.uid != null ? String(e.uid) : (e.id != null ? String(e.id) : null);
      let targetSig = `${e.comment || e.name || ""}\u0000${e.content || ""}\u0000${keysText}`;
      const resolveLiveIdx = (list) => {
        if (targetUid !== null) {
          const byUid = list.findIndex((item) => (item?.uid != null && String(item.uid) === targetUid) || (item?.id != null && String(item.id) === targetUid));
          if (byUid >= 0) return byUid;
        }
        const curAt = list[idx];
        if (curAt && `${curAt.comment || curAt.name || ""}\u0000${curAt.content || ""}\u0000${Array.isArray(curAt.keys) ? curAt.keys.join(", ") : String(curAt.keyInput || "")}` === targetSig) {
          return idx;
        }
        return list.findIndex((item) => item && `${item.comment || item.name || ""}\u0000${item.content || ""}\u0000${Array.isArray(item.keys) ? item.keys.join(", ") : String(item.keyInput || "")}` === targetSig);
      };
      detailEditor.querySelector("#wi-split-del-btn")?.addEventListener("click", async () => {
        const c = activeCard.peek();
        if (!c || c.id !== editorCardId) { toast("已切换角色，请重新选择条目", "error"); return; }
        const list = [...(c.data.worldInfo || [])];
        const liveIdx = resolveLiveIdx(list);
        if (liveIdx < 0) { toast("该条目已被移除，请刷新列表", "error"); return; }
        list.splice(liveIdx, 1);
        const updated = await kernel.cards.commit(c.id, c.rev, { ...c.data, worldInfo: list }, { reason: "wi-delete" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
        editingWiIndex.set(-1);
        detailEditor.classList.add("hidden");
        if (detailEmpty) detailEmpty.classList.remove("hidden");
        toast("已删除世界书条目", "success");
      });
      detailEditor.querySelector("#wi-split-save-btn")?.addEventListener("click", async () => {
        const c = activeCard.peek();
        if (!c || c.id !== editorCardId) { toast("已切换角色，请重新选择条目", "error"); return; }
        const list = [...(c.data.worldInfo || [])];
        const liveIdx = resolveLiveIdx(list);
        if (liveIdx < 0) { toast("该条目已被删除或变更，已阻止误覆写", "error"); return; }
        const prev = list[liveIdx] || {};
        const nextKeys = (detailEditor.querySelector("#wi-sp-keys")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        const posVal = detailEditor.querySelector("#wi-sp-pos")?.value || "1";
        list[liveIdx] = {
          ...prev,
          enabled: !!detailEditor.querySelector("#wi-sp-enabled")?.checked,
          comment: detailEditor.querySelector("#wi-sp-comment")?.value || "",
          keys: nextKeys,
          content: detailEditor.querySelector("#wi-sp-content")?.value || "",
          constant: !!detailEditor.querySelector("#wi-sp-const")?.checked,
          useRegex: !!detailEditor.querySelector("#wi-sp-regex")?.checked,
          position: Number(posVal),
          insertion_order: Number(detailEditor.querySelector("#wi-sp-order")?.value || 100),
          order: Number(detailEditor.querySelector("#wi-sp-order")?.value || 100),
        };
        const savedItem = list[liveIdx];
        targetSig = `${savedItem.comment || savedItem.name || ""}\u0000${savedItem.content || ""}\u0000${Array.isArray(savedItem.keys) ? savedItem.keys.join(", ") : ""}`;
        const updated = await kernel.cards.commit(c.id, c.rev, { ...c.data, worldInfo: list }, { reason: "wi-edit" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
        toast("世界书条目已保存", "success");
      });
      return;
    }
    openModal("modal-wi");
  }

  function openRxEditor(idx) {
    const card = activeCard.peek();
    const r = card?.data?.regexScripts?.[idx];
    if (!r) return;
    editingRxIndex.set(idx);
    if ($("rx-e-disabled")) $("rx-e-disabled").checked = !(r.disabled || r.enabled === false);
    if ($("rx-e-name")) $("rx-e-name").value = r.name || r.scriptName || "";
    if ($("rx-e-find")) $("rx-e-find").value = r.regex || r.findRegex || "";
    if ($("rx-e-replace")) $("rx-e-replace").value = r.replacement ?? r.replaceString ?? "";
    const fl = String(r.flags || "g");
    [["rx-fg","g"],["rx-fi","i"],["rx-fm","m"],["rx-fs","s"],["rx-fu","u"],["rx-fy","y"]].forEach(([id, c]) => { if ($(id)) $(id).checked = fl.includes(c); });
    const pl = Array.isArray(r.placement) ? r.placement.map(Number) : [2];
    if ($("rx-p1")) $("rx-p1").checked = pl.includes(1);
    if ($("rx-p2")) $("rx-p2").checked = pl.includes(2);
    if ($("rx-md")) $("rx-md").checked = !!(r.markdownOnly ?? r.markdown_only);
    if ($("rx-po")) $("rx-po").checked = !!(r.promptOnly ?? r.prompt_only) && !(r.markdownOnly ?? r.markdown_only);
    if ($("rx-re")) $("rx-re").checked = !!(r.runOnEdit ?? r.run_on_edit);
    if ($("rx-mind")) $("rx-mind").value = (r.minDepth ?? r.min_depth) != null ? String(r.minDepth ?? r.min_depth) : "";
    if ($("rx-maxd")) $("rx-maxd").value = (r.maxDepth ?? r.max_depth) != null ? String(r.maxDepth ?? r.max_depth) : "";
    openModal("modal-rx");
  }

  function openUiEditor(idx) {
    const card = activeCard.peek();
    const u = card?.data?.uiTemplates?.[idx];
    if (!u) return;
    editingUiIndex.set(idx);
    if ($("ui-e-idx")) $("ui-e-idx").textContent = `#${idx + 1}`;
    if ($("ui-e-enabled")) $("ui-e-enabled").checked = u.enabled !== false;
    if ($("ui-e-name")) $("ui-e-name").value = u.name || "";
    if ($("ui-e-scope")) $("ui-e-scope").value = u.scope === "global" ? "global" : "character";
    if ($("ui-e-placement")) $("ui-e-placement").value = u.placement === "top" ? "top" : "bottom";
    if ($("ui-e-order")) $("ui-e-order").value = String(u.order ?? 100);
    if ($("ui-e-html")) $("ui-e-html").value = u.htmlTemplate || u.html || "";
    const varsObj = u.initialVariableState || u.variableState || {};
    if ($("ui-e-vars")) $("ui-e-vars").value = JSON.stringify(varsObj, null, 2);
    if ($("ui-e-var-count")) $("ui-e-var-count").textContent = `${Object.keys(varsObj || {}).length} 个变量`;
    if ($("ui-e-schema")) $("ui-e-schema").value = typeof u.variableSchema === "string" ? u.variableSchema : JSON.stringify(u.variableSchema || "", null, 2);
    openModal("modal-ui");
  }

  // --- Mount External Plugin Manager Tab dynamically inside #modal-settings ---
  function ensurePluginSettingsTab() {
    const stabs = document.querySelector("#modal-settings .s-tabs");
    const sbody = document.querySelector("#modal-settings .modal-body");
    if (!stabs || !sbody || $("sp-plugins")) return;
    const tabBtn = document.createElement("button");
    tabBtn.className = "s-tab";
    tabBtn.dataset.stab = "plugins";
    tabBtn.textContent = "插件";
    stabs.appendChild(tabBtn);

    const pane = document.createElement("div");
    pane.className = "s-pane";
    pane.id = "sp-plugins";
    pane.innerHTML = `
      <div class="form-group">
        <label class="form-label">网络插件源（GitHub / 自定义 registry.json）</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input class="input mono" id="plugin-registry-url" style="flex:1;min-width:220px;" value="https://raw.githubusercontent.com/qiyuan2403/CW-plugin/main/CW-plugin/registry.json" placeholder="https://raw.githubusercontent.com/<user>/<repo>/main/CW-plugin/registry.json" />
          <button class="btn btn-p btn-sm" type="button" data-action="fetch-plugin-registry">拉取清单</button>
        </div>
        <div id="plugin-registry-list" style="margin-top:8px;"></div>
      </div>
      <div class="form-group">
        <label class="form-label">本地安装外部 JS 插件</label>
        <textarea class="textarea mono" id="plugin-code-input" style="min-height:110px" placeholder="粘贴命令式插件代码，例如：\nwindow.CWPluginHost.register('my-plugin', (ctx) => { ... })"></textarea>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">
          <button class="btn btn-p btn-sm" type="button" data-action="install-plugin-code">安装并启用</button>
          <button class="btn btn-o btn-sm" type="button" data-action="import-plugin-file">从 .js 文件导入</button>
          <label class="flex items-c gap-6" style="font-size:12px;color:var(--tx2);cursor:pointer;"><input type="checkbox" id="plugin-sandbox-mode" checked /> 沙箱隔离执行（推荐第三方插件）</label>
          <input id="f-plugin-js" type="file" accept=".js,.mjs,text/javascript" style="display:none" />
        </div>
      </div>
      <div id="plugin-runtime-list" style="margin-top:12px;"></div>
    `;
    sbody.appendChild(pane);
  }

  function renderPluginList() {
    const box = $("plugin-runtime-list");
    if (!box) return;
    const ids = plugins.list ? plugins.list() : [];
    if (!ids.length) {
      box.innerHTML = `<div class="muted" style="font-size:13px;">尚未安装外部插件。所有插件均按需从外部加载，不嵌入主文件。</div>`;
      return;
    }
    box.innerHTML = ids.map((st) => `
      <div class="entry-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:default;">
        <div class="entry-main" style="flex:1;min-width:0;">
          <div class="entry-title" style="white-space:normal;word-break:break-word;line-height:1.35;">${esc(st.id)}</div>
          <div class="entry-sub" style="white-space:normal;word-break:break-word;line-height:1.4;margin-top:2px;">${st.active ? `运行中 · 句柄 ${st.handles}` : "已停用"}${st.sandboxed ? " · 沙箱隔离" : " · 主上下文"}</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;"><button class="btn btn-o btn-sm" data-toggle-plugin="${esc(st.id)}">${st.active ? "停用" : "启用"}</button><button class="btn btn-o btn-sm" data-remove-plugin="${esc(st.id)}" style="color:var(--err);">卸载</button></div>
      </div>
    `).join("");
  }

  const DEFAULT_PLUGIN_REGISTRY_URL = "https://raw.githubusercontent.com/qiyuan2403/CW-plugin/main/CW-plugin/registry.json";
  const DEFAULT_PLUGIN_REGISTRY_MIRROR = "https://cdn.jsdelivr.net/gh/qiyuan2403/CW-plugin@main/CW-plugin/registry.json";
  let remoteRegistryItems = [];

  function toJsDelivrFallback(rawUrl) {
    const m = String(rawUrl || "").match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
    if (!m) return "";
    return `https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${m[4]}`;
  }

  async function fetchTextWithFallback(primaryUrl, mirrorUrl = "") {
    const candidates = [primaryUrl, mirrorUrl || toJsDelivrFallback(primaryUrl)].filter(Boolean);
    let lastErr = null;
    for (const u of candidates) {
      try {
        const resp = await fetch(u, { cache: "no-cache" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return { text: await resp.text(), usedUrl: u };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error("拉取失败");
  }

  function renderRemoteRegistryList() {
    const box = $("plugin-registry-list");
    if (!box) return;
    if (!remoteRegistryItems.length) {
      box.innerHTML = "";
      return;
    }
    const installedIds = new Set((plugins.list ? plugins.list() : []).map((p) => p.id));
    box.innerHTML = remoteRegistryItems.map((it, idx) => {
      const isInstalled = installedIds.has(it.id);
      const modeLabel = it.mode === "sandbox" ? "沙盒" : "主壳";
      return `
        <div class="entry-row" style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;cursor:default;padding:10px 8px;">
          <div class="entry-main" style="flex:1;min-width:0;">
            <div class="entry-title" style="white-space:normal;word-break:break-word;line-height:1.35;">${esc(it.name || it.id)} <span class="muted" style="font-weight:400;font-size:11px;">v${esc(it.version || "1.0.0")} · ${modeLabel}</span></div>
            <div class="entry-sub" style="white-space:normal;word-break:break-word;line-height:1.45;margin-top:3px;">${esc(it.description || "")}</div>
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;padding-top:2px;">
            <button class="btn btn-o btn-sm" type="button" data-install-remote-plugin="${idx}">${isInstalled ? "更新" : "安装"}</button>
          </div>
        </div>
      `;
    }).join("");
  }

  async function installAndPersistPluginCode(rawCode, { useSandbox = false, forcedId = "" } = {}) {
    const code = String(rawCode || "").replace(/^\uFEFF/, "").trim().replace(/^<script[^>]*>\s*/i, "").replace(/\s*<\/script>$/i, "").trim();
    if (!code) return null;
    const beforeIds = new Set(plugins.list().map((p) => p.id));
    const isHostShellPlugin = /\bCWPluginHost\s*\.\s*register\s*\(/.test(code);
    if (useSandbox && isHostShellPlugin) {
      throw new Error("沙盒模式已开启，已拦截请求主壳权限的 CWPluginHost 插件；如确认信任，请取消勾选沙盒模式后重试");
    }
    const runSandboxed = Boolean(useSandbox && plugins.registerSandboxed);
    const touchedIds = new Set();
    if (runSandboxed) {
      const pid = forcedId || `sandbox_${Date.now().toString(36)}`;
      plugins.registerSandboxed(pid, code);
      await plugins.activate(pid);
      touchedIds.add(pid);
    } else {
      const fn = new Function(code);
      fn();
      for (const p of plugins.list()) {
        if (!beforeIds.has(p.id) || (forcedId && p.id === forcedId)) {
          if (!p.active) await plugins.activate(p.id);
          touchedIds.add(p.id);
        }
      }
      if (touchedIds.size === 0 && forcedId && plugins.status?.(forcedId)) {
        await plugins.activate(forcedId);
        touchedIds.add(forcedId);
      }
    }
    const saved = (await kernel.kv.get("plugins", "installed")) || [];
    const byId = new Map(saved.map((x) => [x.id, x]));
    for (const id of touchedIds) byId.set(id, { id, code, active: true, sandboxed: runSandboxed, savedAt: Date.now() });
    await kernel.kv.set("plugins", "installed", [...byId.values()]);
    renderPluginList();
    renderRemoteRegistryList();
    return [...touchedIds];
  }

  // --- Drag-and-Drop Reordering for Worldbook (#wi-list) & Regex (#rx-list) ---
  function bindListDragReorder(listId, dataAttr, fieldKey, label) {
    const el = $(listId);
    if (!el || el.__cwDndBound) return;
    el.__cwDndBound = true;
    let dragIdx = -1;
    el.addEventListener("dragstart", (ev) => {
      const row = ev.target.closest(`[data-${dataAttr}]`);
      if (!row) return;
      dragIdx = Number(row.getAttribute(`data-${dataAttr}`));
      row.style.opacity = "0.5";
      try { ev.dataTransfer.setData("text/plain", String(dragIdx)); ev.dataTransfer.effectAllowed = "move"; } catch {}
    });
    el.addEventListener("dragend", (ev) => {
      const row = ev.target.closest(`[data-${dataAttr}]`);
      if (row) row.style.opacity = "";
      dragIdx = -1;
    });
    el.addEventListener("dragover", (ev) => {
      if (dragIdx < 0) return;
      const row = ev.target.closest(`[data-${dataAttr}]`);
      if (row && Number(row.getAttribute(`data-${dataAttr}`)) !== dragIdx) ev.preventDefault();
    });
    el.addEventListener("drop", async (ev) => {
      if (dragIdx < 0) return;
      const row = ev.target.closest(`[data-${dataAttr}]`);
      if (!row) return;
      const toIdx = Number(row.getAttribute(`data-${dataAttr}`));
      if (!Number.isFinite(toIdx) || toIdx === dragIdx) return;
      ev.preventDefault();
      const cur = activeCard.peek();
      if (!cur) return;
      const list = [...(cur.data[fieldKey] || [])];
      if (dragIdx < 0 || dragIdx >= list.length || toIdx < 0 || toIdx >= list.length) return;
      const [moved] = list.splice(dragIdx, 1);
      list.splice(toIdx, 0, moved);
      const updated = await kernel.cards.commit(cur.id, cur.rev, { ...cur.data, [fieldKey]: list }, { reason: `${fieldKey}-reorder` });
      activeCard.set(updated);
      metaList.set(await kernel.cards.listMeta());
      toast(`已调整${label}顺序`, "success");
    });
  }
  bindListDragReorder("wi-list", "edit-wi", "worldInfo", "世界书条目");
  bindListDragReorder("rx-list", "edit-rx", "regexScripts", "正则脚本");

  // --- Diff Multi-Select Targeted Scope ---
  const DIFF_FIELDS = [
    ["description", "角色描述"],
    ["personality", "性格"],
    ["scenario", "场景"],
    ["first_mes", "开场白"],
    ["mes_example", "对话示例"],
    ["creator_notes", "作者备注"],
    ["system_prompt", "系统提示"],
    ["post_history_instructions", "后置指令"],
  ];
  const diffTargets = signal(new Set());
  function ensureDiffTargetBar() {
    if ($("diff-target-bar")) return;
    const bottomInner = document.querySelector(".bottom-inner");
    if (!bottomInner || !bottomInner.parentElement) return;
    const bar = document.createElement("div");
    bar.id = "diff-target-bar";
    bar.className = "hidden";
    bar.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 12px 2px;font-size:11px;";
    bar.innerHTML = `<span style="color:var(--tx3);font-weight:600;margin-right:2px;">定向Diff范围:</span>` +
      DIFF_FIELDS.map(([k, lbl]) => `<button type="button" class="btn btn-g btn-xs" data-diff-target="${k}" style="height:22px;padding:0 8px;font-size:11px;">${lbl}</button>`).join("") +
      `<button type="button" class="btn btn-g btn-xs" id="diff-target-clear" style="height:22px;padding:0 8px;font-size:11px;color:var(--tx3);">全部字段</button>`;
    bar.addEventListener("click", (ev) => {
      if (ev.target.id === "diff-target-clear") {
        diffTargets.set(new Set());
        return;
      }
      const btn = ev.target.closest("[data-diff-target]");
      if (!btn) return;
      const k = btn.dataset.diffTarget;
      const next = new Set(diffTargets.peek());
      if (next.has(k)) next.delete(k);
      else next.add(k);
      diffTargets.set(next);
    });
    bottomInner.parentElement.insertBefore(bar, bottomInner);
  }
  ensureDiffTargetBar();
  effect(() => {
    const bar = $("diff-target-bar");
    if (!bar) return;
    const show = mode() === "diff";
    bar.classList.toggle("hidden", !show);
    bar.style.display = show ? "flex" : "none";
    const sel = diffTargets();
    bar.querySelectorAll("[data-diff-target]").forEach((btn) => {
      const on = sel.has(btn.dataset.diffTarget);
      btn.classList.toggle("btn-p", on);
      btn.classList.toggle("btn-g", !on);
    });
  });

  // --- Fine-grained Signal Effects (independent subscriptions!) ---

  // 1. Theme
  effect(() => {
    document.documentElement.setAttribute("data-theme", theme());
  });

  // 2. Drawer open/close
  effect(() => {
    const open = drawerOpen();
    $("sidebar-m")?.classList.toggle("open", open);
    $("drawer-overlay")?.classList.toggle("open", open);
  });

  // 3. Active Tab + smooth Tab Glider
  effect(() => {
    const tab = activeTab();
    document.querySelectorAll(".tab-item[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    });
    document.querySelectorAll(".tab-pane").forEach((pane) => {
      pane.classList.toggle("active", pane.id === `pane-${tab}`);
    });
    const cardNow = activeCard.peek();
    if (cardNow) {
      if (tab === "world") { renderWorldbookList(cardNow); setTimeout(() => renderWorldbookList(activeCard.peek()), 0); }
      else if (tab === "regex") { renderRegexList(cardNow); setTimeout(() => renderRegexList(activeCard.peek()), 0); }
      else if (tab === "uitemplate") renderUiTemplateList(cardNow);
    }
    const activeBtn = document.querySelector(`.tab-item[data-tab="${tab}"]`);
    const glider = $("tab-glider");
    if (activeBtn && glider) {
      glider.style.width = `${activeBtn.offsetWidth}px`;
      glider.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
    }
  });

  // 4. Settings Tab
  effect(() => {
    const st = activeStab();
    document.querySelectorAll(".s-tab[data-stab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.stab === st);
    });
    document.querySelectorAll(".s-pane").forEach((pane) => {
      pane.classList.toggle("active", pane.id === `sp-${st}`);
    });
    if (st === "plugins") {
      renderPluginList();
      kernel.kv.get("plugins", "registryUrl").then((savedUrl) => {
        if (savedUrl && $("plugin-registry-url")) $("plugin-registry-url").value = savedUrl;
      }).catch(() => {});
    }
  });

  // 5. Mode toggle (create vs standalone diff)
  effect(() => {
    const m = mode();
    const isDiff = m === "diff";
    $("mode-toggle")?.classList.toggle("active", isDiff);
    const mt = $("mode-text");
    if (mt) mt.textContent = isDiff ? "Diff" : "创作";
    const pc = $("prompt-create");
    const pd = $("prompt-diff");
    if (pc) pc.style.display = isDiff ? "none" : "";
    if (pd) pd.style.display = isDiff ? "" : "none";
    const ct = $("create-tools");
    const dt = $("diff-tools");
    if (ct) ct.style.display = isDiff ? "none" : "";
    if (dt) dt.style.display = isDiff ? "" : "none";
  });

  // 6. Model label & Settings API Summary Card
  effect(() => {
    const cfg = aiConfigSignal();
    const st = apiStatus();
    const mn = $("model-name");
    if (mn) mn.textContent = currentActiveModel(cfg);
    if ($("ss-status")) $("ss-status").textContent = st === "ok" ? "连接正常" : st === "error" ? "连接失败" : "未测试";
    if ($("ss-stream")) $("ss-stream").textContent = cfg.stream !== false ? "开启" : "关闭";
    if ($("ss-mcount")) $("ss-mcount").textContent = String((cfg.models || []).length);
    if ($("ss-slot")) $("ss-slot").textContent = cfg.slot || "balanced";
    populateModelSelects(cfg);
  });

  // 6b. Filter panels reactive sync
  effect(() => {
    wiPage();
    viewportTick();
    renderWIFilters();
    if (activeTab.peek() === "world") renderWorldbookList(activeCard.peek());
  });
  effect(() => {
    rxPage();
    viewportTick();
    renderRXFilters();
    if (activeTab.peek() === "regex") renderRegexList(activeCard.peek());
  });

  // 7. Sidebar lists (desktop + mobile)
  effect(() => {
    const q = filterText().trim().toLowerCase();
    const curId = activeId();
    const items = metaList().filter((m) => !q || (m.name || "").toLowerCase().includes(q));
    reconcileSidebar($("char-list-d"), items, curId);
    reconcileSidebar($("char-list-m"), items, curId);
  });

  // 8. Active Card Fields, Stats, Badges & Lists
  effect(() => {
    const card = activeCard();
    if (!card) return;
    const d = card.data;
    const titleEl = $("char-title");
    if (titleEl) titleEl.textContent = d.name || "未命名角色";
    const letterEl = $("avatar-letter");
    const imgEl = $("avatar-img");
    if (letterEl) letterEl.textContent = (d.name || "A").slice(0, 1).toUpperCase();
    const tok = ++avatarRenderToken;
    if (card.avatarHash && imgEl) {
      resolveAvatarUrl(card.avatarHash).then((url) => {
        if (tok !== avatarRenderToken) return;
        if (url) {
          imgEl.src = url;
          imgEl.style.display = "block";
          imgEl.style.width = "100%";
          imgEl.style.height = "100%";
          imgEl.style.objectFit = "cover";
          if (letterEl) letterEl.style.display = "none";
        } else {
          imgEl.style.display = "none";
          if (letterEl) letterEl.style.display = "";
        }
      });
    } else {
      if (imgEl) { imgEl.removeAttribute("src"); imgEl.style.display = "none"; }
      if (letterEl) letterEl.style.display = "";
    }

    syncInputValue($("c-name"), d.name);
    syncInputValue($("c-desc"), d.description);
    syncInputValue($("c-personality"), d.personality);
    syncInputValue($("c-first-mes"), d.first_mes);
    syncInputValue($("c-scenario"), d.scenario);
    syncInputValue($("c-mes-example"), d.mes_example);
    syncInputValue($("c-system-prompt"), d.system_prompt);
    syncInputValue($("c-post-history"), d.post_history_instructions);
    syncInputValue($("c-creator-notes"), d.creator_notes);
    syncInputValue($("c-depth-prompt"), d.depth_prompt?.prompt || "");
    syncInputValue($("c-depth-val"), d.depth_prompt?.depth ?? 4);
    syncInputValue($("c-depth-role"), d.depth_prompt?.role || "system");

    const wiCnt = $("wi-count");
    const rxCnt = $("rx-count");
    const uiCnt = $("ui-count");
    if (wiCnt) wiCnt.textContent = String(card.meta.worldInfoCount || 0);
    if (rxCnt) rxCnt.textContent = String(card.meta.regexCount || 0);
    if (uiCnt) uiCnt.textContent = String(card.meta.uiCount || 0);

    const statsEl = $("char-key-stats");
    if (statsEl) {
      const jsonSize = JSON.stringify(d).length;
      statsEl.innerHTML = `
        <div class="key-stat"><span>内容字符</span><strong>${card.meta.contentLen}</strong></div>
        <div class="key-stat"><span>头像</span><strong>${card.avatarHash ? "已设置" : "无"}</strong></div>
        <div class="key-stat"><span>JSON</span><strong>${fmtBytes(jsonSize)}</strong></div>
        <div class="key-stat"><span>PNG预计</span><strong>${card.avatarHash ? "可导出" : "需头像"}</strong></div>
        <div class="key-stat"><span>世界书</span><strong>${card.meta.worldInfoCount} 条</strong></div>
        <div class="key-stat"><span>正则/UI</span><strong>${card.meta.regexCount} / ${card.meta.uiCount}</strong></div>
      `;
    }

    const t = activeTab.peek();
    if (t === "world") renderWorldbookList(card);
    else if (t === "regex") renderRegexList(card);
    else if (t === "uitemplate") renderUiTemplateList(card);
  });

  // --- Handlers ---
  async function handleExportJson() {
    const cur = activeCard.peek();
    if (!cur) return;
    const res = await kernel.cards.exportRphub(cur.id);
    downloadBlob(new Blob([JSON.stringify(res.payload, null, 2)], { type: "application/json" }), `${cur.data.name || "character"}.json`);
    toast("已导出 RP-Hub/V3 兼容 JSON", "success");
  }

  async function handleExportPng() {
    const cur = activeCard.peek();
    if (!cur || !cur.avatarHash) {
      toast("请先上传一张 PNG 头像", "error");
      return;
    }
    let rawBytes = null;
    try {
      const rec = await kernel.blobs?.get(cur.avatarHash);
      if (rec?.data) {
        rawBytes = rec.data instanceof Blob ? new Uint8Array(await rec.data.arrayBuffer()) : new Uint8Array(rec.data);
      }
    } catch {}
    if (!rawBytes) {
      const legacyRec = await kernel.kv.get("blobs_cache", cur.avatarHash);
      if (Array.isArray(legacyRec) && legacyRec.length) rawBytes = new Uint8Array(legacyRec);
    }
    if (!rawBytes) {
      toast("请重新上传 PNG 头像后导出", "error");
      return;
    }
    const res = await kernel.cards.exportRphub(cur.id);
    const pngBytes = injectCharacterIntoPng(rawBytes, res.payload);
    downloadBlob(new Blob([pngBytes], { type: "image/png" }), `${cur.data.name || "character"}.png`);
    toast("已导出 PNG 角色卡", "success");
  }

  let aiAbort = null;
  async function handleSendAi() {
    if (aiAbort) {
      aiAbort.abort();
      aiAbort = null;
      toast("已中断当前 AI 生成", "info");
      return;
    }
    const cur = activeCard.peek();
    if (!cur) return;
    const isDiff = mode.peek() === "diff";
    const inp = isDiff ? $("prompt-diff") : $("prompt-create");
    const q = String(inp?.value || "").trim();
    if (!q) { toast("请输入创作或修改指令", "error"); return; }
    aiAbort = new AbortController();
    const pWrap = $("progress-wrap");
    const pText = $("progress-text");
    if (pWrap) { pWrap.classList.remove("hidden"); pWrap.classList.add("show"); }
    if (pText) pText.textContent = "AI 生成中...";
    try {
      const selectedDiffFields = isDiff && diffTargets.peek().size > 0
        ? [...diffTargets.peek()]
        : ["description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions"];
      const scopedCardObj = { name: cur.data.name };
      for (const f of selectedDiffFields) scopedCardObj[f] = cur.data[f];
      const savedFws = await kernel.kv.get("presets", "frameworks");
      const activeFwId = await kernel.kv.get("presets", "active_fw_id");
      const activeFw = Array.isArray(savedFws) && savedFws.length
        ? (savedFws.find((f) => f.id === activeFwId) || savedFws[0])
        : null;
      const presetItems = Array.isArray(activeFw?.items) ? activeFw.items : null;
      const sys = isDiff
        ? buildDiffCardSystemPrompt({ selectedDiffFields, presetItems })
        : buildCreateCardSystemPrompt({ presetItems });
      const userMsg = isDiff
        ? `当前角色（已限定定向 Diff 范围：${selectedDiffFields.join(", ")}）：\n${JSON.stringify(scopedCardObj)}\n\n修改要求：${q}`
        : q;
      const onStreamChunk = ({ think, output }) => {
        if (pText) pText.textContent = `生成中 (${output.length} 字${think ? ` · 思考 ${think.length} 字` : ""})...`;
        const tPre = $("core2-progress-think");
        const oPre = $("core2-progress-output");
        if (tPre && think) tPre.textContent = think.slice(-48000);
        if (oPre && output) oPre.textContent = output.slice(-48000);
      };
      let res = await runTavilyActiveToolLoop({
        kernel,
        messages: [{ role: "system", content: sys }, { role: "user", content: userMsg }],
        stream: aiConfigSignal.peek().stream !== false,
        signal: aiAbort.signal,
        onChunk: onStreamChunk,
        onStatus: (st) => { if (pText) pText.textContent = st; },
      });
      let rawOut = res.output || res.text || "";
      const safeParseOut = (txt) => { try { return fixAndParse(txt); } catch { return null; } };
      let parsed = safeParseOut(rawOut);
      if (!isDiff && (!parsed || typeof parsed !== "object") && aiConfigSignal.peek().stream !== false) {
        if (pText) pText.textContent = "流式输出不完整，自动切换非流式重试...";
        res = await kernel.ai.invoke({
          messages: [{ role: "system", content: sys }, { role: "user", content: userMsg }],
          stream: false,
          signal: aiAbort.signal,
        });
        rawOut = res.output || res.text || "";
        parsed = safeParseOut(rawOut);
      }
      const allowedDiffFields = new Set(selectedDiffFields);
      const isOpInSelectedFields = (d) => {
        const f = String(d?.field || (typeof d?.path === "string" ? d.path.split(".")[0] : "")).trim();
        return !f || allowedDiffFields.has(f);
      };
      if (isDiff && (!Array.isArray(parsed) || !parsed.length)) {
        const frOps = parseFindReplaceDiffs(rawOut, cur.data).filter(isOpInSelectedFields);
        if (frOps.length) parsed = frOps;
      }
      if (isDiff && Array.isArray(parsed)) {
        parsed = parsed.filter(isOpInSelectedFields);
        const preview = await kernel.patch.preview(cur.id, parsed);
        pendingDiffCardId = cur.id;
        pendingDiffs.set(preview.items.map((it, idx) => {
          const parts = it.ok ? compactDiffParts(diffText(it.before ?? it.matched ?? "", it.after ?? it.replace ?? "")) : [];
          const added = parts.reduce((sum, p) => sum + (p.type === "add" ? p.text.length : 0), 0);
          const removed = parts.reduce((sum, p) => sum + (p.type === "del" ? p.text.length : 0), 0);
          return { ...it, idx, selected: it.ok, parts, added, removed };
        }));
        const listEl = $("diff-list");
        if (listEl) {
          listEl.innerHTML = pendingDiffs.peek().map((d) => {
            const inlineHtml = d.parts?.length
              ? `<div class="diff-inline" style="white-space:pre-wrap;font-size:12.5px;line-height:1.55;margin-top:6px;padding:8px;border-radius:var(--r-xs);background:var(--bg-inset);">${d.parts.map((p) =>
                  p.type === "del" ? `<del style="background:var(--err-s);color:var(--err);text-decoration:line-through;padding:0 2px;">${esc(p.text)}</del>`
                  : p.type === "add" ? `<ins style="background:var(--ok-s);color:var(--ok);text-decoration:none;padding:0 2px;">${esc(p.text)}</ins>`
                  : p.type === "gap" ? `<span style="color:var(--tx3);padding:0 4px;">${esc(p.text)}</span>`
                  : esc(p.text)
                ).join("")}</div>`
              : `${d.matched ? `<pre class="diff-old">${esc(d.matched)}</pre>` : ""}${d.replace ? `<pre class="diff-new">${esc(d.replace)}</pre>` : ""}`;
            return `
            <div class="diff-card">
              <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <span><input type="checkbox" data-diff-idx="${d.idx}" ${d.selected ? "checked" : ""} ${d.ok ? "" : "disabled"} /> ${esc(d.field)} (${d.ok ? "匹配成功" : d.error})</span>
                ${d.ok ? `<span class="mono" style="font-size:11px;"><span style="color:var(--ok);">+${d.added}</span> <span style="color:var(--err);">-${d.removed}</span></span>` : ""}
              </label>
              ${inlineHtml}
            </div>`;
          }).join("");
        }
        const okCnt = pendingDiffs.peek().filter((d) => d.selected).length;
        if ($("diff-count")) $("diff-count").textContent = `${pendingDiffs.peek().length} 处变更`;
        if ($("diff-apply-text")) $("diff-apply-text").textContent = `确认修改 (${okCnt})`;
        if ($("diff-apply")) $("diff-apply").disabled = okCnt === 0;
        openModal("modal-diff");
      } else if (parsed && typeof parsed === "object") {
        const curHasContent = Boolean(String(cur.data.description || "").trim() || String(cur.data.first_mes || "").trim());
        let target;
        if (curHasContent) {
          target = await kernel.cards.create({ ...parsed }, { reason: "ai-create" });
          activeId.set(target.id);
        } else {
          target = await kernel.cards.commit(cur.id, cur.rev, { ...cur.data, ...parsed }, { reason: "ai-create" });
        }
        activeCard.set(target);
        metaList.set(await kernel.cards.listMeta());
        if (inp) inp.value = "";
        toast(curHasContent ? "已自动新建角色卡并写入 AI 创作" : "AI 创作已写入并自动保存快照", "success");
      }
    } catch (e) {
      if (e?.name !== "AbortError") toast(e.message, "error");
    } finally {
      aiAbort = null;
      if (pWrap) { pWrap.classList.remove("show"); pWrap.classList.add("hidden"); }
    }
  }

  document.addEventListener("change", (e) => {
    const cb = e.target.closest("#diff-list input[data-diff-idx]");
    if (!cb) return;
    const idx = Number(cb.dataset.diffIdx);
    const next = pendingDiffs.peek().map((d) => (d.idx === idx ? { ...d, selected: cb.checked } : d));
    pendingDiffs.set(next);
    const cnt = next.filter((d) => d.selected).length;
    if ($("diff-apply-text")) $("diff-apply-text").textContent = `确认修改 (${cnt})`;
    if ($("diff-apply")) $("diff-apply").disabled = cnt === 0;
  });

  // --- Single Delegated Event Root ---
  document.addEventListener("click", async (e) => {
    if (suppressSwipeClick) { e.preventDefault(); e.stopPropagation(); return; }
    const t = e.target;

    // Close open dropdowns if clicking outside
    if (!t.closest(".dropdown")) {
      document.querySelectorAll(".dropdown.open").forEach((w) => w.classList.remove("open"));
    }

    if (t.closest("#menu-btn")) {
      drawerOpen.set(!drawerOpen.peek());
      return;
    }

    const tabBtn = t.closest(".tab-item[data-tab]");
    if (tabBtn) {
      activeTab.set(tabBtn.dataset.tab);
      return;
    }

    const stabBtn = t.closest(".s-tab[data-stab]");
    if (stabBtn) {
      activeStab.set(stabBtn.dataset.stab);
      return;
    }

    const delBtn = t.closest("[data-del-card]");
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.delCard;
      askConfirm("删除角色卡", "确定删除该角色卡及其快照？", async () => {
        await kernel.cards.remove(id);
        await refreshList();
        toast("已删除", "success");
      });
      return;
    }

    const pgBtn = t.closest("[data-page-kind]");
    if (pgBtn && !pgBtn.disabled) {
      const to = Number(pgBtn.dataset.pageTo);
      if (pgBtn.dataset.pageKind === "wi") wiPage.set(to);
      else if (pgBtn.dataset.pageKind === "rx") rxPage.set(to);
      return;
    }

    const editWi = t.closest("[data-edit-wi]");
    if (editWi) { openWiEditor(Number(editWi.dataset.editWi)); return; }
    const editRx = t.closest("[data-edit-rx]");
    if (editRx) { openRxEditor(Number(editRx.dataset.editRx)); return; }
    const editUi = t.closest("[data-edit-ui]");
    if (editUi) { openUiEditor(Number(editUi.dataset.editUi)); return; }

    const charRow = t.closest(".sidebar-item[data-card-id]");
    if (charRow) {
      const id = charRow.dataset.cardId;
      await flushPendingFieldCommit();
      const tok = ++selectCardToken;
      wiPage.set(1); rxPage.set(1);
      activeId.set(id);
      const loadedCard = await kernel.cards.read(id);
      if (tok === selectCardToken) activeCard.set(loadedCard);
      drawerOpen.set(false);
      return;
    }

    const togglePlug = t.closest("[data-toggle-plugin]");
    if (togglePlug) {
      const pid = togglePlug.dataset.togglePlugin;
      const st = plugins.status(pid);
      if (st?.active) plugins.deactivate(pid);
      else await plugins.activate(pid);
      const saved = (await kernel.kv.get("plugins", "installed")) || [];
      const nextSaved = saved.map((p) => (p.id === pid ? { ...p, active: !st?.active } : p));
      await kernel.kv.set("plugins", "installed", nextSaved);
      renderPluginList();
      return;
    }
    const removePlug = t.closest("[data-remove-plugin]");
    if (removePlug) {
      const pid = removePlug.dataset.removePlugin;
      plugins.unregister ? plugins.unregister(pid) : plugins.deactivate(pid);
      const saved = (await kernel.kv.get("plugins", "installed")) || [];
      await kernel.kv.set("plugins", "installed", saved.filter((p) => p.id !== pid));
      renderPluginList();
      toast(`已卸载插件 ${pid}（刷新后不再加载）`, "success");
      return;
    }
    const installRemote = t.closest("[data-install-remote-plugin]");
    if (installRemote) {
      const idx = Number(installRemote.dataset.installRemotePlugin);
      const item = remoteRegistryItems[idx];
      if (!item || !item.url) return;
      installRemote.disabled = true;
      installRemote.textContent = "拉取中...";
      try {
        const { text: code } = await fetchTextWithFallback(item.url, item.mirrorUrl || "");
        const useSandbox = item.mode === "sandbox";
        await installAndPersistPluginCode(code, { useSandbox, forcedId: item.id || "" });
        toast(`已从网络源安装并启用：${item.name || item.id}`, "success");
      } catch (err) {
        toast(`远程插件安装失败: ${err.message}`, "error");
      } finally {
        renderRemoteRegistryList();
      }
      return;
    }

    if (t.id === "rx-test-run" || t.closest("#rx-test-run")) { runRxTest(); return; }
    if (t.id === "rx-test-clear" || t.closest("#rx-test-clear")) {
      if ($("rx-test-input")) $("rx-test-input").value = "";
      if ($("rx-test-result")) $("rx-test-result").textContent = "";
      if ($("rx-test-count")) $("rx-test-count").textContent = "";
      if ($("rx-test-error")) $("rx-test-error").style.display = "none";
      return;
    }
    if (t.id === "confirm-ok" || t.closest("#confirm-ok")) {
      closeModal("modal-confirm");
      if (confirmCallback) {
        const fn = confirmCallback;
        confirmCallback = null;
        await fn();
      }
      return;
    }

    const actBtn = t.closest("[data-action]");
    if (!actBtn) return;
    const act = actBtn.dataset.action;

    if (act === "close-drawer") drawerOpen.set(false);
    else if (act === "open-settings") {
      drawerOpen.set(false);
      const cfg = aiConfigSignal.peek();
      const secs = (await kernel.kv.get("secrets", "keys")) || {};
      syncInputValue($("s-url"), cfg.baseUrl);
      if ($("s-mb")) { if (cfg.model && ![...$("s-mb").options].some((o) => o.value === cfg.model)) { const opt = document.createElement("option"); opt.value = cfg.model; opt.textContent = cfg.model; $("s-mb").appendChild(opt); } syncInputValue($("s-mb"), cfg.model); }
      syncInputValue($("s-key"), secs.apiKey || "");
      syncInputValue($("s-img-key"), secs.imgKey || "");
      syncInputValue($("s-tool-tavily-key"), secs.tavilyKey || "");
      syncInputValue($("s-ext-key"), secs.extKey || "");
      renderPluginList();
      openModal("modal-settings");
    }
    else if (act === "close-settings" || act === "close-modal") {
      const isSettings = act === "close-settings" || actBtn.closest("#modal-settings");
      if (isSettings) {
        const urlVal = $("s-url")?.value?.trim();
        const keyVal = $("s-key")?.value?.trim() || "";
        const imgKeyVal = $("s-img-key")?.value?.trim() || "";
        const tavilyVal = $("s-tool-tavily-key")?.value?.trim() || "";
        const extKeyVal = $("s-ext-key")?.value?.trim() || "";
        const modelVal = $("s-mb")?.value?.trim();
        const nextSecs = { apiKey: keyVal, imgKey: imgKeyVal, tavilyKey: tavilyVal, extKey: extKeyVal };
        for (const [k, v] of Object.entries(nextSecs)) {
          if (v) kernel.vault.set(k, v);
          else kernel.vault.delete?.(k);
        }
        await kernel.kv.set("secrets", "keys", nextSecs);
        const prev = aiConfigSignal.peek();
        const nextCfg = {
          ...prev,
          baseUrl: urlVal !== undefined ? urlVal : prev.baseUrl,
          model: modelVal || prev.model,
        };
        aiConfigSignal.set(nextCfg);
        await kernel.kv.set("ai", "config", nextCfg);
      }
      const mb = actBtn.closest(".modal-backdrop"); if (mb) mb.classList.remove("open"); else closeModal();
    }
    else if (act === "toggle-dark") {
      const next = theme.peek() === "dark" ? "light" : "dark";
      theme.set(next);
      await kernel.kv.set("ui", "theme", next);
    }
    else if (act === "toggle-mode") mode.set(mode.peek() === "diff" ? "create" : "diff");
    else if (act === "toggle-dd") {
      const ddId = actBtn.dataset.dd;
      const targetDd = ddId ? $(ddId) : actBtn.closest(".dropdown");
      document.querySelectorAll(".dropdown.open").forEach((w) => { if (w !== targetDd) w.classList.remove("open"); });
      if (targetDd) targetDd.classList.toggle("open");
    }
    else if (act === "set-model") {
      const slot = actBtn.dataset.val || "balanced";
      const prev = aiConfigSignal.peek();
      const next = { ...prev, slot, model: prev.slots?.[slot] || prev.model };
      aiConfigSignal.set(next);
      await kernel.kv.set("ai", "config", next);
      document.querySelectorAll(".dropdown.open").forEach((w) => w.classList.remove("open"));
      toast(`已切换槽位：${slot}`, "success");
    }
    else if (act === "test-api") {
      const url = $("s-url")?.value?.trim() || aiConfigSignal.peek().baseUrl;
      const key = $("s-key")?.value?.trim() || "";
      if (key) kernel.vault.set("apiKey", key);
      const token = key || (kernel.vault.has("apiKey") ? "" : "");
      if (!url) { toast("请先填写 API 地址", "error"); return; }
      try {
        const hdrs = {};
        if (key) hdrs.Authorization = `Bearer ${key}`;
        const r = await fetch(modelsEndpoint(url), { headers: hdrs });
        apiStatus.set(r.ok ? "ok" : "error");
        toast(r.ok ? "API 连接成功" : `连接失败 (${r.status})`, r.ok ? "success" : "error");
      } catch (err) {
        apiStatus.set("error");
        toast(`连接异常：${err.message}`, "error");
      }
    }
    else if (act === "fetch-models") {
      const url = $("s-url")?.value?.trim() || aiConfigSignal.peek().baseUrl;
      const key = $("s-key")?.value?.trim() || "";
      if (key) kernel.vault.set("apiKey", key);
      if (!url) { toast("请先填写 API 地址", "error"); return; }
      try {
        const hdrs = {};
        if (key) hdrs.Authorization = `Bearer ${key}`;
        const r = await fetch(modelsEndpoint(url), { headers: hdrs });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        const list = (d.data || d || []).map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean);
        apiStatus.set("ok");
        const prev = aiConfigSignal.peek();
        const firstM = list[0] || prev.model;
        const next = {
          ...prev,
          baseUrl: url,
          models: list,
          model: prev.model && list.includes(prev.model) ? prev.model : firstM,
          slots: {
            quality: prev.slots?.quality && list.includes(prev.slots.quality) ? prev.slots.quality : firstM,
            balanced: prev.slots?.balanced && list.includes(prev.slots.balanced) ? prev.slots.balanced : (list[1] || firstM),
            fast: prev.slots?.fast && list.includes(prev.slots.fast) ? prev.slots.fast : (list[list.length - 1] || firstM),
          },
        };
        aiConfigSignal.set(next);
        await kernel.kv.set("ai", "config", next);
        toast(`获取到 ${list.length} 个模型`, "success");
      } catch (err) {
        apiStatus.set("error");
        toast(`获取模型失败：${err.message}`, "error");
      }
    }
    else if (act === "clear-wi-filter") {
      wiFilter.set(new Set());
      document.querySelectorAll(".dropdown.open").forEach((w) => w.classList.remove("open"));
    }
    else if (act === "clear-rx-filter") {
      rxFilter.set(new Set());
      document.querySelectorAll(".dropdown.open").forEach((w) => w.classList.remove("open"));
    }
    else if (act === "ui-mode") {
      const mVal = actBtn.dataset.val || "create";
      document.querySelectorAll("[data-action='ui-mode']").forEach((el) => el.classList.toggle("active", el.dataset.val === mVal));
      if ($("ui-target-wrap")) {
        const showTarget = mVal === "diff";
        $("ui-target-wrap").classList.toggle("hidden", !showTarget);
        $("ui-target-wrap").style.display = showTarget ? "" : "none";
      }
      if ($("ui-source-wrap")) {
        const showSource = mVal === "fromHtml" || mVal === "html";
        $("ui-source-wrap").classList.toggle("hidden", !showSource);
        $("ui-source-wrap").style.display = showSource ? "" : "none";
      }
    }
    else if (act === "preview-ui-editor") {
      const htmlCode = $("ui-e-html")?.value || "<p style='padding:16px;font-family:sans-serif'>空模板预览</p>";
      const pvBox = $("preview-frame") || document.querySelector("#modal-preview iframe");
      if (pvBox) pvBox.srcdoc = htmlCode;
      openModal("modal-preview");
    }
    else if (act === "del-ui-editor") {
      const idx = editingUiIndex.peek();
      const cur = activeCard.peek();
      if (cur && idx >= 0) {
        const next = structuredClone(cur.data);
        next.uiTemplates.splice(idx, 1);
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "del-ui" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
        toast("已删除 UI 模板", "success");
      }
      editingUiIndex.set(-1);
      closeModal("modal-ui");
    }
    else if (act === "export-wi") {
      const cur = activeCard.peek();
      if (cur) {
        downloadBlob(new Blob([JSON.stringify({ entries: cur.data.worldInfo || [] }, null, 2)], { type: "application/json" }), `${cur.data.name || "worldbook"}-wi.json`);
        toast("已导出世界书 JSON", "success");
      }
    }
    else if (act === "export-rx") {
      const cur = activeCard.peek();
      if (cur) {
        downloadBlob(new Blob([JSON.stringify(cur.data.regexScripts || [], null, 2)], { type: "application/json" }), `${cur.data.name || "regex"}-rx.json`);
        toast("已导出正则脚本 JSON", "success");
      }
    }
    else if (act === "new-char") {
      const created = await kernel.cards.create({ name: "新角色" });
      await refreshList(created.id);
      drawerOpen.set(false);
      toast("已新建角色", "success");
    }
    else if (act === "import-char") $("f-import")?.click();
    else if (act === "pick-avatar") $("f-avatar")?.click();
    else if (act === "backup-import") $("f-backup")?.click();
    else if (act === "backup-export") {
      const metas = await kernel.cards.listMeta();
      const chars = [];
      const charAvatars = [];
      const avatars = {};
      const snapshots = {};
      const snapshotsByIndex = {};
      const u8ToB64 = (u8) => {
        let bin = "";
        for (let i = 0; i < u8.length; i += 0x8000) {
          bin += String.fromCharCode(...u8.subarray(i, Math.min(i + 0x8000, u8.length)));
        }
        return btoa(bin);
      };
      for (let idx = 0; idx < metas.length; idx += 1) {
        const m = metas[idx];
        chars.push((await kernel.cards.exportRphub(m.id)).payload);
        charAvatars.push(m.avatarHash || "");
        if (m.avatarHash && !avatars[m.avatarHash]) {
          let u8 = null;
          try {
            const rec = await kernel.blobs?.get(m.avatarHash);
            if (rec?.data) {
              u8 = rec.data instanceof Blob ? new Uint8Array(await rec.data.arrayBuffer()) : new Uint8Array(rec.data);
            }
          } catch {}
          if (!u8) {
            const legacyB = await kernel.kv.get("blobs_cache", m.avatarHash);
            if (Array.isArray(legacyB) && legacyB.length) u8 = new Uint8Array(legacyB);
          }
          if (u8) avatars[m.avatarHash] = u8ToB64(u8);
        }
        const snapList = await kernel.snapshots.list(m.id);
        snapshotsByIndex[String(idx)] = snapList;
        snapshots[m.name || m.id] = snapList;
      }
      const kvDump = {
        ui_theme: await kernel.kv.get("ui", "theme"),
        ai_config: await kernel.kv.get("ai", "config"),
        ai_providers: ((await kernel.kv.get("ai", "providers")) || []).map((p) => (p && typeof p === "object" ? { ...p, apiKey: "" } : p)),
        ws_templates: await kernel.kv.get("ws", "custom_templates"),
        ws_prefs: await kernel.kv.get("ws", "preferences"),
        presets_fw: await kernel.kv.get("presets", "frameworks"),
        presets_ext: await kernel.kv.get("presets", "ext_prompts"),
        profiles: await kernel.kv.get("profiles", "list"),
        prompt_lab: await kernel.kv.get("prompt_lab", "segments"),
        avatar_gallery: await kernel.kv.get("media", "avatar_gallery"),
        seed_list: await kernel.kv.get("media", "seed_list"),
        nai_mode: await kernel.kv.get("image", "nai_mode"),
        plugins: await kernel.kv.get("plugins", "installed"),
      };
      downloadBlob(new Blob([JSON.stringify({ version: 4, exportedAt: Date.now(), characters: chars, charAvatars, avatars, snapshotsByIndex, snapshots, kv: kvDump }, null, 2)], { type: "application/json" }), "char-workshop-2-full-backup.json");
      toast(`已导出全量备份（${chars.length} 角色 + 头像/快照/模板/插件，已自动剔除密钥）`, "success");
    }
    else if (act === "export-json") await handleExportJson();
    else if (act === "export-png") await handleExportPng();
    else if (act === "send") await handleSendAi();
    else if (act === "add-wi") {
      const cur = activeCard.peek();
      if (!cur) return;
      const next = structuredClone(cur.data);
      const maxUid = (next.worldInfo || []).reduce((m, it) => Math.max(m, Number.isFinite(Number(it?.uid)) ? Number(it.uid) : -1), -1);
      next.worldInfo = [...(next.worldInfo || []), { uid: maxUid + 1, comment: `新条目 ${(next.worldInfo?.length || 0) + 1}`, keys: [], content: "", enabled: true }];
      const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "add-wi" });
      activeCard.set(updated);
      metaList.set(await kernel.cards.listMeta());
      toast("已新建世界书条目", "success");
    }
    else if (act === "close-wi") {
      const idx = editingWiIndex.peek();
      const cur = activeCard.peek();
      if (cur && idx >= 0 && cur.data.worldInfo?.[idx]) {
        const next = structuredClone(cur.data);
        const item = next.worldInfo[idx];
        item.enabled = $("wi-e-enabled") ? $("wi-e-enabled").checked : true;
        item.comment = $("wi-e-comment")?.value || "";
        item.name = item.comment;
        const useRx = !!$("wi-e-regex")?.checked;
        item.useRegex = useRx;
        item.use_regex = useRx;
        item.keys = parseWorldInfoKeysText($("wi-e-keys")?.value || "", useRx);
        item.keyInput = item.keys.join(", ");
        item.content = $("wi-e-content")?.value || "";
        item.constant = !!$("wi-e-const")?.checked;
        item.selective = $("wi-e-sel") ? $("wi-e-sel").checked : true;
        const useProb = $("wi-e-use-probability") ? $("wi-e-use-probability").checked : true;
        item.useProbability = useProb;
        item.use_probability = useProb;
        if ($("wi-e-pos")) {
          const pv = $("wi-e-pos").value;
          item.position = pv === "0" ? "before_char" : pv === "1" ? "after_char" : pv === "4" ? "at_depth" : pv;
        }
        const ord = Number($("wi-e-order")?.value || 100);
        item.order = ord;
        item.insertion_order = ord;
        item.priority = ord;
        item.probability = Number($("wi-e-prob")?.value ?? 100);
        item.depth = Number($("wi-e-depth")?.value || 0);
        const sd = Number($("wi-e-scan-depth")?.value ?? 2);
        item.scanDepth = sd;
        item.scan_depth = sd;
        item.group = $("wi-e-group")?.value || "";
        const cp = Number($("wi-e-ctxpct")?.value ?? 100);
        item.contextPercent = cp;
        item.context_percent = cp;
        const bc = Number($("wi-e-budget")?.value ?? 0);
        item.budgetCap = bc;
        item.budget_cap = bc;
        const oa = !!$("wi-e-overflow")?.checked;
        item.overflowAlert = oa;
        item.overflow_alert = oa;
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "edit-wi" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
      }
      editingWiIndex.set(-1);
      closeModal("modal-wi");
    }
    else if (act === "del-wi-editor") {
      const idx = editingWiIndex.peek();
      const cur = activeCard.peek();
      if (cur && idx >= 0) {
        const next = structuredClone(cur.data);
        next.worldInfo.splice(idx, 1);
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "del-wi" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
        toast("已删除世界书条目", "success");
      }
      editingWiIndex.set(-1);
      closeModal("modal-wi");
    }
    else if (act === "add-rx") {
      const cur = activeCard.peek();
      if (!cur) return;
      const next = structuredClone(cur.data);
      next.regexScripts = [...(next.regexScripts || []), { name: `新正则 ${(next.regexScripts?.length || 0) + 1}`, regex: "", flags: "g", replacement: "", enabled: true }];
      const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "add-rx" });
      activeCard.set(updated);
      metaList.set(await kernel.cards.listMeta());
      openRxEditor(updated.data.regexScripts.length - 1);
    }
    else if (act === "close-rx") {
      const idx = editingRxIndex.peek();
      const cur = activeCard.peek();
      if (cur && idx >= 0 && cur.data.regexScripts?.[idx]) {
        const next = structuredClone(cur.data);
        const r = next.regexScripts[idx];
        r.disabled = !$("rx-e-disabled")?.checked;
        r.enabled = !r.disabled;
        r.name = $("rx-e-name")?.value || "";
        r.scriptName = r.name;
        r.regex = $("rx-e-find")?.value || "";
        r.findRegex = r.regex;
        r.replacement = $("rx-e-replace")?.value || "";
        r.replaceString = r.replacement;
        r.flags = getRxModalFlags() || "g";
        const pl = [];
        if ($("rx-p1")?.checked) pl.push(1);
        if ($("rx-p2")?.checked) pl.push(2);
        r.placement = pl.length ? pl : [2];
        r.markdownOnly = !!$("rx-md")?.checked;
        r.promptOnly = r.markdownOnly ? false : !!$("rx-po")?.checked;
        r.runOnEdit = !!$("rx-re")?.checked;
        const minRaw = $("rx-mind")?.value?.trim();
        const maxRaw = $("rx-maxd")?.value?.trim();
        r.minDepth = minRaw ? Number(minRaw) : null;
        r.maxDepth = maxRaw ? Number(maxRaw) : null;
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "edit-rx" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
      }
      editingRxIndex.set(-1);
      closeModal("modal-rx");
    }
    else if (act === "del-rx-editor") {
      const idx = editingRxIndex.peek();
      const cur = activeCard.peek();
      if (cur && idx >= 0) {
        const next = structuredClone(cur.data);
        next.regexScripts.splice(idx, 1);
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "del-rx" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
        toast("已删除正则脚本", "success");
      }
      editingRxIndex.set(-1);
      closeModal("modal-rx");
    }
    else if (act === "add-ui") {
      const cur = activeCard.peek();
      if (!cur) return;
      const next = structuredClone(cur.data);
      next.uiTemplates = [...(next.uiTemplates || []), { name: `新模板 ${(next.uiTemplates?.length || 0) + 1}`, html: "", enabled: true }];
      const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "add-ui" });
      activeCard.set(updated);
      metaList.set(await kernel.cards.listMeta());
      openUiEditor(updated.data.uiTemplates.length - 1);
    }
    else if (act === "close-ui" || act === "cancel-ui") {
      const idx = editingUiIndex.peek();
      const cur = activeCard.peek();
      if (act === "close-ui" && cur && idx >= 0 && cur.data.uiTemplates?.[idx]) {
        const next = structuredClone(cur.data);
        const u = next.uiTemplates[idx];
        u.enabled = $("ui-e-enabled") ? $("ui-e-enabled").checked : true;
        u.name = $("ui-e-name")?.value || "";
        u.scope = $("ui-e-scope")?.value === "global" ? "global" : "character";
        u.placement = $("ui-e-placement")?.value === "top" ? "top" : "bottom";
        u.order = Number($("ui-e-order")?.value ?? 100);
        const hVal = $("ui-e-html")?.value || "";
        u.htmlTemplate = hVal;
        u.html = hVal;
        if ($("ui-e-vars")) {
          try {
            const parsedVars = JSON.parse($("ui-e-vars").value.trim() || "{}");
            u.initialVariableState = parsedVars;
            u.variableState = structuredClone(parsedVars);
          } catch {}
        }
        if ($("ui-e-schema")) {
          const scText = $("ui-e-schema").value.trim();
          try { u.variableSchema = scText ? JSON.parse(scText) : ""; }
          catch { u.variableSchema = scText; }
        }
        const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason: "edit-ui" });
        activeCard.set(updated);
        metaList.set(await kernel.cards.listMeta());
      }
      editingUiIndex.set(-1);
      closeModal("modal-ui");
    }
    else if (act === "diff-sel-all" || act === "diff-sel-none") {
      const selAll = act === "diff-sel-all";
      const next = pendingDiffs.peek().map((d) => ({ ...d, selected: selAll && d.ok }));
      pendingDiffs.set(next);
      document.querySelectorAll("#diff-list input[data-diff-idx]").forEach((cb) => {
        if (!cb.disabled) cb.checked = selAll;
      });
      const cnt = next.filter((d) => d.selected).length;
      if ($("diff-apply-text")) $("diff-apply-text").textContent = `确认修改 (${cnt})`;
    }
    else if (act === "apply-diff") {
      const cur = activeCard.peek();
      const chosen = pendingDiffs.peek().filter((d) => d.selected);
      if (cur && chosen.length) {
        if (pendingDiffCardId && cur.id !== pendingDiffCardId) {
          toast("当前角色卡已切换，请重新生成修改方案", "error");
          return;
        }
        const stale = chosen.find((d) => d.before !== undefined && String(cur.data?.[d.field] || "") !== String(d.before || ""));
        if (stale) {
          toast(`字段 ${stale.field} 已发生变化，请重新生成修改方案`, "error");
          return;
        }
        const res = await kernel.patch.apply(cur.id, cur.rev, chosen, { reason: "standalone-diff" });
        activeCard.set(res.card);
        metaList.set(await kernel.cards.listMeta());
        toast(`已应用 ${res.appliedCount} 项 Diff`, "success");
      }
      closeModal("modal-diff");
    }
    else if (act === "clear-all") {
      askConfirm("清空所有数据", "确定清空当前全部角色卡？此操作不可撤销。", async () => {
        for (const m of metaList.peek()) await kernel.cards.remove(m.id);
        await refreshList();
        drawerOpen.set(false);
        toast("已清空", "success");
      });
    }
    else if (act === "fetch-plugin-registry") {
      const inputEl = $("plugin-registry-url");
      const url = String(inputEl?.value || DEFAULT_PLUGIN_REGISTRY_URL).trim();
      if (!url) return;
      await kernel.kv.set("plugins", "registryUrl", url);
      const box = $("plugin-registry-list");
      if (box) box.innerHTML = `<div class="muted" style="font-size:12px;">正在拉取插件清单...</div>`;
      try {
        const fallback = url === DEFAULT_PLUGIN_REGISTRY_URL ? DEFAULT_PLUGIN_REGISTRY_MIRROR : toJsDelivrFallback(url);
        const { text, usedUrl } = await fetchTextWithFallback(url, fallback);
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.plugins) ? parsed.plugins : []);
        remoteRegistryItems = list.filter((x) => x && x.url);
        renderPluginList();
        renderRemoteRegistryList();
        toast(`已加载 ${remoteRegistryItems.length} 个网络插件${usedUrl.includes("jsdelivr") ? "（已自动切换镜像）" : ""}`, "success");
      } catch (err) {
        remoteRegistryItems = [];
        if (box) box.innerHTML = `<div class="muted" style="font-size:12px;color:var(--err);">拉取失败：${esc(err.message)}</div>`;
        toast(`拉取插件清单失败: ${err.message}`, "error");
      }
    }
    else if (act === "import-plugin-file") {
      $("f-plugin-js")?.click();
    }
    else if (act === "install-plugin-code") {
      const normalizePluginCode = (raw) => String(raw || "").replace(/^\uFEFF/, "").trim().replace(/^<script[^>]*>\s*/i, "").replace(/\s*<\/script>$/i, "").trim();
      const code = normalizePluginCode($("plugin-code-input")?.value);
      if (!code) return;
      try {
        const beforeIds = new Set(plugins.list().map((p) => p.id));
        const useSandbox = !!$("plugin-sandbox-mode")?.checked;
        const isHostShellPlugin = /\bCWPluginHost\s*\.\s*register\s*\(/.test(code);
        if (useSandbox && isHostShellPlugin) {
          toast("沙盒模式已开启，已拦截请求主壳权限的 CWPluginHost 插件；如确认信任，请取消勾选沙盒模式后重试", "error");
          return;
        }
        const runSandboxed = Boolean(useSandbox && plugins.registerSandboxed);
        if (runSandboxed) {
          const pid = `sandbox_${Date.now().toString(36)}`;
          plugins.registerSandboxed(pid, code);
          await plugins.activate(pid);
        } else {
          const fn = new Function(code);
          fn();
        }
        const newlyAdded = [];
        for (const p of plugins.list()) {
          if (!beforeIds.has(p.id)) {
            if (!p.active) await plugins.activate(p.id);
            newlyAdded.push(p.id);
          }
        }
        const saved = (await kernel.kv.get("plugins", "installed")) || [];
        const byId = new Map(saved.map((x) => [x.id, x]));
        for (const id of newlyAdded) byId.set(id, { id, code, active: true, sandboxed: runSandboxed, savedAt: Date.now() });
        await kernel.kv.set("plugins", "installed", [...byId.values()]);
        renderPluginList();
        toast("外部插件已安装、启用并持久化保存", "success");
      } catch (err) {
        toast(`插件执行失败: ${err.message}`, "error");
      }
    }
    else if (act === "toggle-collapse") {
      const targetId = actBtn.dataset.target;
      if (targetId) { const el = $(targetId); if (el) el.classList.toggle("open"); actBtn.classList.toggle("open"); }
    }
  });

  // Input bindings
  const FIELD_MAP = {
    "c-name": "name",
    "c-desc": "description",
    "c-personality": "personality",
    "c-first-mes": "first_mes",
    "c-scenario": "scenario",
    "c-mes-example": "mes_example",
    "c-system-prompt": "system_prompt",
    "c-post-history": "post_history_instructions",
    "c-creator-notes": "creator_notes",
    "c-depth-prompt": "depth_prompt.prompt",
    "c-depth-val": "depth_prompt.depth",
    "c-depth-role": "depth_prompt.role",
  };

  document.addEventListener("input", (e) => {
    const id = e.target.id;
    if (FIELD_MAP[id]) queueFieldCommit(FIELD_MAP[id], e.target.value);
    if (id === "core2-sidebar-filter-d" || id === "core2-sidebar-filter-m") filterText.set(e.target.value);
  });

  document.addEventListener("change", async (e) => {
    if (e.target.dataset?.wiFilter) {
      const next = new Set(wiFilter.peek());
      if (e.target.checked) next.add(e.target.dataset.wiFilter);
      else next.delete(e.target.dataset.wiFilter);
      wiPage.set(1);
      wiFilter.set(next);
      return;
    }
    if (e.target.dataset?.rxFilter) {
      const next = new Set(rxFilter.peek());
      if (e.target.checked) next.add(e.target.dataset.rxFilter);
      else next.delete(e.target.dataset.rxFilter);
      rxPage.set(1);
      rxFilter.set(next);
      return;
    }
    if (e.target.id === "s-mq" || e.target.id === "s-mb" || e.target.id === "s-mf" || e.target.id === "s-stream") {
      const prev = aiConfigSignal.peek();
      const slots = { ...(prev.slots || {}) };
      if (e.target.id === "s-mq") slots.quality = e.target.value;
      if (e.target.id === "s-mb") slots.balanced = e.target.value;
      if (e.target.id === "s-mf") slots.fast = e.target.value;
      const stream = e.target.id === "s-stream" ? e.target.checked : prev.stream;
      const next = { ...prev, slots, stream, model: slots[prev.slot || "balanced"] || prev.model };
      aiConfigSignal.set(next);
      await kernel.kv.set("ai", "config", next);
      return;
    }
    const id = e.target.id;
    const file = e.target.files?.[0];
    if ((id === "f-import" || id === "f-backup") && file) {
      try {
        const showImportPreview = (previewObj, pngBuf, onConfirm) => {
          const m = $("modal-imp-pv");
          const bd = $("imp-pv-bd");
          const ft = $("imp-pv-ft");
          if (!m || !bd || !ft) { onConfirm(); return; }
          const d = previewObj?.data || previewObj || {};
          const wiN = Array.isArray(d.character_book?.entries) ? d.character_book.entries.length : (Array.isArray(d.worldInfo) ? d.worldInfo.length : 0);
          const rxN = Array.isArray(d.extensions?.regex_scripts) ? d.extensions.regex_scripts.length : (Array.isArray(d.regexScripts) ? d.regexScripts.length : 0);
          const imgUrl = pngBuf ? URL.createObjectURL(new Blob([pngBuf], { type: "image/png" })) : "";
          bd.innerHTML = `
            <div style="display:flex;gap:12px;align-items:flex-start;">
              ${imgUrl ? `<img src="${imgUrl}" style="width:76px;height:102px;object-fit:cover;border-radius:var(--r-md);border:1px solid var(--bd);flex-shrink:0;" />` : ""}
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                <strong style="font-size:15px;">${esc(d.name || "未命名角色")}</strong>
                <div style="font-size:12px;color:var(--tx2);">世界书 ${wiN} 条 · 正则 ${rxN} 条</div>
                <div style="font-size:12px;color:var(--tx3);white-space:pre-wrap;max-height:110px;overflow:auto;">${esc(String(d.description || "").slice(0, 220) || "(无描述)")}</div>
              </div>
            </div>`;
          ft.innerHTML = `<button class="btn btn-o btn-sm" id="imp-pv-cancel" type="button">取消</button><button class="btn btn-p btn-sm" id="imp-pv-ok" type="button">确认导入</button>`;
          m.classList.add("open");
          const cleanup = () => { if (imgUrl) URL.revokeObjectURL(imgUrl); m.classList.remove("open"); };
          $("imp-pv-cancel").onclick = cleanup;
          $("imp-pv-ok").onclick = async () => { cleanup(); await onConfirm(); };
        };

        if (file.name.toLowerCase().endsWith(".png")) {
          const buf = new Uint8Array(await file.arrayBuffer());
          const extracted = extractCharaDataFromPng(buf);
          showImportPreview(extracted, buf, async () => {
            const created = await kernel.cards.importRphub(extracted, "png-import");
            const avRes = await kernel.cards.setAvatar(created.id, created.rev, buf, "image/png");
            // Native binary Blob is already persisted via kernel.cards.setAvatar -> kernel.blobs.put
            await refreshList(created.id);
            toast(`已导入 PNG 角色卡：${created.data.name}`, "success");
          });
        } else {
          const parsed = JSON.parse(await file.text());
          if (Array.isArray(parsed.characters)) {
            const importedByName = new Map();
            const hashToBytes = new Map();
            if (parsed.avatars && typeof parsed.avatars === "object") {
              for (const [h, val] of Object.entries(parsed.avatars)) {
                let u8 = null;
                if (typeof val === "string" && val.length) {
                  const bin = atob(val);
                  u8 = new Uint8Array(bin.length);
                  for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
                } else if (Array.isArray(val) && val.length) {
                  u8 = new Uint8Array(val);
                }
                if (u8 && u8.length) {
                  await kernel.blobs.put(u8, "image/png");
                  hashToBytes.set(h, u8);
                }
              }
            }
            const importedByIndex = [];
            for (let idx = 0; idx < parsed.characters.length; idx += 1) {
              const raw = parsed.characters[idx];
              const created = await kernel.cards.importRphub(raw, "backup-import");
              const cname = created.data.name || created.id;
              importedByIndex.push(created);
              importedByName.set(cname, created);
              const avHash = (Array.isArray(parsed.charAvatars) ? parsed.charAvatars[idx] : "") || raw?.avatarHash || raw?.data?.extensions?.avatarHash;
              if (avHash && hashToBytes.has(avHash)) {
                await kernel.cards.setAvatar(created.id, created.rev, hashToBytes.get(avHash), "image/png");
              }
            }
            if (parsed.snapshotsByIndex && typeof parsed.snapshotsByIndex === "object") {
              for (const [idxKey, snapList] of Object.entries(parsed.snapshotsByIndex)) {
                const target = importedByIndex[Number(idxKey)];
                if (!target || !Array.isArray(snapList)) continue;
                for (const sp of snapList) await kernel.snapshots.importLegacy(target.id, sp);
              }
            } else if (parsed.snapshots && typeof parsed.snapshots === "object") {
              for (const [cname, snapList] of Object.entries(parsed.snapshots)) {
                const target = importedByName.get(cname);
                if (!target || !Array.isArray(snapList)) continue;
                for (const sp of snapList) await kernel.snapshots.importLegacy(target.id, sp);
              }
            }
            if (parsed.kv && typeof parsed.kv === "object") {
              const kvMap = [
                ["ui", "theme", parsed.kv.ui_theme],
                ["ai", "config", parsed.kv.ai_config],
                ["ai", "providers", parsed.kv.ai_providers],
                ["ws", "custom_templates", parsed.kv.ws_templates],
                ["ws", "preferences", parsed.kv.ws_prefs],
                ["presets", "frameworks", parsed.kv.presets_fw],
                ["presets", "ext_prompts", parsed.kv.presets_ext],
                ["profiles", "list", parsed.kv.profiles],
                ["prompt_lab", "segments", parsed.kv.prompt_lab],
                ["media", "avatar_gallery", parsed.kv.avatar_gallery],
                ["media", "seed_list", parsed.kv.seed_list],
                ["image", "nai_mode", parsed.kv.nai_mode],
                ["plugins", "installed", parsed.kv.plugins],
              ];
              for (const [ns, k, v] of kvMap) {
                if (v !== undefined && v !== null) await kernel.kv.set(ns, k, v);
              }
            }
            await refreshList();
            toast(`已恢复全量备份（${parsed.characters.length} 角色 + 配置/模板/插件）`, "success");
          } else {
            showImportPreview(parsed, null, async () => {
              const created = await kernel.cards.importRphub(parsed, "json-import");
              await refreshList(created.id);
              toast(`已导入角色卡：${created.data.name}`, "success");
            });
          }
        }
      } catch (err) {
        toast(`导入失败：${err.message}`, "error");
      }
      e.target.value = "";
    }
    if (id === "f-plugin-js" && file) {
      const code = await file.text();
      if ($("plugin-code-input")) $("plugin-code-input").value = code;
      try {
        const beforeIds = new Set(plugins.list().map((p) => p.id));
        const useSandbox = !!$("plugin-sandbox-mode")?.checked;
        const isHostShellPlugin = /\bCWPluginHost\s*\.\s*register\s*\(/.test(code);
        if (useSandbox && isHostShellPlugin) {
          toast("沙盒模式已开启，已拦截请求主壳权限的 CWPluginHost 插件；如确认信任，请取消勾选沙盒模式后重试", "error");
          e.target.value = "";
          return;
        }
        if (useSandbox && plugins.registerSandboxed) {
          const pid = file.name.replace(/\.[^.]+$/, "");
          plugins.registerSandboxed(pid, code);
          await plugins.activate(pid);
        } else {
          new Function(code)();
        }
        const addedIds = [];
        for (const p of plugins.list()) {
          if (!beforeIds.has(p.id)) {
            if (!p.active) await plugins.activate(p.id);
            addedIds.push(p.id);
          }
        }
        const saved = (await kernel.kv.get("plugins", "installed")) || [];
        const byId = new Map(saved.map((x) => [x.id, x]));
        const isSandboxed = Boolean(useSandbox && !isHostShellPlugin && plugins.registerSandboxed);
        for (const pid of addedIds) byId.set(pid, { id: pid, code, active: true, sandboxed: isSandboxed, savedAt: Date.now() });
        await kernel.kv.set("plugins", "installed", [...byId.values()]);
        renderPluginList();
        toast(`已导入、启用并持久化插件：${file.name}`, "success");
      } catch (err) {
        toast(`插件导入失败: ${err.message}`, "error");
      }
      e.target.value = "";
      return;
    }
    if (id === "f-avatar" && file) {
      const cur = activeCard.peek();
      if (cur) {
        const buf = new Uint8Array(await file.arrayBuffer());
        const res = await kernel.cards.setAvatar(cur.id, cur.rev, buf, file.type || "image/png");
        // Native binary Blob is already persisted via kernel.cards.setAvatar -> kernel.blobs.put
        activeCard.set(res.card);
        toast(res.blob.deduplicated ? "头像命中 CAS 去重" : "头像已更新", "success");
      }
      e.target.value = "";
    }
  });


  // --- Mobile Touch / Pointer Edge-Swipe Gesture for Drawer ---
  let swipeStartX = 0, swipeStartY = 0, swipeTracking = false, swipeMode = "", suppressSwipeClick = false;
  function onSwipeStart(x, y) {
    swipeStartX = x;
    swipeStartY = y;
    if (!drawerOpen.peek() && x <= 44) {
      swipeTracking = true;
      swipeMode = "open";
    } else if (drawerOpen.peek()) {
      swipeTracking = true;
      swipeMode = "close";
    } else {
      swipeTracking = false;
      swipeMode = "";
    }
  }
  function onSwipeEnd(x, y) {
    if (!swipeTracking) return;
    swipeTracking = false;
    const dx = x - swipeStartX;
    const dy = Math.abs(y - swipeStartY);
    if (dy > 70) return;
    if (swipeMode === "open" && dx > 55) { suppressSwipeClick = true; drawerOpen.set(true); setTimeout(() => { suppressSwipeClick = false; }, 120); }
    else if (swipeMode === "close" && dx < -55) { suppressSwipeClick = true; drawerOpen.set(false); setTimeout(() => { suppressSwipeClick = false; }, 120); }
  }
  document.addEventListener("touchstart", (e) => {
    const t = e.touches?.[0];
    if (t) onSwipeStart(t.clientX, t.clientY);
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    const t = e.changedTouches?.[0];
    if (t) onSwipeEnd(t.clientX, t.clientY);
  }, { passive: true });
  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch" || e.button === 0) onSwipeStart(e.clientX, e.clientY);
  }, { passive: true });
  document.addEventListener("pointerup", (e) => {
    onSwipeEnd(e.clientX, e.clientY);
  }, { passive: true });


  // --- Live Kernel Event Sync (plugins & external mutations auto-reflect in UI) ---
  let syncTimer = null;
  function scheduleKernelSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      const list = await kernel.cards.listMeta();
      metaList.set(list);
      const curId = activeId.peek();
      if (curId) {
        const fresh = await kernel.cards.read(curId);
        if (fresh) activeCard.set(fresh);
      }
    }, 30);
  }
  kernel.events.on("card:created", scheduleKernelSync);
  kernel.events.on("card:committed", scheduleKernelSync);
  kernel.events.on("card:deleted", scheduleKernelSync);
  effect(() => { const id = activeId(); if (id) kernel.events.emit("card:selected", { id }); });

  // Bind pagination size controls
  if ($("core2-wi-page-size")) {
    $("core2-wi-page-size").value = customWiPageSize.peek();
    $("core2-wi-page-size").addEventListener("change", async (e) => {
      const v = e.target.value.trim();
      customWiPageSize.set(v);
      await kernel.kv.set("ui", "wiPageSize", v);
      wiPage.set(1);
    });
  }
  if ($("core2-rx-page-size")) {
    $("core2-rx-page-size").value = customRxPageSize.peek();
    $("core2-rx-page-size").addEventListener("change", async (e) => {
      const v = e.target.value.trim();
      customRxPageSize.set(v);
      await kernel.kv.set("ui", "rxPageSize", v);
      rxPage.set(1);
    });
  }


  let resizeTimer = null;
  window.addEventListener("resize", () => {
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => viewportTick.set(viewportTick.peek() + 1), 100);
  });

  ensurePluginSettingsTab();
  await refreshList();
  // Trigger glider initial position after layout paint
  requestAnimationFrame(() => activeTab.set(activeTab.peek()));
  return Object.freeze({
    getActiveCard: () => activeCard.peek(),
    setActiveCard: (c) => activeCard.set(c),
    selectCard: async (id) => {
      await flushPendingFieldCommit();
      const tok = ++selectCardToken;
      wiPage.set(1); rxPage.set(1);
      activeId.set(id);
      const loadedCard = await kernel.cards.read(id);
      if (tok === selectCardToken) activeCard.set(loadedCard);
    },
    setTab: (tab) => activeTab.set(tab),
    openWiEditor,
    openRxEditor,
    openModal,
    closeModal,
    closeDrawer: () => drawerOpen.set(false),
    refreshPluginList: renderPluginList,
    toast,
  });
}
