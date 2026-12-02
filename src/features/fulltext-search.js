import { esc } from "../kernel/esc.js";

function isDangerousRegex(pat) {
  return /(\([^)]*[+*][^)]*\)[+*]|(\.\*){3,})/.test(String(pat || ""));
}

/**
 * Highlights matches on raw text before HTML-escaping each slice separately,
 * preventing regexes (e.g. "amp", "lt", "gt") from corrupting HTML entities like &amp;.
 */
export function highlightSearchSnippet(text, re) {
  const raw = String(text || "");
  if (!re) return esc(raw);
  try {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const localRe = new RegExp(re.source, flags);
    let out = "";
    let last = 0;
    let m;
    while ((m = localRe.exec(raw)) !== null) {
      if (m[0].length === 0) {
        localRe.lastIndex += 1;
        if (localRe.lastIndex > raw.length) break;
        continue;
      }
      if (m.index > last) out += esc(raw.slice(last, m.index));
      out += `<mark style="background:rgba(245,158,11,0.32);color:inherit;border-radius:3px;padding:0 2px;">${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  } catch {
    return esc(raw);
  }
}

export function mountFulltextSearch({ kernel, ui }) {
  let modal = null;
  let scope = "current";
  let useRegex = false;
  let history = [];
  let debounceTimer = null;
  let searchSeq = 0;

  async function loadHistory() {
    try {
      const h = await kernel.kv.get("search", "history");
      if (Array.isArray(h)) history = h;
    } catch {}
  }

  async function pushHistory(q) {
    if (!q) return;
    history = [q, ...history.filter((x) => x !== q)].slice(0, 10);
    await kernel.kv.set("search", "history", history);
    renderHistory();
  }

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-fs";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `
      <div class="modal-box" style="max-width:600px;max-height:85vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">全文搜索（含世界书 / 正则 / 作者注释）</div>
          <button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:8px;">
            <input class="input" id="fs-input" placeholder="输入关键词或正则（实时搜索）..." style="flex:1;min-width:0;" />
            <button class="btn btn-p btn-sm" id="fs-go" type="button" style="flex-shrink:0;">搜索</button>
          </div>
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm btn-p" id="fs-sc-cur" type="button">当前角色</button>
              <button class="btn btn-sm btn-o" id="fs-sc-all" type="button">全部角色</button>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm btn-p" id="fs-m-txt" type="button">文本</button>
              <button class="btn btn-sm btn-o" id="fs-m-rx" type="button">正则</button>
            </div>
          </div>
          <div id="fs-hist" style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;"></div>
          <div id="fs-results" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const inp = modal.querySelector("#fs-input");
    const syncBtns = () => {
      modal.querySelector("#fs-sc-cur").className = `btn btn-sm ${scope === "current" ? "btn-p" : "btn-o"}`;
      modal.querySelector("#fs-sc-all").className = `btn btn-sm ${scope === "all" ? "btn-p" : "btn-o"}`;
      modal.querySelector("#fs-m-txt").className = `btn btn-sm ${!useRegex ? "btn-p" : "btn-o"}`;
      modal.querySelector("#fs-m-rx").className = `btn btn-sm ${useRegex ? "btn-p" : "btn-o"}`;
    };

    modal.querySelector("#fs-sc-cur").onclick = () => { scope = "current"; syncBtns(); runSearch(false); };
    modal.querySelector("#fs-sc-all").onclick = () => { scope = "all"; syncBtns(); runSearch(false); };
    modal.querySelector("#fs-m-txt").onclick = () => { useRegex = false; syncBtns(); runSearch(false); };
    modal.querySelector("#fs-m-rx").onclick = () => { useRegex = true; syncBtns(); runSearch(false); };
    modal.querySelector("#fs-go").onclick = () => runSearch(true);

    inp.addEventListener("input", () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => runSearch(false), 220);
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); runSearch(true); }
    });

    modal.addEventListener("click", async (e) => {
      const hChip = e.target.closest("[data-fs-h]");
      if (hChip) {
        inp.value = hChip.dataset.fsH;
        await runSearch(false);
        return;
      }
      if (e.target.id === "fs-hist-clear") {
        history = [];
        await kernel.kv.set("search", "history", []);
        renderHistory();
        return;
      }
      const hitEl = e.target.closest("[data-fs-jump]");
      if (hitEl) {
        const { cardId, kind, idx } = hitEl.dataset;
        if (cardId && cardId !== ui.getActiveCard()?.id) await ui.selectCard(cardId);
        modal.classList.remove("open");
        if (kind === "wi") { ui.setTab("world"); ui.openWiEditor?.(Number(idx)); }
        else if (kind === "rx") { ui.setTab("regex"); ui.openRxEditor?.(Number(idx)); }
        else if (kind === "detail") ui.setTab("details");
        else ui.setTab("basic");
      }
    });

    return modal;
  }

  function renderHistory() {
    const box = modal?.querySelector("#fs-hist");
    if (!box) return;
    if (!history.length) { box.innerHTML = ""; return; }
    box.innerHTML = `<span style="font-size:11px;color:var(--tx3);">历史：</span>` +
      history.map((h) => `<button class="btn btn-o btn-xs" type="button" data-fs-h="${esc(h)}">${esc(h)}</button>`).join("") +
      `<button class="btn btn-o btn-xs" id="fs-hist-clear" type="button" style="color:var(--tx3);">清空</button>`;
  }

  async function runSearch(saveHist) {
    const mySeq = ++searchSeq;
    const q = modal.querySelector("#fs-input")?.value?.trim();
    const resBox = modal.querySelector("#fs-results");
    if (!q) { resBox.innerHTML = ""; return; }
    if (useRegex && isDangerousRegex(q)) {
      resBox.innerHTML = `<div style="font-size:12px;color:var(--err);">检测到可能导致卡顿的嵌套量词正则，已拦截。</div>`;
      return;
    }
    let re;
    try {
      re = useRegex ? new RegExp(q, "gi") : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    } catch (err) {
      resBox.innerHTML = `<div style="font-size:12px;color:var(--err);">正则表达式无效：${esc(err.message)}</div>`;
      return;
    }
    if (saveHist) await pushHistory(q);
    if (mySeq !== searchSeq) return;

    let cards = [];
    if (scope === "current") {
      const c = ui.getActiveCard();
      if (c) cards.push(c);
    } else {
      const metas = await kernel.cards.listMeta();
      if (mySeq !== searchSeq) return;
      const loaded = await Promise.all(metas.map((m) => kernel.cards.read(m.id)));
      if (mySeq !== searchSeq) return;
      cards = loaded.filter(Boolean);
    }

    const hits = [];
    const FIELD_DEFS = [
      ["name", "名称", "basic"], ["description", "描述", "basic"], ["personality", "性格", "basic"],
      ["first_mes", "开场白", "basic"], ["scenario", "场景", "detail"], ["mes_example", "对话示例", "detail"],
      ["system_prompt", "系统提示", "detail"], ["post_history_instructions", "后续指令", "detail"], ["creator_notes", "作者注释", "detail"],
    ];

    for (const c of cards) {
      for (const [k, lbl, kind] of FIELD_DEFS) {
        const txt = String(c.data[k] || "");
        re.lastIndex = 0;
        const m = re.exec(txt);
        if (m) {
          const start = Math.max(0, m.index - 24);
          hits.push({ cardId: c.id, cardName: c.data.name || "未命名", label: lbl, kind, idx: -1, snippet: txt.slice(start, start + 110) });
        }
      }
      (c.data.worldInfo || []).forEach((e, i) => {
        const hay = `${e.comment || ""} ${(e.keys || []).join(",")} ${e.content || ""}`;
        re.lastIndex = 0;
        const m = re.exec(hay);
        if (m) {
          const start = Math.max(0, m.index - 20);
          hits.push({ cardId: c.id, cardName: c.data.name || "未命名", label: `世界书 #${i + 1} ${e.comment || ""}`, kind: "wi", idx: i, snippet: hay.slice(start, start + 110) });
        }
      });
      (c.data.regexScripts || []).forEach((r, i) => {
        const hay = `${r.scriptName || ""} ${r.findRegex || ""} ${r.replaceString || ""}`;
        re.lastIndex = 0;
        const m = re.exec(hay);
        if (m) {
          const start = Math.max(0, m.index - 20);
          hits.push({ cardId: c.id, cardName: c.data.name || "未命名", label: `正则 · ${r.scriptName || "#" + (i + 1)}`, kind: "rx", idx: i, snippet: hay.slice(start, start + 110) });
        }
      });
      if (hits.length >= 100) break;
    }

    if (mySeq !== searchSeq) return;
    if (!hits.length) {
      resBox.innerHTML = `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">未找到匹配内容</div>`;
      return;
    }
    resBox.innerHTML = `<div style="font-size:12px;color:var(--tx3);">共命中 ${hits.length} 处（点击直达编辑）</div>` +
      hits.map((h) => `
        <div data-fs-jump="1" data-card-id="${esc(h.cardId)}" data-kind="${esc(h.kind)}" data-idx="${h.idx}" style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);cursor:pointer;">
          <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">
            <strong>${esc(h.label)}</strong>
            <span style="color:var(--tx3);">${esc(h.cardName)}</span>
          </div>
          <div style="font-size:12px;color:var(--tx2);margin-top:4px;word-break:break-word;">${highlightSearchSnippet(h.snippet, re)}</div>
        </div>`).join("");
  }

  const searchBtn = document.querySelector("[data-action='open-search'], #btn-search");
  const openFn = async () => {
    ensureModal();
    await loadHistory();
    renderHistory();
    modal.classList.add("open");
    modal.querySelector("#fs-input")?.focus();
  };
  if (searchBtn) searchBtn.addEventListener("click", openFn);
  else {
    const settingsBtn = document.querySelector("[data-action='open-settings']");
    if (settingsBtn && !document.getElementById("fs-open-btn")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "fs-open-btn";
      btn.className = "btn btn-g btn-icon";
      btn.title = "全文搜索";
      btn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;
      btn.addEventListener("click", openFn);
      settingsBtn.parentNode.insertBefore(btn, settingsBtn);
    }
  }
}
