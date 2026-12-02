import { esc } from "../kernel/esc.js";

const POS_LABELS = {
  "0": "角色前",
  "1": "角色后",
  "4": "按深度",
  "system_top": "系统顶",
  "global_note": "全局备注",
  "user_top": "用户顶",
  "assistant_top": "AI顶",
};

const POS_ORDER = ["system_top", "global_note", "0", "1", "4", "user_top", "assistant_top"];


function downloadWbToolJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getPosNum(e) {
  const raw = e?.position;
  if (raw === "before_char") return "0";
  if (raw === "after_char") return "1";
  const key = String(raw ?? "1").trim();
  return POS_LABELS[key] ? key : "1";
}

export function createWorldbookToolsFeature({ kernel, getActiveCard, toast, onCommitted }) {
  let modal = null;
  let activeTab = "batch";
  const selected = new Set();
  const collapsedGroups = new Set();
  let groupMode = "group";
  let groupFilter = "all";
  let lastSimOutput = "";
  let customTemplates = [];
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
    modal.innerHTML = `
      <div class="modal-box" style="max-width:660px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <span class="modal-title" style="white-space:nowrap;">世界书工坊</span>
            <span class="badge" style="font-size:11px;padding:2px 8px;border-radius:99px;background:var(--bg-inset);color:var(--accent);border:1px solid var(--bd);">WorldSmith</span>
          </div>
          <button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div id="ws-tabs" style="display:flex;gap:4px;overflow-x:auto;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);flex-shrink:0;">
            <button class="btn btn-sm ws-tab" data-ws-tab="batch" type="button" style="white-space:nowrap;flex:1;">批量编辑</button>
            <button class="btn btn-sm ws-tab" data-ws-tab="sim" type="button" style="white-space:nowrap;flex:1;">触发模拟</button>
            <button class="btn btn-sm ws-tab" data-ws-tab="group" type="button" style="white-space:nowrap;flex:1;">分组视图</button>
            <button class="btn btn-sm ws-tab" data-ws-tab="tpl" type="button" style="white-space:nowrap;flex:1;">模板库</button>
            <button class="btn btn-sm ws-tab" data-ws-tab="settings" type="button" style="white-space:nowrap;flex:1;">个性化设置</button>
          </div>
          <div id="ws-p-batch" class="ws-pane" style="display:flex;flex-direction:column;gap:10px;"></div>
          <div id="ws-p-sim" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div>
          <div id="ws-p-group" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div>
          <div id="ws-p-tpl" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div>
          <div id="ws-p-settings" class="ws-pane" style="display:none;flex-direction:column;gap:10px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener("click", (e) => {
      const tabBtn = e.target.closest("[data-ws-tab]");
      if (tabBtn) {
        activeTab = tabBtn.dataset.wsTab;
        renderCurrentTab();
        return;
      }
      const actEl = e.target.closest("[data-ws-act]");
      if (actEl) {
        handleAction(actEl.dataset.wsAct, actEl);
        return;
      }
    });

    modal.addEventListener("change", (e) => {
      const t = e.target;
      if (t.matches("[data-ws-chk]")) {
        const idx = Number(t.dataset.wsChk);
        if (t.checked) selected.add(idx);
        else selected.delete(idx);
        updateSelBadge();
      } else if (t.id === "wg-m") {
        groupMode = t.value;
        groupFilter = "all";
        renderGroupTab();
      } else if (t.id === "wg-f") {
        groupFilter = t.value;
        renderGroupTab();
      } else if (t.id === "wt-file" && t.files?.[0]) {
        importTemplateFile(t.files[0]);
        t.value = "";
      }
    });

    return modal;
  }

  function updateTabStyles() {
    if (!modal) return;
    modal.querySelectorAll(".ws-tab").forEach((b) => {
      const on = b.dataset.wsTab === activeTab;
      b.classList.toggle("btn-p", on);
      b.classList.toggle("btn-o", !on);
    });
    ["batch", "sim", "group", "tpl", "settings"].forEach((k) => {
      const pane = modal.querySelector(`#ws-p-${k}`);
      if (pane) pane.style.display = k === activeTab ? "flex" : "none";
    });
  }

  function getEntries() {
    const card = getActiveCard();
    return Array.isArray(card?.data?.worldInfo) ? card.data.worldInfo : [];
  }

  async function commitEntries(nextEntries, reason = "worldbook-batch") {
    const card = getActiveCard();
    if (!card) return;
    const next = structuredClone(card.data);
    next.worldInfo = nextEntries;
    const updated = await kernel.cards.commit(card.id, card.rev, next, { reason }); if (onCommitted) onCommitted(updated);
    renderCurrentTab();
  }

  function updateSelBadge() {
    const entries = getEntries();
    const badge = modal?.querySelector("#ws-sel-count");
    if (badge) badge.textContent = `${selected.size} / ${entries.length} 已选中`;
  }

  function renderBatchTab() {
    const pane = modal.querySelector("#ws-p-batch");
    const entries = getEntries();
    for (const idx of [...selected]) {
      if (idx < 0 || idx >= entries.length) selected.delete(idx);
    }

    const posBtns = POS_ORDER.map(
      (p) => `<button class="btn btn-o btn-xs" type="button" data-ws-act="sel-pos" data-val="${p}">${POS_LABELS[p]}</button>`
    ).join("");

    const listRows = entries.length
      ? entries
          .map((e, i) => {
            const on = e.enabled !== false;
            const posLbl = POS_LABELS[getPosNum(e)];
            const ord = Number(e.order ?? 100);
            const checked = selected.has(i) ? "checked" : "";
            return `
              <label style="display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--bd);cursor:pointer;font-size:13px;">
                <input type="checkbox" data-ws-chk="${i}" ${checked} />
                <span class="mono" style="font-size:11px;color:var(--accent);min-width:26px;">#${i + 1}</span>
                <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;">${esc(e.comment || "未命名")}</span>
                <span style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:${on ? "var(--accent)" : "var(--tx3)"};">${on ? "启" : "禁"}</span>
                <span style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:var(--tx2);">${posLbl}</span>
                <span class="mono" style="font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:var(--tx3);">${ord}</span>
              </label>`;
          })
          .join("")
      : `<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">当前角色暂无世界书条目</div>`;

    const accordions = [
      {
        title: "修改插入位置",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <select class="select" id="wb-v-pos" style="flex:1;">${POS_ORDER.map((p) => `<option value="${p}">${POS_LABELS[p]}</option>`).join("")}</select>
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-pos">应用</button>
        </div>`,
      },
      {
        title: "修改概率",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-prob" type="number" min="0" max="100" value="100" placeholder="0-100" style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-prob">应用</button>
        </div>`,
      },
      {
        title: "修改深度",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-depth" type="number" min="0" value="4" placeholder="插入深度" style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-depth">应用</button>
        </div>`,
      },
      {
        title: "修改扫描深度",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-scandepth" type="number" min="0" value="2" placeholder="扫描深度" style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-scandepth">应用</button>
        </div>`,
      },
      {
        title: "修改排序值",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-order" type="number" value="100" placeholder="排序值 order" style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-order">应用</button>
        </div>`,
      },
      {
        title: "批量添加关键词",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-akw" placeholder="逗号分隔的关键词..." style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-akw">添加</button>
        </div>`,
      },
      {
        title: "批量替换关键词",
        body: `<div style="display:flex;gap:6px;flex-wrap:wrap;">
          <input class="input" id="wb-v-fkw" placeholder="查找关键词" style="flex:1;min-width:110px;" />
          <input class="input" id="wb-v-rkw" placeholder="替换为" style="flex:1;min-width:110px;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-rkw">替换</button>
        </div>`,
      },
      {
        title: "批量替换正文",
        body: `<div style="display:flex;gap:6px;flex-wrap:wrap;">
          <input class="input" id="wb-v-fc" placeholder="查找正文内容" style="flex:1;min-width:110px;" />
          <input class="input" id="wb-v-rc" placeholder="替换为" style="flex:1;min-width:110px;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-rc">替换</button>
        </div>`,
      },
      {
        title: "批量添加前缀",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-pf" placeholder="正文前缀文本..." style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-pf">添加</button>
        </div>`,
      },
      {
        title: "批量添加后缀",
        body: `<div style="display:flex;gap:8px;align-items:center;">
          <input class="input" id="wb-v-sf" placeholder="正文后缀文本..." style="flex:1;" />
          <button class="btn btn-p btn-sm" type="button" data-ws-act="apply-sf">添加</button>
        </div>`,
      },
    ]
      .map(
        (acc) => `
        <details style="border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);padding:8px 12px;">
          <summary style="cursor:pointer;font-size:13px;font-weight:600;list-style:none;display:flex;justify-content:space-between;align-items:center;">
            <span>${acc.title}</span><span style="color:var(--tx3);font-size:11px;">▾</span>
          </summary>
          <div style="margin-top:8px;">${acc.body}</div>
        </details>`
      )
      .join("");

    pane.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-all">全选</button>
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-inv">反选</button>
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-const">选常驻</button>
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-dyn">选动态</button>
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-dis">选禁用</button>
        <button class="btn btn-o btn-xs" type="button" data-ws-act="sel-none">清空选择</button>
      </div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
        <span style="font-size:11px;color:var(--tx3);">按位置：</span>${posBtns}
      </div>
      <div>
        <span id="ws-sel-count" style="font-size:12px;padding:3px 10px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);color:var(--accent);font-weight:600;">${selected.size} / ${entries.length} 已选中</span>
      </div>
      <div style="max-height:190px;overflow-y:auto;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);">${listRows}</div>
      <div style="font-size:11px;color:var(--tx3);text-align:center;">批量操作（对选中条目生效）</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-enable">批量启用</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-disable">批量禁用</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-reorder">自动重排序</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-export">导出选中</button>
        <button class="btn btn-o btn-sm" type="button" data-ws-act="batch-delete" style="color:var(--err);">删除选中</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">${accordions}</div>
    `;
  }

  function renderSimTab() {
    const pane = modal.querySelector("#ws-p-sim");
    if (!pane.querySelector("#tr-ctx")) {
      pane.innerHTML = `
        <textarea class="textarea" id="tr-ctx" style="min-height:86px;" placeholder="输入测试对话上下文（每行一条消息，用于模拟关键词触发与递归扫描）..."></textarea>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button class="btn btn-p btn-sm" id="tr-run" type="button" data-ws-act="sim-run">运行触发模拟</button>
          <button class="btn btn-o btn-sm" id="tr-copy" type="button" data-ws-act="sim-copy">复制触发正文</button>
          <label style="font-size:12px;color:var(--tx2);display:flex;align-items:center;gap:4px;">
            <input type="checkbox" id="tr-rec" checked /> 启用递归扫描
          </label>
        </div>
        <div id="tr-out" style="display:flex;flex-direction:column;gap:8px;"></div>
      `;
    }
  }

  function runTriggerSim() {
    const entries = getEntries();
    const ctxText = modal.querySelector("#tr-ctx")?.value || "";
    const allowRec = modal.querySelector("#tr-rec")?.checked !== false;
    const out = modal.querySelector("#tr-out");
    if (!out) return;

    const hitMap = new Map();
    let scanText = ctxText.toLowerCase();

    function tryMatch(e, idx, pass) {
      if (hitMap.has(idx) || e.enabled === false) return false;
      if (e.constant) {
        hitMap.set(idx, { entry: e, idx, reason: "常驻", matchedKeys: [] });
        return true;
      }
      const keys = (Array.isArray(e.keys) ? e.keys : []).map((k) => String(k || "").trim()).filter(Boolean);
      const matchedKeys = keys.filter((k) => scanText.includes(k.toLowerCase()));
      if (!matchedKeys.length) return false;
      const secRaw = Array.isArray(e.keysecondary) && e.keysecondary.length ? e.keysecondary : (Array.isArray(e.secondary_keys) ? e.secondary_keys : []);
      const sec = secRaw.map((k) => String(k || "").trim()).filter(Boolean);
      if (e.selective && sec.length && !sec.some((k) => scanText.includes(k.toLowerCase()))) return false;
      if (e.useProbability !== false && Number(e.probability ?? 100) < 100 && Math.random() * 100 > Number(e.probability)) return false;
      hitMap.set(idx, { entry: e, idx, reason: pass > 0 ? `递归第${pass}层` : "关键词命中", matchedKeys });
      return true;
    }

    for (let pass = 0; pass < (allowRec ? 3 : 1); pass++) {
      let added = 0;
      const nextAdditions = [];
      entries.forEach((e, idx) => {
        if (pass > 0 && e.excludeRecursion) return;
        if (tryMatch(e, idx, pass)) {
          added++;
          if (allowRec && !e.preventRecursion) nextAdditions.push(String(e.content || "").toLowerCase());
        }
      });
      if (nextAdditions.length) scanText += "\n" + nextAdditions.join("\n");
      if (!added) break;
    }

    const hits = [...hitMap.values()].sort((a, b) => Number(a.entry.order ?? 100) - Number(b.entry.order ?? 100));
    const totalChars = hits.reduce((s, h) => s + String(h.entry.content || "").length, 0);
    lastSimOutput = hits.map((h) => `[${h.entry.comment || "未命名"}]\n${h.entry.content || ""}`).join("\n\n");

    if (!hits.length) {
      out.innerHTML = `<div style="padding:14px;border:1px solid var(--bd);border-radius:var(--r-md);color:var(--tx3);font-size:13px;">未触发任何条目（共扫描 ${entries.length} 条）。</div>`;
      return;
    }
    out.innerHTML = `
      <div style="font-size:12px;color:var(--tx2);padding:6px 10px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);">
        命中 <strong>${hits.length}</strong> / ${entries.length} 条 · 共 <strong>${totalChars}</strong> 字（约 ${Math.ceil(totalChars * 0.6)} tokens）
      </div>
      ${hits
        .map(
          (h) => `
        <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
            <strong style="font-size:13px;">#${h.idx + 1} ${esc(h.entry.comment || "未命名")}</strong>
            <span style="font-size:11px;color:var(--accent);">${esc(h.reason)}</span>
          </div>
          ${h.matchedKeys.length ? `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;">${h.matchedKeys.map((k) => `<span style="font-size:11px;padding:1px 6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);">${esc(k)}</span>`).join("")}</div>` : ""}
          <div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;max-height:72px;overflow:hidden;">${esc(String(h.entry.content || "").slice(0, 180))}</div>
        </div>`
        )
        .join("")}
    `;
  }

  function getGroupKey(e) {
    if (groupMode === "position") return POS_LABELS[getPosNum(e)];
    if (groupMode === "mode") return e.constant ? "常驻条目" : "关键词动态";
    if (groupMode === "status") return e.enabled === false ? "已禁用" : "已启用";
    return String(e.group || "").trim() || "未分组";
  }

  function renderGroupTab() {
    const pane = modal.querySelector("#ws-p-group");
    const entries = getEntries();
    const groups = new Map();
    entries.forEach((e, i) => {
      const k = getGroupKey(e);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push({ entry: e, idx: i });
    });

    const groupNames = [...groups.keys()];
    const visibleNames = groupFilter === "all" ? groupNames : groupNames.filter((n) => n === groupFilter);

    const cardsHtml = visibleNames.length
      ? visibleNames
          .map((gName) => {
            const list = groups.get(gName) || [];
            const isClosed = collapsedGroups.has(gName);
            return `
              <div style="border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);overflow:hidden;">
                <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:${isClosed ? "none" : "1px solid var(--bd)"};">
                  <button type="button" data-ws-act="grp-toggle" data-val="${esc(gName)}" style="background:none;border:none;color:var(--tx);font-weight:600;font-size:13px;cursor:pointer;display:flex;align-items:center;gap:6px;">
                    <span>${isClosed ? "▸" : "▾"}</span><span>${esc(gName)}</span>
                  </button>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span class="mono" style="font-size:11px;padding:1px 7px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);color:var(--accent);">${list.length}</span>
                    <button class="btn btn-o btn-xs" type="button" data-ws-act="grp-export" data-val="${esc(gName)}">导出</button>
                  </div>
                </div>
                ${
                  isClosed
                    ? ""
                    : `<div>${list
                        .map(({ entry: e, idx }) => {
                          const on = e.enabled !== false;
                          return `<div style="display:flex;align-items:center;gap:8px;padding:7px 12px;border-bottom:1px solid var(--bd);font-size:12px;">
                            <span class="mono" style="color:var(--accent);min-width:26px;">#${idx + 1}</span>
                            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(e.comment || "未命名")}</span>
                            <span style="padding:1px 6px;border-radius:6px;border:1px solid var(--bd);color:${on ? "var(--accent)" : "var(--tx3)"};">${on ? "启" : "禁"}</span>
                            <span class="mono" style="color:var(--tx3);">${String(e.content || "").length}字</span>
                          </div>`;
                        })
                        .join("")}</div>`
                }
              </div>`;
          })
          .join("")
      : `<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">暂无分组条目</div>`;

    pane.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <span style="font-size:12px;color:var(--tx2);">分组方式</span>
        <select class="select" id="wg-m" style="flex:1;min-width:120px;">
          <option value="group" ${groupMode === "group" ? "selected" : ""}>Group 字段</option>
          <option value="position" ${groupMode === "position" ? "selected" : ""}>插入位置</option>
          <option value="mode" ${groupMode === "mode" ? "selected" : ""}>触发模式</option>
          <option value="status" ${groupMode === "status" ? "selected" : ""}>启用状态</option>
        </select>
        <select class="select" id="wg-f" style="flex:1;min-width:110px;">
          <option value="all">全部 (${groupNames.length})</option>
          ${groupNames.map((n) => `<option value="${esc(n)}" ${groupFilter === n ? "selected" : ""}>${esc(n)}</option>`).join("")}
        </select>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:6px;">
        <button class="btn btn-o btn-xs" id="wg-ea" type="button" data-ws-act="grp-expand-all">展开全部</button>
        <button class="btn btn-o btn-xs" id="wg-ca" type="button" data-ws-act="grp-collapse-all">折叠全部</button>
      </div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);font-size:12px;display:flex;flex-direction:column;gap:6px;">
        <div style="color:var(--tx3);">分组概览</div>
        <div style="display:flex;justify-content:space-between;"><span>总条目</span><strong class="mono">${entries.length}</strong></div>
        <div style="display:flex;justify-content:space-between;"><span>分组数</span><strong class="mono">${groupNames.length}</strong></div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">${cardsHtml}</div>
    `;
  }

  function renderTplTab() {
    const pane = modal.querySelector("#ws-p-tpl");
    const listHtml = customTemplates.length
      ? customTemplates
          .map(
            (t) => `
          <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <div>
                <strong style="font-size:13px;">${esc(t.name)}</strong>
                <span style="font-size:11px;color:var(--tx3);margin-left:6px;">${(t.entries || []).length} 条 · 自定义</span>
              </div>
              <div style="display:flex;gap:4px;">
                <button class="btn btn-p btn-xs" type="button" data-ws-act="tpl-append" data-val="${esc(t.id)}">追加</button>
                <button class="btn btn-o btn-xs" type="button" data-ws-act="tpl-replace" data-val="${esc(t.id)}">覆盖</button>
                <button class="btn btn-o btn-xs" type="button" data-ws-act="tpl-del" data-val="${esc(t.id)}" style="color:var(--err);">删</button>
              </div>
            </div>
            <div style="font-size:12px;color:var(--tx2);">${esc(t.description || "")}</div>
          </div>`
          )
          .join("")
      : `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">暂无自定义模板（可点击上方「保存当前为模板」或「导入模板 JSON」）</div>`;

    pane.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-p btn-sm" id="wt-save" type="button" data-ws-act="tpl-save-current">保存当前为模板</button>
        <button class="btn btn-o btn-sm" id="wt-imp" type="button" data-ws-act="tpl-import">导入模板 JSON</button>
        <button class="btn btn-o btn-sm" id="wt-expall" type="button" data-ws-act="tpl-export-all">导出自定义模板</button>
        <input type="file" id="wt-file" accept=".json" style="display:none;" />
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${listHtml}
      </div>
    `;
  }

  function renderSettingsTab() {
    const pane = modal.querySelector("#ws-p-settings");
    pane.innerHTML = `
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:12px;background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
        <div style="font-size:12px;color:var(--tx3);font-weight:600;">排序偏好</div>
        <div style="font-size:12px;color:var(--tx2);">选择世界书条目的排序方式，保存后可在添加/导入条目时按偏好排列。</div>
        <select class="select" id="wss-sort-pref">
          <option value="none" ${wsPrefs.sortPref === "none" ? "selected" : ""}>不排序（按原始顺序）</option>
          <option value="order-asc" ${wsPrefs.sortPref === "order-asc" ? "selected" : ""}>按排序值升序 (Order ↑)</option>
          <option value="order-desc" ${wsPrefs.sortPref === "order-desc" ? "selected" : ""}>按排序值降序 (Order ↓)</option>
          <option value="position" ${wsPrefs.sortPref === "position" ? "selected" : ""}>按插入位置分组</option>
          <option value="comment" ${wsPrefs.sortPref === "comment" ? "selected" : ""}>按条目标题排序</option>
        </select>
      </div>
      <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:12px;background:var(--bg-card);display:flex;flex-direction:column;gap:10px;">
        <div style="font-size:12px;color:var(--tx3);font-weight:600;">分组设置</div>
        <label style="display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:500;">
          <span>启用分组</span>
          <input type="checkbox" class="toggle toggle-sm" id="wss-grp-enabled" ${wsPrefs.groupEnabled ? "checked" : ""} />
        </label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <div style="flex:1;min-width:130px;display:flex;flex-direction:column;gap:4px;">
            <label style="font-size:12px;color:var(--tx2);">分组方式</label>
            <select class="select" id="wss-grp-mode">
              <option value="group" ${wsPrefs.groupMode === "group" ? "selected" : ""}>Group 字段</option>
              <option value="position" ${wsPrefs.groupMode === "position" ? "selected" : ""}>插入位置</option>
              <option value="mode" ${wsPrefs.groupMode === "mode" ? "selected" : ""}>触发模式</option>
            </select>
          </div>
          <div style="flex:1;min-width:110px;display:flex;flex-direction:column;gap:4px;">
            <label style="font-size:12px;color:var(--tx2);">分组阈值</label>
            <input class="input" id="wss-grp-threshold" type="number" min="1" value="${Number(wsPrefs.groupThreshold || 100)}" />
          </div>
        </div>
        <div>
          <button class="btn btn-p btn-sm" type="button" data-ws-act="save-settings">保存设置</button>
        </div>
      </div>
    `;
  }

  async function importTemplateFile(file) {
    try {
      const parsed = JSON.parse(await file.text());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      let count = 0;
      for (const it of items) {
        if (it && Array.isArray(it.entries)) {
          customTemplates.push({
            id: `ct_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: String(it.name || file.name.replace(/\.json$/i, "")),
            description: String(it.description || "导入的世界书模板"),
            entries: it.entries,
          });
          count++;
        }
      }
      await kernel.kv.set("ws", "custom_templates", customTemplates);
      renderTplTab();
      toast(`已导入 ${count} 个模板`);
    } catch (err) {
      toast("模板导入失败：" + err.message, "err");
    }
  }

  async function handleAction(act, el) {
    const entries = getEntries();
    const selList = () => [...selected].sort((a, b) => a - b);

    if (act === "sel-all") { entries.forEach((_, i) => selected.add(i)); renderBatchTab(); return; }
    if (act === "sel-none") { selected.clear(); renderBatchTab(); return; }
    if (act === "sel-inv") { entries.forEach((_, i) => (selected.has(i) ? selected.delete(i) : selected.add(i))); renderBatchTab(); return; }
    if (act === "sel-const") { selected.clear(); entries.forEach((e, i) => { if (e.constant) selected.add(i); }); renderBatchTab(); return; }
    if (act === "sel-dyn") { selected.clear(); entries.forEach((e, i) => { if (!e.constant) selected.add(i); }); renderBatchTab(); return; }
    if (act === "sel-dis") { selected.clear(); entries.forEach((e, i) => { if (e.enabled === false) selected.add(i); }); renderBatchTab(); return; }
    if (act === "sel-pos") {
      const targetPos = String(el.dataset.val);
      selected.clear();
      entries.forEach((e, i) => { if (getPosNum(e) === targetPos) selected.add(i); });
      renderBatchTab();
      return;
    }

    if (act === "sim-run") { runTriggerSim(); return; }
    if (act === "sim-copy") {
      if (!lastSimOutput) return toast("请先运行触发模拟", "err");
      await navigator.clipboard?.writeText(lastSimOutput).catch(() => {});
      toast("已复制触发结果");
      return;
    }

    if (act === "grp-toggle") {
      const k = el.dataset.val;
      if (collapsedGroups.has(k)) collapsedGroups.delete(k);
      else collapsedGroups.add(k);
      renderGroupTab();
      return;
    }
    if (act === "grp-expand-all") { collapsedGroups.clear(); renderGroupTab(); return; }
    if (act === "grp-collapse-all") { entries.forEach((e) => collapsedGroups.add(getGroupKey(e))); renderGroupTab(); return; }
    if (act === "grp-export") {
      const k = el.dataset.val;
      const list = entries.filter((e) => getGroupKey(e) === k);
      downloadWbToolJson(`worldbook-group-${k}.json`, list);
      toast(`已导出分组「${k}」(${list.length} 条)`);
      return;
    }

    if (act === "tpl-save-current") {
      if (!entries.length) return toast("当前世界书为空", "err");
      const name = prompt("输入模板名称：", `${getActiveCard()?.data?.name || "角色"} 世界书模板`);
      if (!name) return;
      customTemplates.push({
        id: `ct_${Date.now()}`,
        name: name.trim(),
        description: `包含 ${entries.length} 条世界书条目`,
        entries: structuredClone(entries),
      });
      await kernel.kv.set("ws", "custom_templates", customTemplates);
      renderTplTab();
      toast("已保存为自定义模板");
      return;
    }
    if (act === "tpl-import") { modal.querySelector("#wt-file")?.click(); return; }
    if (act === "tpl-export-all") {
      if (!customTemplates.length) return toast("暂无自定义模板", "err");
      downloadWbToolJson("worldsmith-templates.json", customTemplates);
      toast("已导出自定义模板");
      return;
    }
    if (act === "tpl-append" || act === "tpl-replace") {
      const id = el.dataset.val;
      const tpl = customTemplates.find((t) => t.id === id);
      if (!tpl) return;
      const cloned = structuredClone(tpl.entries || []);
      const next = act === "tpl-replace" ? cloned : [...structuredClone(entries), ...cloned];
      await commitEntries(next, "worldbook-template");
      toast(`${act === "tpl-replace" ? "已覆盖" : "已追加"}模板「${tpl.name}」(${cloned.length} 条)`);
      return;
    }
    if (act === "tpl-del") {
      customTemplates = customTemplates.filter((t) => t.id !== el.dataset.val);
      await kernel.kv.set("ws", "custom_templates", customTemplates);
      renderTplTab();
      toast("已删除自定义模板");
      return;
    }

    if (act === "save-settings") {
      wsPrefs = {
        sortPref: modal.querySelector("#wss-sort-pref")?.value || "none",
        groupEnabled: !!modal.querySelector("#wss-grp-enabled")?.checked,
        groupMode: modal.querySelector("#wss-grp-mode")?.value || "group",
        groupThreshold: Math.max(1, Number(modal.querySelector("#wss-grp-threshold")?.value || 100)),
      };
      groupMode = wsPrefs.groupMode;
      await kernel.kv.set("ws", "preferences", wsPrefs);
      toast("世界书工坊设置已保存");
      return;
    }

    // Batch actions requiring selection
    const idxs = selList();
    if (!idxs.length) return toast("请先勾选至少一条世界书条目", "err");

    if (act === "batch-export") {
      downloadWbToolJson("worldbook-selected.json", idxs.map((i) => entries[i]));
      toast(`已导出 ${idxs.length} 条选中条目`);
      return;
    }

    const next = structuredClone(entries);
    if (act === "batch-enable") { idxs.forEach((i) => { next[i].enabled = true; }); }
    else if (act === "batch-disable") { idxs.forEach((i) => { next[i].enabled = false; }); }
    else if (act === "batch-reorder") { idxs.forEach((i, k) => { next[i].order = (k + 1) * 10; }); }
    else if (act === "batch-delete") {
      const drop = new Set(idxs);
      selected.clear();
      await commitEntries(next.filter((_, i) => !drop.has(i)), "worldbook-batch-delete");
      toast(`已删除 ${idxs.length} 条条目`);
      return;
    }
    else if (act === "apply-pos") {
      const rawV = String(modal.querySelector("#wb-v-pos")?.value ?? "1"); const v = /^\d+$/.test(rawV) ? Number(rawV) : rawV;
      idxs.forEach((i) => { next[i].position = v; });
    } else if (act === "apply-prob") {
      const v = Math.min(100, Math.max(0, Number(modal.querySelector("#wb-v-prob")?.value ?? 100)));
      idxs.forEach((i) => { next[i].probability = v; next[i].useProbability = true; });
    } else if (act === "apply-depth") {
      const v = Math.max(0, Number(modal.querySelector("#wb-v-depth")?.value ?? 4));
      idxs.forEach((i) => { next[i].depth = v; });
    } else if (act === "apply-scandepth") {
      const v = Math.max(0, Number(modal.querySelector("#wb-v-scandepth")?.value ?? 2));
      idxs.forEach((i) => { next[i].scanDepth = v; });
    } else if (act === "apply-order") {
      const v = Number(modal.querySelector("#wb-v-order")?.value ?? 100);
      idxs.forEach((i) => { next[i].order = v; });
    } else if (act === "apply-akw") {
      const add = String(modal.querySelector("#wb-v-akw")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      if (!add.length) return toast("请输入要添加的关键词", "err");
      idxs.forEach((i) => {
        const set = new Set([...(Array.isArray(next[i].keys) ? next[i].keys : []), ...add]);
        next[i].keys = [...set];
      });
    } else if (act === "apply-rkw") {
      const f = String(modal.querySelector("#wb-v-fkw")?.value || "").trim();
      const r = String(modal.querySelector("#wb-v-rkw")?.value || "").trim();
      if (!f) return toast("请输入要查找的关键词", "err");
      idxs.forEach((i) => {
        next[i].keys = (Array.isArray(next[i].keys) ? next[i].keys : []).map((k) => (k === f ? r : k)).filter(Boolean);
      });
    } else if (act === "apply-rc") {
      const f = String(modal.querySelector("#wb-v-fc")?.value || "");
      const r = String(modal.querySelector("#wb-v-rc")?.value || "");
      if (!f) return toast("请输入要查找的正文文本", "err");
      idxs.forEach((i) => { next[i].content = String(next[i].content || "").split(f).join(r); });
    } else if (act === "apply-pf") {
      const pf = String(modal.querySelector("#wb-v-pf")?.value || "");
      idxs.forEach((i) => { next[i].content = pf + String(next[i].content || ""); });
    } else if (act === "apply-sf") {
      const sf = String(modal.querySelector("#wb-v-sf")?.value || "");
      idxs.forEach((i) => { next[i].content = String(next[i].content || "") + sf; });
    } else {
      return;
    }

    await commitEntries(next, `worldbook-${act}`);
    toast(`已对 ${idxs.length} 条条目应用修改`);
  }

  function renderCurrentTab() {
    updateTabStyles();
    if (activeTab === "batch") renderBatchTab();
    else if (activeTab === "sim") renderSimTab();
    else if (activeTab === "group") renderGroupTab();
    else if (activeTab === "tpl") renderTplTab();
    else if (activeTab === "settings") renderSettingsTab();
  }

  return {
    async open(tab = "batch") {
      ensureModal();
      await loadKvState();
      activeTab = tab;
      modal.classList.add("open");
      renderCurrentTab();
    },
  };
}

export function mountWorldbookTools({ kernel, ui }) {
  const feat = createWorldbookToolsFeature({
    kernel,
    getActiveCard: ui.getActiveCard,
    toast: ui.toast,
    onCommitted: (c) => ui.setActiveCard(c),
  });
  const filterBtn = document.getElementById("wi-filter-dd");
  if (filterBtn && !document.getElementById("ws-open-btn")) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "ws-open-btn";
    btn.className = "btn btn-o btn-sm";
    btn.textContent = "工坊";
    btn.addEventListener("click", () => feat.open("batch"));
    filterBtn.parentNode.insertBefore(btn, filterBtn);
  }
  return feat;
}
