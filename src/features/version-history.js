import { esc } from "../kernel/esc.js";
import { migrateLegacyPayload } from "../storage/legacy-mount.js";

async function readLegacyBrowserIdb(dbName = "CharacterWorkshopDB") {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    const req = indexedDB.open(dbName);
    let createdFresh = false;
    req.onupgradeneeded = () => { createdFresh = true; };
    req.onerror = () => resolve(null);
    req.onsuccess = async () => {
      const db = req.result;
      if (createdFresh || !db.objectStoreNames.length) {
        db.close();
        try { indexedDB.deleteDatabase(dbName); } catch {}
        return resolve(null);
      }
      const readAll = (storeName) => new Promise((res) => {
        if (!db.objectStoreNames.contains(storeName)) return res([]);
        try {
          const r = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
          r.onsuccess = () => res(r.result || []);
          r.onerror = () => res([]);
        } catch { res([]); }
      });
      const [characters, snapshots] = await Promise.all([readAll("characters"), readAll("snapshots")]);
      db.close();
      resolve({ characters, snapshots });
    };
  });
}

const fmtTime = (ts) => { try { return new Date(ts).toLocaleString("zh-CN", { hour12: false }); } catch { return String(ts || ""); } };
const fmtDate = (ts) => { try { return new Date(ts).toLocaleDateString("zh-CN"); } catch { return "未知日期"; } };
const COMPARE_FIELDS = [
  ["name", "角色名称"], ["description", "角色描述"], ["personality", "性格设定"], ["scenario", "场景背景"],
  ["first_mes", "开场白"], ["mes_example", "对话示例"], ["system_prompt", "系统提示词"], ["creator_notes", "作者注释"],
  ["tags", "标签"], ["worldInfo", "世界书"], ["regexScripts", "正则脚本"],
];
const summarizeVal = (k, v) => (k === "worldInfo" ? `${Array.isArray(v) ? v.length : 0} 条世界书` : k === "regexScripts" ? `${Array.isArray(v) ? v.length : 0} 条正则` : k === "tags" ? (Array.isArray(v) ? v.join(", ") : "") : String(v || ""));

export function createVersionHistoryFeature({ kernel, getActiveCard, toast, onCommitted, askConfirm }) {
  let modal = null, cmpModal = null, rstModal = null, cachedSnaps = [], activeSnap = null, searchQ = "";

  function makeModal(id, html) {
    const el = document.createElement("div");
    el.className = "modal-backdrop";
    el.id = id;
    el.setAttribute("role", "dialog");
    el.innerHTML = html;
    document.body.appendChild(el);
    return el;
  }

  function ensureModals() {
    if (modal) return modal;
    modal = makeModal("modal-vh", `<div class="modal-box" style="max-width:600px;max-height:85vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">版本历史 · 存档回退</div><div style="display:flex;gap:6px;"><button class="btn btn-p btn-sm" id="vh-manual" type="button" data-vh-act="manual">存一份当前档</button><button class="btn btn-o btn-sm" id="vh-close" type="button" data-action="close-modal">关闭</button></div></div><div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><input class="input" id="vh-search" placeholder="按备注或版本号筛选存档..." /><div id="vh-body" style="display:flex;flex-direction:column;gap:8px;"></div></div></div>`);
    cmpModal = makeModal("modal-vh-cmp", `<div class="modal-box" style="max-width:640px;max-height:85vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title" id="vhc-title">版本差异对比</div><div style="display:flex;gap:6px;"><button class="btn btn-p btn-sm" id="vhc-restore" type="button">按字段回滚</button><button class="btn btn-o btn-sm" id="vhc-close" type="button" data-action="close-modal">关闭</button></div></div><div class="modal-body" id="vhc-body" style="display:flex;flex-direction:column;gap:8px;overflow-y:auto;"></div></div>`);
    rstModal = makeModal("modal-vh-rst", `<div class="modal-box" style="max-width:520px;max-height:82vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">按字段选择性回滚</div><button class="btn btn-o btn-sm" id="vhr-cancel" type="button" data-action="close-modal">取消</button></div><div class="modal-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div style="font-size:12px;color:var(--tx2);">勾选需要从该存档恢复的字段，未勾选字段保持当前内容不变：</div><div id="vhr-body" style="display:flex;flex-direction:column;gap:6px;"></div><div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;"><button class="btn btn-p btn-sm" id="vhr-confirm" type="button">确认回滚选中字段</button></div></div></div>`);

    modal.addEventListener("input", (e) => { if (e.target.id === "vh-search") { searchQ = e.target.value.trim().toLowerCase(); drawList(); } });
    modal.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-vh-act]"), card = btn && getActiveCard();
      if (!card) return;
      const act = btn.dataset.vhAct;
      if (act === "manual") { await kernel.snapshots.create(card.id, "manual"); toast("已创建手动快照"); return refresh(); }
      const snap = cachedSnaps.find((s) => s.id === btn.dataset.snapId);
      if (!snap) return;
      if (act === "rollback") {
        const doRollback = async () => {
          onCommitted?.(await kernel.snapshots.rollback(card.id, snap.id));
          toast(`已整卡恢复至存档 v${snap.rev}`);
          modal.classList.remove("open");
        };
        if (typeof askConfirm === "function") {
          askConfirm("整卡回滚存档", `确定将当前角色卡整卡回滚至存档 v${snap.rev}？当前未存档的修改将被覆盖。`, doRollback);
        } else {
          await doRollback();
        }
      }
      else if (act === "compare") openCompare(snap);
      else if (act === "selective") openSelectiveRestore(snap);
      else if (act === "export") {
        const url = URL.createObjectURL(new Blob([JSON.stringify(snap.data, null, 2)], { type: "application/json" }));
        const a = Object.assign(document.createElement("a"), { href: url, download: `${card.data.name || "card"}-rev${snap.rev}.json` });
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast("已导出快照 JSON");
      }
    });
    cmpModal.querySelector("#vhc-restore").addEventListener("click", () => { cmpModal.classList.remove("open"); if (activeSnap) openSelectiveRestore(activeSnap); });
    rstModal.querySelector("#vhr-confirm").addEventListener("click", async () => {
      const card = getActiveCard();
      if (!card || !activeSnap) return;
      if (activeSnap.cardId && activeSnap.cardId !== card.id) return toast("当前已切换角色，已阻止跨卡回滚", "err");
      const keys = [...rstModal.querySelectorAll("input[data-vhr-key]:checked")].map((i) => i.dataset.vhrKey);
      if (!keys.length) return toast("请至少勾选一个字段", "err");
      const next = structuredClone(card.data);
      for (const k of keys) next[k] = structuredClone(activeSnap.data[k]);
      onCommitted?.(await kernel.cards.commit(card.id, card.rev, next, { reason: `selective-rollback:${activeSnap.id}`, skipSnapshot: true }));
      rstModal.classList.remove("open");
      modal.classList.remove("open");
      toast(`已按字段恢复 ${keys.length} 项内容`);
    });
    return modal;
  }

  function openCompare(snap) {
    const card = getActiveCard();
    if (!card) return;
    activeSnap = snap;
    cmpModal.querySelector("#vhc-title").textContent = `差异对比：存档 v${snap.rev} 与当前 v${card.rev}`;
    cmpModal.querySelector("#vhc-body").innerHTML = COMPARE_FIELDS.map(([key, label]) => {
      const oldVal = summarizeVal(key, snap.data?.[key]), curVal = summarizeVal(key, card.data?.[key]);
      const same = JSON.stringify(snap.data?.[key]) === JSON.stringify(card.data?.[key]);
      return `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;"><strong style="font-size:13px;">${label}</strong><span style="font-size:11px;padding:1px 7px;border-radius:99px;border:1px solid var(--bd);color:${same ? "var(--tx3)" : "var(--accent)"};">${same ? "无变化" : "已变更"}</span></div>${same ? `<div style="font-size:12px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(curVal.slice(0, 90) || "(空)")}</div>` : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;"><div style="padding:6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);white-space:pre-wrap;word-break:break-word;max-height:110px;overflow:auto;"><div style="font-size:10px;color:var(--tx3);margin-bottom:2px;">存档 v${snap.rev}</div>${esc(oldVal.slice(0, 400) || "(空)")}</div><div style="padding:6px;border-radius:6px;background:var(--bg-inset);border:1px solid var(--bd);white-space:pre-wrap;word-break:break-word;max-height:110px;overflow:auto;"><div style="font-size:10px;color:var(--accent);margin-bottom:2px;">当前 v${card.rev}</div>${esc(curVal.slice(0, 400) || "(空)")}</div></div>`}</div>`;
    }).join("");
    cmpModal.classList.add("open");
  }

  function openSelectiveRestore(snap) {
    const card = getActiveCard();
    if (!card) return;
    activeSnap = snap;
    rstModal.querySelector("#vhr-body").innerHTML = COMPARE_FIELDS.map(([key, label]) => {
      const same = JSON.stringify(snap.data?.[key]) === JSON.stringify(card.data?.[key]);
      return `<label style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);cursor:pointer;font-size:13px;"><span style="display:flex;align-items:center;gap:8px;"><input type="checkbox" data-vhr-key="${key}" ${same ? "" : "checked"} /><strong>${label}</strong></span><span style="font-size:11px;color:${same ? "var(--tx3)" : "var(--accent)"};">${same ? "相同" : "有差异"}</span></label>`;
    }).join("");
    rstModal.classList.add("open");
  }

  function drawList() {
    const box = modal.querySelector("#vh-body");
    const filtered = searchQ ? cachedSnaps.filter((s) => `${s.reason} rev ${s.rev} v${s.rev}`.toLowerCase().includes(searchQ)) : cachedSnaps;
    if (!filtered.length) { box.innerHTML = '<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">暂无匹配的历史存档</div>'; return; }
    const byDay = new Map();
    for (const s of filtered) { const d = fmtDate(s.createdAt); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(s); }
    box.innerHTML = [...byDay.entries()].map(([day, items]) => `<div style="font-size:11px;color:var(--tx3);font-weight:600;margin-top:4px;">${esc(day)}</div>` + items.map((s) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:9px 11px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><div><strong class="mono" style="font-size:13px;">v${s.rev}</strong><span style="font-size:12px;color:var(--accent);margin-left:6px;">${esc(s.reason || "自动存档")}</span></div><span style="font-size:11px;color:var(--tx3);">${esc(fmtTime(s.createdAt))}</span></div><div style="display:flex;gap:6px;flex-wrap:wrap;"><button class="btn btn-o btn-xs" type="button" data-vh-act="compare" data-snap-id="${esc(s.id)}">对比差异</button><button class="btn btn-o btn-xs" type="button" data-vh-act="selective" data-snap-id="${esc(s.id)}">按字段回滚</button><button class="btn btn-o btn-xs" type="button" data-vh-act="rollback" data-snap-id="${esc(s.id)}">整卡回滚</button><button class="btn btn-o btn-xs" type="button" data-vh-act="export" data-snap-id="${esc(s.id)}">导出 JSON</button></div></div>`).join("")).join("");
  }

  async function refresh() {
    const card = getActiveCard();
    if (!card) return;
    const reqCardId = card.id;
    const snaps = await kernel.snapshots.list(reqCardId);
    if (getActiveCard()?.id !== reqCardId) return;
    cachedSnaps = snaps;
    drawList();
  }

  return { async open() { ensureModals(); modal.classList.add("open"); await refresh(); } };
}

export function mountVersionHistory({ kernel, ui, store }) {
  const feat = createVersionHistoryFeature({ kernel, getActiveCard: ui.getActiveCard, toast: ui.toast, askConfirm: ui.askConfirm, onCommitted: (c) => ui.setActiveCard(c) });
  store?.registerActions({
    "open-version-history": async () => { ui.closeDrawer?.(); await feat.open(); },
    "run-legacy-migrate": async () => {
      const stat = document.getElementById("legacy-migrate-stat");
      if (stat) stat.textContent = "正在只读扫描旧版数据库...";
      try {
        const legacyData = await readLegacyBrowserIdb("CharacterWorkshopDB");
        if (!legacyData || (!legacyData.characters.length && !legacyData.snapshots.length)) {
          if (stat) stat.textContent = "未检测到旧版 1.x 数据";
          return ui.toast("未在当前浏览器源检测到旧版 1.x 数据", "info");
        }
        const report = await migrateLegacyPayload(legacyData, kernel);
        await store.refreshList();
        if (stat) stat.textContent = `已迁移 ${report.migratedCards} 张角色卡、${report.migratedSnapshots} 条快照`;
        ui.toast(`旧版迁移完成：${report.migratedCards} 张角色卡`, "success");
      } catch (err) {
        if (stat) stat.textContent = `迁移失败：${err.message}`;
        ui.toast(`旧版迁移失败：${err.message}`, "error");
      }
    },
  });
  return feat;
}
