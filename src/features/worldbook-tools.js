import { esc } from "../kernel/esc.js";
import { simulateCardWorldbook } from "../kernel/card-verifier.js";
import { normalizeWorldbookEntry, exportWorldbookEntry, exportWorldbookPosition, normalizeWorldbookPosition } from "../kernel/compat/worldbook.js";

const POS_LABELS = { "0": "角色前", "1": "角色后", "4": "按深度", system_top: "系统顶", global_note: "全局备注", user_top: "用户顶", assistant_top: "AI顶" };
const POS_ORDER = ["system_top", "global_note", "0", "1", "4", "user_top", "assistant_top"];

function downloadWbToolJson(filename, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getPosNum(e) {
  const raw = e?.position;
  if (raw === "before_char") return "0";
  if (raw === "after_char") return "1";
  if (raw === "at_depth") return "4";
  const key = String(raw ?? "1").trim();
  return POS_LABELS[key] ? key : "1";
}

export function buildSingleWorldbookExport(rawEntry = {}) {
  const normalized = normalizeWorldbookEntry({
    ...rawEntry,
    position: normalizeWorldbookPosition(rawEntry.position, 1),
  });
  const exported = exportWorldbookEntry(normalized, 0);
  return {
    ...exported,
    position: exportWorldbookPosition(normalized.position),
    insertion_order: exported.order,
  };
}

export function createWorldbookToolsFeature({ kernel, getActiveCard, toast, onCommitted, askConfirm }) {
  let modal = null, activeTab = "batch", groupMode = "group", groupFilter = "all", lastSimOutput = "", customTemplates = [];
  const selected = new Set(), collapsedGroups = new Set();
  let wsPrefs = { sortPref: "none", groupEnabled: false, groupMode: "group", groupThreshold: 100 };

  async function loadKvState() {
    try {
      const savedTpls = await kernel.kv.get("ws", "custom_templates");
      if (Array.isArray(savedTpls)) customTemplates = savedTpls;
      const savedPrefs = await kernel.kv.get("ws", "preferences");
      if (savedPrefs && typeof savedPrefs === "object") wsPrefs = { ...wsPrefs, ...savedPrefs };
    } catch {}
  }

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-ws";
    modal.setAttribute("role", "dialog");
    const tabs = [["batch", "批量编辑"], ["sim", "触发模拟"], ["group", "分组视图"], ["tpl", "模板库"], ["settings", "个性化设置"]];
    modal.innerHTML = `
      <div class="modal-box" style="max-width:660px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;"><span class="modal-title" style="white-space:nowrap;">世界书工坊</span><span class="badge" style="font-size:11px;padding:2px 8px;border-radius:99px;background:var(--bg-inset);color:var(--accent);border:1px solid var(--bd);">批量整理与触发仿真</span></div>
          <button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div id="ws-tabs" style="display:flex;gap:4px;overflow-x:auto;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);flex-shrink:0;">${tabs.map(([k, l]) => `<button class="btn btn-sm ws-tab" data-ws-tab="${k}" type="button" style="white-space:nowrap;flex:1;">${l}</button>`).join("")}</div>
          <div id="ws-p-batch" class="ws-pane" style="display:flex;flex-direction:column;gap:10px;"></div><div id="ws-p-sim" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div><div id="ws-p-group" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div><div id="ws-p-tpl" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div><div id="ws-p-settings" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div>
        </div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", (e) => {
      const tabBtn = e.target.closest("[data-ws-tab]");
      if (tabBtn) { activeTab = tabBtn.dataset.wsTab; return renderCurrentTab(); }
      const actEl = e.target.closest("[data-ws-act]");
      if (actEl) handleAction(actEl.dataset.wsAct, actEl);
    });
    modal.addEventListener("change", (e) => {
      const t = e.target;
      if (t.matches("[data-ws-chk]")) { const idx = Number(t.dataset.wsChk); t.checked ? selected.add(idx) : selected.delete(idx); updateSelBadge(); }
      else if (t.id === "wg-m") { groupMode = t.value; groupFilter = "all"; renderGroupTab(); }
      else if (t.id === "wg-f") { groupFilter = t.value; renderGroupTab(); }
      else if (t.id === "wt-file" && t.files?.[0]) { importTemplateFile(t.files[0]); t.value = ""; }
    });
    return modal;
  }

  const getEntries = () => (Array.isArray(getActiveCard()?.data?.worldInfo) ? getActiveCard().data.worldInfo : []);
  const updateSelBadge = () => { const b = modal?.querySelector("#ws-sel-count"); if (b) b.textContent = `${selected.size} / ${getEntries().length} 已选中`; };

  async function commitEntries(nextEntries, reason = "worldbook-batch") {
    const card = getActiveCard();
    if (!card) return;
    const next = structuredClone(card.data);
    next.worldInfo = nextEntries;
    const updated = await kernel.cards.commit(card.id, card.rev, next, { reason });
    onCommitted?.(updated);
    renderCurrentTab();
  }

  function renderBatchTab() {
    const pane = modal.querySelector("#ws-p-batch"), entries = getEntries();
    for (const idx of [...selected]) if (idx < 0 || idx >= entries.length) selected.delete(idx);
    const listRows = entries.length
      ? entries.map((e, i) => `<label style="display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--bd);cursor:pointer;font-size:13px;"><input type="checkbox" data-ws-chk="${i}" ${selected.has(i) ? "checked" : ""} /><span class="mono" style="font-size:11px;color:var(--accent);min-width:26px;">#${i + 1}</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;">${esc(e.comment || "未命名")}</span><span style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:${e.enabled !== false ? "var(--accent)" : "var(--tx3)"};">${e.enabled !== false ? "启" : "禁"}</span><span style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:var(--tx2);">${POS_LABELS[getPosNum(e)]}</span><span class="mono" style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:var(--tx3);">${Number(e.order ?? 100)}</span></label>`).join("")
      : '<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">当前角色暂无世界书条目</div>';
    const acc = (title, body) => `<details style="border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);padding:8px 12px;"><summary style="cursor:pointer;font-size:13px;font-weight:600;list-style:none;display:flex;justify-content:space-between;align-items:center;"><span>${title}</span><span style="color:var(--tx3);font-size:11px;">▾</span></summary><div style="margin-top:8px;">${body}</div></details>`;
    const singleAcc = (title, inp, act, lbl = "应用") => acc(title, `<div style="display:flex;gap:8px;align-items:center;">${inp}<button class="btn btn-p btn-sm" type="button" data-ws-act="${act}">${lbl}</button></div>`);
    const pairAcc = (title, id1, p1, id2, act) => acc(title, `<div style="display:flex;gap:6px;flex-wrap:wrap;"><input class="input" id="${id1}" placeholder="${p1}" style="flex:1;min-width:110px;" /><input class="input" id="${id2}" placeholder="替换为" style="flex:1;min-width:110px;" /><button class="btn btn-p btn-sm" type="button" data-ws-act="${act}">替换</button></div>`);
    const accordions = [
      singleAcc("修改插入位置", `<select class="select" id="wb-v-pos" style="flex:1;">${POS_ORDER.map((p) => `<option value="${p}">${POS_LABELS[p]}</option>`).join("")}</select>`, "apply-pos"),
      singleAcc("修改概率", '<input class="input" id="wb-v-prob" type="number" min="0" max="100" value="100" placeholder="0-100" style="flex:1;" />', "apply-prob"),
      singleAcc("修改深度", '<input class="input" id="wb-v-depth" type="number" min="0" value="4" placeholder="插入深度" style="flex:1;" />', "apply-depth"),
      singleAcc("修改扫描深度", '<input class="input" id="wb-v-scandepth" type="number" min="0" value="2" placeholder="扫描深度" style="flex:1;" />', "apply-scandepth"),
      singleAcc("修改排序值", '<input class="input" id="wb-v-order" type="number" value="100" placeholder="排序值 order" style="flex:1;" />', "apply-order"),
      singleAcc("批量添加关键词", '<input class="input" id="wb-v-akw" placeholder="逗号分隔的关键词..." style="flex:1;" />', "apply-akw", "添加"),
      pairAcc("批量替换关键词", "wb-v-fkw", "查找关键词", "wb-v-rkw", "apply-rkw"),
      pairAcc("批量替换正文", "wb-v-fc", "查找正文内容", "wb-v-rc", "apply-rc"),
      singleAcc("批量添加前缀", '<input class="input" id="wb-v-pf" placeholder="正文前缀文本..." style="flex:1;" />', "apply-pf", "添加"),
      singleAcc("批量添加后缀", '<input class="input" id="wb-v-sf" placeholder="正文后缀文本..." style="flex:1;" />', "apply-sf", "添加"),
    ].join("");
    pane.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">${[["sel-all", "全选"], ["sel-inv", "反选"], ["sel-const", "选常驻"], ["sel-dyn", "选动态"], ["sel-dis", "选禁用"], ["sel-none", "清空选择"]].map(([a, l]) => `<button class="btn btn-o btn-xs" type="button" data-ws-act="${a}">${l}</button>`).join("")}</div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;"><span style="font-size:11px;color:var(--tx3);">按位置：</span>${POS_ORDER.map((p) => `<button class="btn btn-o btn-xs" type="button" data-ws-act="sel-pos" data-val="${p}">${POS_LABELS[p]}</button>`).join("")}</div>
      <div><span id="ws-sel-count" style="font-size:12px;padding:3px 10px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);color:var(--accent);font-weight:600;">${selected.size} / ${entries.length} 已选中</span></div>
      <div style="max-height:190px;overflow-y:auto;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);">${listRows}</div>
      <div style="font-size:11px;color:var(--tx3);text-align:center;">批量操作（对选中条目生效）</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-enable">批量启用</button><button class="btn btn-o btn-sm" type="button" data-ws-act="batch-disable">批量禁用</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-reorder">自动重排序</button><button class="btn btn-o btn-sm" type="button" data-ws-act="batch-export">导出选中</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-delete" style="color:var(--err);">删除选中</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">${accordions}</div>`;
  }

  function renderSimTab() {
    const pane = modal.querySelector("#ws-p-sim");
    if (!pane.querySelector("#tr-ctx")) {
      pane.innerHTML = `<textarea class="textarea" id="tr-ctx" style="min-height:86px;" placeholder="输入测试对话上下文（每行一条消息，用于模拟关键词触发与递归扫描）..."></textarea><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><button class="btn btn-p btn-sm" id="tr-run" type="button" data-ws-act="sim-run">运行触发模拟</button><button class="btn btn-o btn-sm" id="tr-copy" type="button" data-ws-act="sim-copy">复制触发正文</button><label style="font-size:12px;color:var(--tx2);display:flex;align-items:center;gap:4px;"><input type="checkbox" id="tr-rec" checked /> 启用递归扫描</label></div><div id="tr-out" style="display:flex;flex-direction:column;gap:8px;"></div>`;
    }
  }

  function runTriggerSim() {
    const entries = getEntries(), ctxText = modal.querySelector("#tr-ctx")?.value || "", allowRec = modal.querySelector("#tr-rec")?.checked !== false, out = modal.querySelector("#tr-out");
    if (!out) return;
    const sim = simulateCardWorldbook({ worldInfo: entries }, ctxText, { allowRecursion: allowRec, maxPasses: allowRec ? 3 : 1 });
    const hits = sim.hits.map((h) => ({
      entry: entries[h.index] || {},
      idx: h.index,
      reason: h.reason === "constant" ? "常驻" : h.reason === "keyword" ? "关键词命中" : `递归第${h.pass}层`,
      matchedKeys: h.matchedKeys || [],
    }));
    const totalChars = sim.totalChars;
    lastSimOutput = hits.map((h) => `[${h.entry.comment || "未命名"}]\n${h.entry.content || ""}`).join("\n\n");
    out.innerHTML = !hits.length
      ? `<div style="padding:14px;border:1px solid var(--bd);border-radius:var(--r-md);color:var(--tx3);font-size:13px;">未触发任何条目（共扫描 ${entries.length} 条）。</div>`
      : `<div style="font-size:12px;color:var(--tx2);padding:6px 10px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);">命中 <strong>${hits.length}</strong> / ${entries.length} 条 · 共 <strong>${totalChars}</strong> 字（约 ${Math.ceil(totalChars * 0.6)} 词元）</div>`
        + hits.map((h) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);"><div style="display:flex;justify-content:space-between;gap:8px;align-items:center;"><strong style="font-size:13px;">#${h.idx + 1} ${esc(h.entry.comment || "未命名")}</strong><span style="font-size:11px;color:var(--accent);">${esc(h.reason)}</span></div>${h.matchedKeys.length ? `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">${h.matchedKeys.map((k) => `<span style="font-size:11px;padding:1px 6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);">${esc(k)}</span>`).join("")}</div>` : ""}<div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;max-height:72px;overflow:hidden;">${esc(String(h.entry.content || "").slice(0, 180))}</div></div>`).join("");
  }

  const getGroupKey = (e) => (groupMode === "position" ? POS_LABELS[getPosNum(e)] : groupMode === "mode" ? (e.constant ? "常驻条目" : "关键词动态") : groupMode === "status" ? (e.enabled === false ? "已禁用" : "已启用") : (String(e.group || "").trim() || "未分组"));

  function renderGroupTab() {
    const pane = modal.querySelector("#ws-p-group"), entries = getEntries(), groups = new Map();
    entries.forEach((e, i) => { const k = getGroupKey(e); if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ entry: e, idx: i }); });
    const groupNames = [...groups.keys()], visible = groupFilter === "all" ? groupNames : groupNames.filter((n) => n === groupFilter);
    const cardsHtml = visible.length
      ? visible.map((gName) => {
          const list = groups.get(gName) || [], closed = collapsedGroups.has(gName);
          return `<div style="border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);overflow:hidden;"><div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:${closed ? "none" : "1px solid var(--bd)"};"><button type="button" data-ws-act="grp-toggle" data-val="${esc(gName)}" style="background:none;border:none;color:var(--tx);font-weight:600;font-size:13px;cursor:pointer;display:flex;align-items:center;gap:6px;"><span>${closed ? "▸" : "▾"}</span><span>${esc(gName)}</span></button><div style="display:flex;align-items:center;gap:6px;"><span class="mono" style="font-size:11px;padding:1px 7px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);color:var(--accent);">${list.length}</span><button class="btn btn-o btn-xs" type="button" data-ws-act="grp-export" data-val="${esc(gName)}">导出</button></div></div>${closed ? "" : `<div>${list.map(({ entry: e, idx }) => `<div style="display:flex;align-items:center;gap:8px;padding:7px 12px;border-bottom:1px solid var(--bd);font-size:12px;"><span class="mono" style="color:var(--accent);min-width:26px;">#${idx + 1}</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(e.comment || "未命名")}</span><span style="padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:${e.enabled !== false ? "var(--accent)" : "var(--tx3)"};">${e.enabled !== false ? "启" : "禁"}</span><span class="mono" style="color:var(--tx3);">${String(e.content || "").length}字</span></div>`).join("")}</div>`}</div>`;
        }).join("")
      : '<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">暂无分组条目</div>';
    pane.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><span style="font-size:12px;color:var(--tx2);">分组方式</span>
        <select class="select" id="wg-m" style="flex:1;min-width:120px;">${[["group", "Group 字段"], ["position", "插入位置"], ["mode", "触发模式"], ["status", "启用状态"]].map(([v, l]) => `<option value="${v}" ${groupMode === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <select class="select" id="wg-f" style="flex:1;min-width:110px;"><option value="all">全部 (${groupNames.length})</option>${groupNames.map((n) => `<option value="${esc(n)}" ${groupFilter === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:6px;"><button class="btn btn-o btn-xs" id="wg-ea" type="button" data-ws-act="grp-expand-all">展开全部</button><button class="btn btn-o btn-xs" id="wg-ca" type="button" data-ws-act="grp-collapse-all">折叠全部</button></div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);font-size:12px;display:flex;flex-direction:column;gap:6px;"><div style="color:var(--tx3);">分组概览</div><div style="display:flex;justify-content:space-between;"><span>总条目</span><strong class="mono">${entries.length}</strong></div><div style="display:flex;justify-content:space-between;"><span>分组数</span><strong class="mono">${groupNames.length}</strong></div></div>
      <div style="display:flex;flex-direction:column;gap:8px;">${cardsHtml}</div>`;
  }

  function renderTplTab() {
    const pane = modal.querySelector("#ws-p-tpl");
    const listHtml = customTemplates.length
      ? customTemplates.map((t) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><div><strong style="font-size:13px;">${esc(t.name)}</strong><span style="font-size:11px;color:var(--tx3);margin-left:6px;">${(t.entries || []).length} 条 · 自定义</span></div><div style="display:flex;gap:4px;"><button class="btn btn-p btn-xs" type="button" data-ws-act="tpl-append" data-val="${esc(t.id)}">追加</button><button class="btn btn-o btn-xs" type="button" data-ws-act="tpl-replace" data-val="${esc(t.id)}">覆盖</button><button class="btn btn-o btn-xs" type="button" data-ws-act="tpl-del" data-val="${esc(t.id)}" style="color:var(--err);">删</button></div></div><div style="font-size:12px;color:var(--tx2);">${esc(t.description || "")}</div></div>`).join("")
      : '<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">暂无自定义模板（可点击上方「保存当前为模板」或「导入模板 JSON」）</div>';
    pane.innerHTML = `<div style="display:flex;gap:6px;flex-wrap:wrap;"><button class="btn btn-p btn-sm" id="wt-save" type="button" data-ws-act="tpl-save-current">保存当前为模板</button><button class="btn btn-o btn-sm" id="wt-imp" type="button" data-ws-act="tpl-import">导入模板 JSON</button><button class="btn btn-o btn-sm" id="wt-expall" type="button" data-ws-act="tpl-export-all">导出自定义模板</button><input type="file" id="wt-file" accept=".json" style="display:none;" /></div><div style="display:flex;flex-direction:column;gap:8px;">${listHtml}</div>`;
  }

  function renderSettingsTab() {
    const pane = modal.querySelector("#ws-p-settings");
    pane.innerHTML = `
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:12px;background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:12px;color:var(--tx3);font-weight:600;">排序偏好</div>
        <div style="font-size:12px;color:var(--tx2);">选择世界书条目的排序方式，保存后可在添加/导入条目时按偏好排列。</div>
        <select class="select" id="wss-sort-pref">${[["none", "不排序（按原始顺序）"], ["order-asc", "按排序值升序 (Order ↑)"], ["order-desc", "按排序值降序 (Order ↓)"], ["position", "按插入位置分组"], ["comment", "按条目标题排序"]].map(([v, l]) => `<option value="${v}" ${wsPrefs.sortPref === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      </div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:12px;background:var(--bg-card);display:flex;flex-direction:column;gap:10px;">
        <div style="font-size:12px;color:var(--tx3);font-weight:600;">分组设置</div>
        <label style="display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:500;"><span>启用分组</span><input type="checkbox" class="toggle toggle-sm" id="wss-grp-enabled" ${wsPrefs.groupEnabled ? "checked" : ""} /></label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <div style="flex:1;min-width:130px;display:flex;flex-direction:column;gap:4px;"><label style="font-size:12px;color:var(--tx2);">分组方式</label><select class="select" id="wss-grp-mode">${[["group", "Group 字段"], ["position", "插入位置"], ["mode", "触发模式"]].map(([v, l]) => `<option value="${v}" ${wsPrefs.groupMode === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
          <div style="flex:1;min-width:110px;display:flex;flex-direction:column;gap:4px;"><label style="font-size:12px;color:var(--tx2);">分组阈值</label><input class="input" id="wss-grp-threshold" type="number" min="1" value="${Number(wsPrefs.groupThreshold || 100)}" /></div>
        </div>
        <div><button class="btn btn-p btn-sm" type="button" data-ws-act="save-settings">保存设置</button></div>
      </div>`;
  }

  async function importTemplateFile(file) {
    try {
      const parsed = JSON.parse(await file.text()), items = Array.isArray(parsed) ? parsed : [parsed];
      let count = 0;
      for (const it of items) {
        if (Array.isArray(it?.entries)) {
          customTemplates.push({ id: `ct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name: String(it.name || file.name.replace(/\.json$/i, "")), description: String(it.description || "导入的世界书模板"), entries: it.entries });
          count++;
        }
      }
      await kernel.kv.set("ws", "custom_templates", customTemplates);
      renderTplTab();
      toast(`已导入 ${count} 个模板`);
    } catch (err) { toast("模板导入失败：" + err.message, "err"); }
  }

  async function handleAction(act, el) {
    const entries = getEntries(), q = (s) => modal.querySelector(s);
    const selActions = {
      "sel-all": () => entries.forEach((_, i) => selected.add(i)),
      "sel-none": () => selected.clear(),
      "sel-inv": () => entries.forEach((_, i) => (selected.has(i) ? selected.delete(i) : selected.add(i))),
      "sel-const": () => { selected.clear(); entries.forEach((e, i) => { if (e.constant) selected.add(i); }); },
      "sel-dyn": () => { selected.clear(); entries.forEach((e, i) => { if (!e.constant) selected.add(i); }); },
      "sel-dis": () => { selected.clear(); entries.forEach((e, i) => { if (e.enabled === false) selected.add(i); }); },
      "sel-pos": () => { selected.clear(); entries.forEach((e, i) => { if (getPosNum(e) === String(el.dataset.val)) selected.add(i); }); },
    };
    if (selActions[act]) { selActions[act](); return renderBatchTab(); }
    if (act === "sim-run") return runTriggerSim();
    if (act === "sim-copy") { if (!lastSimOutput) return toast("请先运行触发模拟", "err"); await navigator.clipboard?.writeText(lastSimOutput).catch(() => {}); return toast("已复制触发结果"); }
    if (act === "grp-toggle") { const k = el.dataset.val; collapsedGroups.has(k) ? collapsedGroups.delete(k) : collapsedGroups.add(k); return renderGroupTab(); }
    if (act === "grp-expand-all") { collapsedGroups.clear(); return renderGroupTab(); }
    if (act === "grp-collapse-all") { entries.forEach((e) => collapsedGroups.add(getGroupKey(e))); return renderGroupTab(); }
    if (act === "grp-export") { const k = el.dataset.val, list = entries.filter((e) => getGroupKey(e) === k); downloadWbToolJson(`worldbook-group-${k}.json`, list); return toast(`已导出分组「${k}」(${list.length} 条)`); }
    if (act === "tpl-save-current") {
      if (!entries.length) return toast("当前世界书为空", "err");
      const name = prompt("输入模板名称：", `${getActiveCard()?.data?.name || "角色"} 世界书模板`);
      if (!name) return;
      customTemplates.push({ id: `ct_${Date.now()}`, name: name.trim(), description: `包含 ${entries.length} 条世界书条目`, entries: structuredClone(entries) });
      await kernel.kv.set("ws", "custom_templates", customTemplates);
      renderTplTab();
      return toast("已保存为自定义模板");
    }
    if (act === "tpl-import") return q("#wt-file")?.click();
    if (act === "tpl-export-all") { if (!customTemplates.length) return toast("暂无自定义模板", "err"); downloadWbToolJson("worldsmith-templates.json", customTemplates); return toast("已导出自定义模板"); }
    if (act === "tpl-append" || act === "tpl-replace") {
      const tpl = customTemplates.find((t) => t.id === el.dataset.val);
      if (!tpl) return;
      const cloned = structuredClone(tpl.entries || []);
      await commitEntries(act === "tpl-replace" ? cloned : [...structuredClone(entries), ...cloned], "worldbook-template");
      return toast(`${act === "tpl-replace" ? "已覆盖" : "已追加"}模板「${tpl.name}」(${cloned.length} 条)`);
    }
    if (act === "tpl-del") { customTemplates = customTemplates.filter((t) => t.id !== el.dataset.val); await kernel.kv.set("ws", "custom_templates", customTemplates); renderTplTab(); return toast("已删除自定义模板"); }
    if (act === "save-settings") {
      wsPrefs = { sortPref: q("#wss-sort-pref")?.value || "none", groupEnabled: !!q("#wss-grp-enabled")?.checked, groupMode: q("#wss-grp-mode")?.value || "group", groupThreshold: Math.max(1, Number(q("#wss-grp-threshold")?.value || 100)) };
      groupMode = wsPrefs.groupMode;
      await kernel.kv.set("ws", "preferences", wsPrefs);
      return toast("世界书工坊设置已保存");
    }

    const idxs = [...selected].sort((a, b) => a - b);
    if (!idxs.length) return toast("请先勾选至少一条世界书条目", "err");
    if (act === "batch-export") { downloadWbToolJson("worldbook-selected.json", idxs.map((i) => entries[i])); return toast(`已导出 ${idxs.length} 条选中条目`); }
    const next = structuredClone(entries);
    if (act === "batch-delete") {
      const doDelete = async () => {
        const drop = new Set(idxs);
        selected.clear();
        await commitEntries(next.filter((_, i) => !drop.has(i)), "worldbook-batch-delete");
        toast(`已删除 ${idxs.length} 条条目`);
      };
      if (typeof askConfirm === "function") {
        askConfirm("批量删除世界书条目", `确定删除选中的 ${idxs.length} 条世界书条目？此操作不可撤销。`, doDelete);
        return;
      }
      return doDelete();
    }
    const ops = {
      "batch-enable": () => idxs.forEach((i) => { next[i].enabled = true; }),
      "batch-disable": () => idxs.forEach((i) => { next[i].enabled = false; }),
      "batch-reorder": () => idxs.forEach((i, k) => { next[i].order = next[i].insertion_order = (k + 1) * 10; }),
      "apply-pos": () => { const raw = String(q("#wb-v-pos")?.value ?? "1"), v = /^\d+$/.test(raw) ? Number(raw) : raw; idxs.forEach((i) => { next[i].position = v; }); },
      "apply-prob": () => { const raw = String(q("#wb-v-prob")?.value ?? "").trim(), n = Number(raw); if (!raw || !Number.isFinite(n)) return toast("请输入有效的概率值 (0-100)", "err"), false; const v = Math.min(100, Math.max(0, n)); idxs.forEach((i) => { next[i].probability = v; next[i].useProbability = true; }); },
      "apply-depth": () => { const raw = String(q("#wb-v-depth")?.value ?? "").trim(), n = Number(raw); if (!raw || !Number.isFinite(n)) return toast("请输入有效的深度值", "err"), false; const v = Math.max(0, n); idxs.forEach((i) => { next[i].depth = v; }); },
      "apply-scandepth": () => { const raw = String(q("#wb-v-scandepth")?.value ?? "").trim(), n = Number(raw); if (!raw || !Number.isFinite(n)) return toast("请输入有效的扫描深度", "err"), false; const v = Math.max(0, n); idxs.forEach((i) => { next[i].scanDepth = v; }); },
      "apply-order": () => { const raw = String(q("#wb-v-order")?.value ?? "").trim(), n = Number(raw); if (!raw || !Number.isFinite(n)) return toast("请输入有效的排序值", "err"), false; idxs.forEach((i) => { next[i].order = next[i].insertion_order = n; }); },
      "apply-akw": () => {
        const add = String(q("#wb-v-akw")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        if (!add.length) return toast("请输入要添加的关键词", "err"), false;
        idxs.forEach((i) => { next[i].keys = [...new Set([...(Array.isArray(next[i].keys) ? next[i].keys : []), ...add])]; });
      },
      "apply-rkw": () => {
        const f = String(q("#wb-v-fkw")?.value || "").trim(), r = String(q("#wb-v-rkw")?.value || "").trim();
        if (!f) return toast("请输入要查找的关键词", "err"), false;
        idxs.forEach((i) => { next[i].keys = (Array.isArray(next[i].keys) ? next[i].keys : []).map((k) => (k === f ? r : k)).filter(Boolean); });
      },
      "apply-rc": () => {
        const f = String(q("#wb-v-fc")?.value || ""), r = String(q("#wb-v-rc")?.value || "");
        if (!f) return toast("请输入要查找的正文文本", "err"), false;
        idxs.forEach((i) => { next[i].content = String(next[i].content || "").split(f).join(r); });
      },
      "apply-pf": () => { const pf = String(q("#wb-v-pf")?.value || ""); idxs.forEach((i) => { next[i].content = pf + String(next[i].content || ""); }); },
      "apply-sf": () => { const sf = String(q("#wb-v-sf")?.value || ""); idxs.forEach((i) => { next[i].content = String(next[i].content || "") + sf; }); },
    };
    if (!ops[act] || ops[act]() === false) return;
    await commitEntries(next, `worldbook-${act}`);
    toast(`已对 ${idxs.length} 条条目应用修改`);
  }

  function renderCurrentTab() {
    if (!modal) return;
    modal.querySelectorAll(".ws-tab").forEach((b) => { const on = b.dataset.wsTab === activeTab; b.classList.toggle("btn-p", on); b.classList.toggle("btn-o", !on); });
    ["batch", "sim", "group", "tpl", "settings"].forEach((k) => { const p = modal.querySelector(`#ws-p-${k}`); if (p) p.style.display = k === activeTab ? "flex" : "none"; });
    ({ batch: renderBatchTab, sim: renderSimTab, group: renderGroupTab, tpl: renderTplTab, settings: renderSettingsTab })[activeTab]?.();
  }

  return { async open(tab = "batch") { ensureModal(); await loadKvState(); activeTab = tab; modal.classList.add("open"); renderCurrentTab(); } };
}

export function mountWorldbookTools({ kernel, ui, store }) {
  const feat = createWorldbookToolsFeature({ kernel, getActiveCard: ui.getActiveCard, toast: ui.toast, askConfirm: ui.askConfirm, onCommitted: (c) => ui.setActiveCard(c) });
  store?.registerActions({
    "open-worldsmith": () => feat.open("batch"),
    "import-wi": () => document.getElementById("f-wi-import")?.click(),
    "export-wi-editor": () => {
      const g = (id) => document.getElementById(id);
      const entry = buildSingleWorldbookExport({
        enabled: g("wi-e-enabled")?.checked !== false, comment: g("wi-e-comment")?.value || "未命名条目",
        keys: (g("wi-e-keys")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        content: g("wi-e-content")?.value || "", constant: !!g("wi-e-const")?.checked,
        selective: g("wi-e-sel")?.checked !== false, useRegex: !!g("wi-e-regex")?.checked,
        position: g("wi-e-pos")?.value ?? "1", order: Number(g("wi-e-order")?.value || 100),
        probability: Number(g("wi-e-prob")?.value ?? 100), useProbability: g("wi-e-use-probability")?.checked !== false,
        depth: Number(g("wi-e-depth")?.value || 4), scanDepth: Number(g("wi-e-scan-depth")?.value || 2),
        group: g("wi-e-group")?.value || "", contextPercent: Number(g("wi-e-ctxpct")?.value ?? 100),
        budgetCap: Number(g("wi-e-budget")?.value || 0), overflowAlert: !!g("wi-e-overflow")?.checked,
      });
      downloadWbToolJson(`${entry.comment}.json`, entry);
      ui.toast("已导出完整世界书条目 JSON", "success");
    },
  });
  const wiFileIn = typeof document !== "undefined" ? document.getElementById("f-wi-import") : null;
  wiFileIn?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file || !store) return;
    try {
      const raw = JSON.parse(await file.text());
      const arr = (Array.isArray(raw) ? raw : Object.values(raw.entries || {})).map(normalizeWorldbookEntry);
      const cur = ui.getActiveCard();
      if (cur && arr.length) {
        await store.mutateActiveCard(
          [{ type: "worldbook", action: "set_all", entries: [...(cur.data.worldInfo || []), ...arr] }],
          { reason: "import-wi", toastMsg: `已导入 ${arr.length} 条世界书` }
        );
      }
    } catch (err) { ui.toast("导入失败：" + err.message, "err"); }
    e.target.value = "";
  });
  return feat;
}
