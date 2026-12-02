import { esc } from "../kernel/esc.js";

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts || "");
  }
}

function fmtDate(ts) {
  try {
    return new Date(ts).toLocaleDateString("zh-CN");
  } catch {
    return "未知日期";
  }
}

const COMPARE_FIELDS = [
  { key: "name", label: "角色名称" },
  { key: "description", label: "角色描述" },
  { key: "personality", label: "性格设定" },
  { key: "scenario", label: "场景背景" },
  { key: "first_mes", label: "开场白" },
  { key: "mes_example", label: "对话示例" },
  { key: "system_prompt", label: "系统提示词" },
  { key: "creator_notes", label: "作者注释" },
  { key: "tags", label: "标签" },
  { key: "worldInfo", label: "世界书" },
  { key: "regexScripts", label: "正则脚本" },
];

function summarizeVal(key, val) {
  if (key === "worldInfo") return `${Array.isArray(val) ? val.length : 0} 条世界书`;
  if (key === "regexScripts") return `${Array.isArray(val) ? val.length : 0} 条正则`;
  if (key === "tags") return Array.isArray(val) ? val.join(", ") : "";
  return String(val || "");
}

export function createVersionHistoryFeature({ kernel, getActiveCard, toast, onCommitted }) {
  let modal = null;
  let cmpModal = null;
  let rstModal = null;
  let cachedSnaps = [];
  let activeSnap = null;
  let searchQ = "";

  function ensureModals() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-vh";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `
      <div class="modal-box" style="max-width:600px;max-height:85vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">版本历史 · CoW 快照</div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-p btn-sm" id="vh-manual" type="button" data-vh-act="manual">手动快照</button>
            <button class="btn btn-o btn-sm" id="vh-close" type="button" data-action="close-modal">关闭</button>
          </div>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <input class="input" id="vh-search" placeholder="按原因或版本号筛选快照..." />
          <div id="vh-body" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    cmpModal = document.createElement("div");
    cmpModal.className = "modal-backdrop";
    cmpModal.id = "modal-vh-cmp";
    cmpModal.setAttribute("role", "dialog");
    cmpModal.innerHTML = `
      <div class="modal-box" style="max-width:640px;max-height:85vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title" id="vhc-title">版本差异对比</div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-p btn-sm" id="vhc-restore" type="button">按字段回滚</button>
            <button class="btn btn-o btn-sm" id="vhc-close" type="button" data-action="close-modal">关闭</button>
          </div>
        </div>
        <div class="modal-body" id="vhc-body" style="display:flex;flex-direction:column;gap:8px;overflow-y:auto;"></div>
      </div>
    `;
    document.body.appendChild(cmpModal);

    rstModal = document.createElement("div");
    rstModal.className = "modal-backdrop";
    rstModal.id = "modal-vh-rst";
    rstModal.setAttribute("role", "dialog");
    rstModal.innerHTML = `
      <div class="modal-box" style="max-width:520px;max-height:82vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">按字段选择性回滚</div>
          <button class="btn btn-o btn-sm" id="vhr-cancel" type="button" data-action="close-modal">取消</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="font-size:12px;color:var(--tx2);">勾选需要从该快照恢复的字段（未勾选字段保持当前内容不变，回滚不产生冗余快照）：</div>
          <div id="vhr-body" style="display:flex;flex-direction:column;gap:6px;"></div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
            <button class="btn btn-p btn-sm" id="vhr-confirm" type="button">确认回滚选中字段</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(rstModal);

    modal.addEventListener("input", (e) => {
      if (e.target.id === "vh-search") {
        searchQ = e.target.value.trim().toLowerCase();
        drawList();
      }
    });

    modal.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-vh-act]");
      if (!btn) return;
      const act = btn.dataset.vhAct;
      const card = getActiveCard();
      if (!card) return;
      if (act === "manual") {
        await kernel.snapshots.create(card.id, "manual");
        toast("已创建手动快照");
        await refresh();
        return;
      }
      const snapId = btn.dataset.snapId;
      const snap = cachedSnaps.find((s) => s.id === snapId);
      if (!snap) return;
      if (act === "rollback") {
        const updated = await kernel.snapshots.rollback(card.id, snapId); if (onCommitted) onCommitted(updated);
        toast(`已整卡回滚至 rev ${snap.rev}`);
        modal.classList.remove("open");
      } else if (act === "compare") {
        openCompare(snap);
      } else if (act === "selective") {
        openSelectiveRestore(snap);
      } else if (act === "export") {
        const blob = new Blob([JSON.stringify(snap.data, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${card.data.name || "card"}-rev${snap.rev}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast("已导出快照 JSON");
      }
    });

    cmpModal.querySelector("#vhc-restore").addEventListener("click", () => {
      cmpModal.classList.remove("open");
      if (activeSnap) openSelectiveRestore(activeSnap);
    });

    rstModal.querySelector("#vhr-confirm").addEventListener("click", async () => {
      const card = getActiveCard();
      if (!card || !activeSnap) return;
      if (activeSnap.cardId && activeSnap.cardId !== card.id) {
        return toast("当前已切换角色，已阻止跨卡回滚", "err");
      }
      const keys = [...rstModal.querySelectorAll("input[data-vhr-key]:checked")].map((i) => i.dataset.vhrKey);
      if (!keys.length) return toast("请至少勾选一个字段", "err");
      const next = structuredClone(card.data);
      for (const k of keys) next[k] = structuredClone(activeSnap.data[k]);
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: `selective-rollback:${activeSnap.id}`, skipSnapshot: true }); if (onCommitted) onCommitted(updated);
      rstModal.classList.remove("open");
      modal.classList.remove("open");
      toast(`已按字段回滚 ${keys.length} 项（不产生冗余快照）`);
    });

    return modal;
  }

  function openCompare(snap) {
    const card = getActiveCard();
    if (!card) return;
    activeSnap = snap;
    cmpModal.querySelector("#vhc-title").textContent = `差异对比：快照 rev ${snap.rev} vs 当前 rev ${card.rev}`;
    const body = cmpModal.querySelector("#vhc-body");
    body.innerHTML = COMPARE_FIELDS.map(({ key, label }) => {
      const oldVal = summarizeVal(key, snap.data?.[key]);
      const curVal = summarizeVal(key, card.data?.[key]);
      const same = JSON.stringify(snap.data?.[key]) === JSON.stringify(card.data?.[key]);
      return `
        <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
            <strong style="font-size:13px;">${label}</strong>
            <span style="font-size:11px;padding:1px 7px;border-radius:99px;border:1px solid var(--bd);color:${same ? "var(--tx3)" : "var(--accent)"};">${same ? "无变化" : "已变更"}</span>
          </div>
          ${
            same
              ? `<div style="font-size:12px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(curVal.slice(0, 90) || "(空)")}</div>`
              : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;">
                  <div style="padding:6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);white-space:pre-wrap;word-break:break-word;max-height:110px;overflow:auto;">
                    <div style="font-size:10px;color:var(--tx3);margin-bottom:2px;">快照 rev ${snap.rev}</div>${esc(oldVal.slice(0, 400) || "(空)")}
                  </div>
                  <div style="padding:6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);white-space:pre-wrap;word-break:break-word;max-height:110px;overflow:auto;">
                    <div style="font-size:10px;color:var(--accent);margin-bottom:2px;">当前 rev ${card.rev}</div>${esc(curVal.slice(0, 400) || "(空)")}
                  </div>
                </div>`
          }
        </div>`;
    }).join("");
    cmpModal.classList.add("open");
  }

  function openSelectiveRestore(snap) {
    const card = getActiveCard();
    if (!card) return;
    activeSnap = snap;
    const body = rstModal.querySelector("#vhr-body");
    body.innerHTML = COMPARE_FIELDS.map(({ key, label }) => {
      const same = JSON.stringify(snap.data?.[key]) === JSON.stringify(card.data?.[key]);
      return `
        <label style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);cursor:pointer;font-size:13px;">
          <span style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" data-vhr-key="${key}" ${same ? "" : "checked"} />
            <strong>${label}</strong>
          </span>
          <span style="font-size:11px;color:${same ? "var(--tx3)" : "var(--accent)"};">${same ? "相同" : "有差异"}</span>
        </label>`;
    }).join("");
    rstModal.classList.add("open");
  }

  function drawList() {
    const box = modal.querySelector("#vh-body");
    const filtered = searchQ
      ? cachedSnaps.filter((s) => `${s.reason} rev ${s.rev}`.toLowerCase().includes(searchQ))
      : cachedSnaps;
    if (!filtered.length) {
      box.innerHTML = `<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">暂无匹配的快照记录</div>`;
      return;
    }
    const byDay = new Map();
    for (const s of filtered) {
      const d = fmtDate(s.createdAt);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(s);
    }
    box.innerHTML = [...byDay.entries()]
      .map(
        ([day, items]) => `
        <div style="font-size:11px;color:var(--tx3);font-weight:600;margin-top:4px;">${esc(day)}</div>
        ${items
          .map(
            (s) => `
          <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:9px 11px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <div>
                <strong class="mono" style="font-size:13px;">rev ${s.rev}</strong>
                <span style="font-size:12px;color:var(--accent);margin-left:6px;">${esc(s.reason || "auto")}</span>
              </div>
              <span style="font-size:11px;color:var(--tx3);">${esc(fmtTime(s.createdAt))}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-o btn-xs" type="button" data-vh-act="compare" data-snap-id="${esc(s.id)}">对比差异</button>
              <button class="btn btn-o btn-xs" type="button" data-vh-act="selective" data-snap-id="${esc(s.id)}">按字段回滚</button>
              <button class="btn btn-o btn-xs" type="button" data-vh-act="rollback" data-snap-id="${esc(s.id)}">整卡回滚</button>
              <button class="btn btn-o btn-xs" type="button" data-vh-act="export" data-snap-id="${esc(s.id)}">导出 JSON</button>
            </div>
          </div>`
          )
          .join("")}`
      )
      .join("");
  }

  async function refresh() {
    const card = getActiveCard();
    if (!card) return;
    cachedSnaps = await kernel.snapshots.list(card.id);
    drawList();
  }

  return {
    async open() {
      ensureModals();
      modal.classList.add("open");
      await refresh();
    },
  };
}

export function mountVersionHistory({ kernel, ui }) {
  const feat = createVersionHistoryFeature({
    kernel,
    getActiveCard: ui.getActiveCard,
    toast: ui.toast,
    onCommitted: (c) => ui.setActiveCard(c),
  });
  ["char-list-d", "char-list-m"].forEach((listId) => {
    const list = document.getElementById(listId);
    const parent = list?.parentElement;
    const footer = parent?.querySelector(".sidebar-footer") || parent;
    const btnId = "vh-open-" + listId;
    if (footer && !document.getElementById(btnId)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = btnId;
      btn.className = "btn btn-o btn-sm";
      btn.style.cssText = "width:100%;margin-top:6px;";
      btn.textContent = "版本历史";
      btn.addEventListener("click", () => { ui.closeDrawer?.(); feat.open(); });
      footer.appendChild(btn);
    }
  });
  return feat;
}
