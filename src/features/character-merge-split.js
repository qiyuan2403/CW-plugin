import { esc } from "../kernel/esc.js";

const MERGE_FIELDS = [
  ["description", "角色描述"], ["personality", "性格设定"], ["scenario", "场景背景"],
  ["first_mes", "开场白"], ["mes_example", "对话示例"], ["system_prompt", "系统提示词"],
];

export function mountCharacterMergeSplit({ kernel, ui }) {
  let modal = null, activeTab = "merge", dedupWi = true, dedupRx = true;
  const strategies = Object.fromEntries(MERGE_FIELDS.map(([k]) => [k, "append"]));

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-cm";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `<div class="modal-box" style="max-width:620px;max-height:88vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">角色合并与拆分</div><button class="btn btn-o btn-sm" id="cm-close" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" id="cm-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div style="display:flex;gap:6px;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);"><button class="btn btn-sm cm-tab" data-cm-tab="merge" type="button" style="flex:1;">合并角色卡</button><button class="btn btn-sm cm-tab" data-cm-tab="split" type="button" style="flex:1;">拆分为新角色</button></div><div id="cm-pane-merge" style="display:flex;flex-direction:column;gap:10px;"></div><div id="cm-pane-split" style="display:none;flex-direction:column;gap:10px;"></div></div></div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", async (e) => {
      const tabBtn = e.target.closest("[data-cm-tab]");
      if (tabBtn) { activeTab = tabBtn.dataset.cmTab; return render(); }
      const stratBtn = e.target.closest("[data-cm-strat]");
      if (stratBtn) { strategies[stratBtn.dataset.cmField] = stratBtn.dataset.cmStrat; return renderMerge(); }
      if (e.target.id === "cm-apply") await applyMerge();
      else if (e.target.id === "cs-apply") await applySplit();
    });
    modal.addEventListener("change", (e) => {
      if (e.target.id === "cm-src") updateMergePreview();
      else if (e.target.id === "cm-dedup-wi") { dedupWi = e.target.checked; updateMergePreview(); }
      else if (e.target.id === "cm-dedup-rx") { dedupRx = e.target.checked; updateMergePreview(); }
    });
    return modal;
  }

  async function renderMerge() {
    const pane = modal.querySelector("#cm-pane-merge"), cur = ui.getActiveCard();
    if (!cur) { pane.innerHTML = '<div style="padding:16px;text-align:center;color:var(--tx3);">无当前角色</div>'; return; }
    const metas = (await kernel.cards.listMeta()).filter((m) => m.id !== cur.id);
    const prevSel = pane.querySelector("#cm-src")?.value || metas[0]?.id || "";
    const stratOpts = [["keep", "保留目标"], ["replace", "采用来源"], ["append", "拼接合并"]];
    pane.innerHTML = `
      <div style="font-size:12px;color:var(--tx2);">目标角色：<strong>${esc(cur.data.name || "未命名")}</strong></div>
      <div style="display:flex;gap:8px;align-items:center;"><label style="font-size:12px;color:var(--tx2);white-space:nowrap;">选择来源角色</label><select class="select" id="cm-src" style="flex:1;">${metas.length ? metas.map((m) => `<option value="${esc(m.id)}" ${m.id === prevSel ? "selected" : ""}>${esc(m.name || "未命名")} (${m.worldInfoCount || 0}世界书)</option>`).join("") : '<option value="">暂无其他角色卡</option>'}</select></div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);overflow:hidden;">${MERGE_FIELDS.map(([k, l]) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--bd);font-size:12px;"><strong>${l}</strong><div style="display:flex;gap:4px;">${stratOpts.map(([sv, sl]) => `<button type="button" class="btn btn-xs ${(strategies[k] || "append") === sv ? "btn-p" : "btn-o"}" data-cm-field="${k}" data-cm-strat="${sv}">${sl}</button>`).join("")}</div></div>`).join("")}</div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;"><label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="cm-dedup-wi" ${dedupWi ? "checked" : ""} /> 世界书按标题去重合并</label><label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="cm-dedup-rx" ${dedupRx ? "checked" : ""} /> 正则按名称去重合并</label></div>
      <div id="cm-preview" style="padding:8px 10px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);font-size:12px;color:var(--tx2);"></div>
      <div style="display:flex;justify-content:flex-end;"><button class="btn btn-p btn-sm" id="cm-apply" type="button" ${metas.length ? "" : "disabled"}>执行合并（自动快照）</button></div>`;
    await updateMergePreview();
  }

  async function updateMergePreview() {
    const pv = modal?.querySelector("#cm-preview"), srcId = modal?.querySelector("#cm-src")?.value, cur = ui.getActiveCard();
    if (!pv || !cur || !srcId) { if (pv) pv.textContent = "请选择一个来源角色以预览合并结果。"; return; }
    const src = await kernel.cards.read(srcId);
    if (!src) return;
    const countAdd = (dst, srcArr, key, dedup) => {
      const s = new Set((dst || []).map((x) => String(x[key] || "").trim()).filter(Boolean));
      return dedup ? (srcArr || []).filter((x) => { const k = String(x[key] || "").trim(); return !k || !s.has(k); }).length : (srcArr || []).length;
    };
    pv.textContent = `预览：将从「${src.data.name || "未命名"}」合入 +${countAdd(cur.data.worldInfo, src.data.worldInfo, "comment", dedupWi)} 条世界书、+${countAdd(cur.data.regexScripts, src.data.regexScripts, "scriptName", dedupRx)} 条正则，按上方逐字段策略更新文本。`;
  }

  async function applyMerge() {
    const cur = ui.getActiveCard(), srcId = modal.querySelector("#cm-src")?.value;
    if (!cur || !srcId) return ui.toast("请先选择来源角色", "err");
    const src = await kernel.cards.read(srcId);
    if (!src) return;
    const next = structuredClone(cur.data);
    for (const [k] of MERGE_FIELDS) {
      const sv = String(src.data[k] || "").trim(), tv = String(next[k] || "").trim(), st = strategies[k] || "append";
      if (st === "replace" && sv) next[k] = sv;
      else if (st === "append" && sv) next[k] = tv ? `${tv}\n\n${sv}` : sv;
    }
    const mergeArr = (dst, srcArr, key, dedup, isWi = false) => {
      const set = new Set((dst || []).map((x) => String(x[key] || "").trim()).filter(Boolean));
      const usedUids = isWi ? new Set((dst || []).map((x) => Number(x?.uid)).filter(Number.isFinite)) : null;
      let nextUid = isWi ? (usedUids.size ? Math.max(...usedUids) + 1 : 0) : 0;
      for (const item of srcArr || []) {
        const k = String(item[key] || "").trim();
        if (!dedup || !k || !set.has(k)) {
          const clone = structuredClone(item);
          if (isWi && (clone.uid == null || usedUids.has(Number(clone.uid)))) {
            while (usedUids.has(nextUid)) nextUid++;
            clone.uid = nextUid++;
          }
          if (isWi && Number.isFinite(Number(clone.uid))) usedUids.add(Number(clone.uid));
          dst.push(clone);
          if (k) set.add(k);
        }
      }
    };
    mergeArr(next.worldInfo, src.data.worldInfo, "comment", dedupWi, true);
    mergeArr(next.regexScripts, src.data.regexScripts, "scriptName", dedupRx);
    ui.setActiveCard(await kernel.cards.commit(cur.id, cur.rev, next, { reason: `merge:${src.id}` }));
    modal.classList.remove("open");
    ui.toast(`已合并「${src.data.name || "未命名"}」并自动保存快照`);
  }

  function renderSplit() {
    const pane = modal.querySelector("#cm-pane-split"), cur = ui.getActiveCard();
    if (!cur) return;
    const wi = cur.data.worldInfo || [], rx = cur.data.regexScripts || [];
    pane.innerHTML = `
      <input class="input" id="cs-new-name" value="${esc((cur.data.name || "角色") + " · 拆分版")}" placeholder="新角色名称..." />
      <div style="font-size:12px;color:var(--tx2);font-weight:600;">选择要拆出的世界书条目 (${wi.length})</div>
      <div style="max-height:140px;overflow-y:auto;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);">${wi.length ? wi.map((e, i) => `<label style="display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid var(--bd);font-size:12px;"><input type="checkbox" data-cs-wi="${i}" checked /><span>#${i + 1} ${esc(e.comment || "未命名")}</span></label>`).join("") : '<div style="padding:10px;color:var(--tx3);font-size:12px;">暂无世界书</div>'}</div>
      <div style="font-size:12px;color:var(--tx2);font-weight:600;">选择要拆出的正则脚本 (${rx.length})</div>
      <div style="max-height:110px;overflow-y:auto;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);">${rx.length ? rx.map((r, i) => `<label style="display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid var(--bd);font-size:12px;"><input type="checkbox" data-cs-rx="${i}" checked /><span>${esc(r.scriptName || "未命名正则")}</span></label>`).join("") : '<div style="padding:10px;color:var(--tx3);font-size:12px;">暂无正则</div>'}</div>
      <div style="display:flex;justify-content:flex-end;"><button class="btn btn-p btn-sm" id="cs-apply" type="button">生成拆分新角色卡</button></div>`;
  }

  async function applySplit() {
    const cur = ui.getActiveCard();
    if (!cur) return;
    const newName = modal.querySelector("#cs-new-name")?.value?.trim() || `${cur.data.name || "角色"} · 拆分版`;
    const copy = structuredClone(cur.data);
    copy.name = newName;
    copy.worldInfo = [...modal.querySelectorAll("input[data-cs-wi]:checked")].map((x) => structuredClone(cur.data.worldInfo[Number(x.dataset.csWi)])).filter(Boolean);
    copy.regexScripts = [...modal.querySelectorAll("input[data-cs-rx]:checked")].map((x) => structuredClone(cur.data.regexScripts[Number(x.dataset.csRx)])).filter(Boolean);
    const created = await kernel.cards.create(copy, { reason: "split-card" });
    await ui.selectCard(created.id);
    modal.classList.remove("open");
    ui.toast(`已拆分创建「${newName}」`);
  }

  async function render() {
    modal.querySelectorAll(".cm-tab").forEach((b) => { const on = b.dataset.cmTab === activeTab; b.classList.toggle("btn-p", on); b.classList.toggle("btn-o", !on); });
    modal.querySelector("#cm-pane-merge").style.display = activeTab === "merge" ? "flex" : "none";
    modal.querySelector("#cm-pane-split").style.display = activeTab === "split" ? "flex" : "none";
    activeTab === "merge" ? await renderMerge() : renderSplit();
  }

  ["char-list-d", "char-list-m"].forEach((listId) => {
    const parent = document.getElementById(listId)?.parentElement;
    const footer = parent?.querySelector(".sidebar-foot, .sidebar-footer") || parent;
    const btnId = "cm-open-" + listId;
    if (footer && !document.getElementById(btnId)) {
      const btn = document.createElement("button");
      btn.type = "button"; btn.id = btnId; btn.className = "btn btn-o btn-sm"; btn.style.cssText = "width:100%;margin-top:6px;"; btn.textContent = "合并 / 拆分";
      btn.addEventListener("click", async () => { ui.closeDrawer?.(); ensureModal(); modal.classList.add("open"); await render(); });
      footer.appendChild(btn);
    }
  });
}
