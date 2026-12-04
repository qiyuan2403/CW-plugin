import { esc } from "../kernel/esc.js";

const sanitizePart = (name, fb = "item") => String(name || fb).replace(/[<>:"/\\|?*\x00-\x1F\s]+/g, "_").slice(0, 48) || fb;

function downloadRphubJson(obj, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

const RPHUB_IMAGE_STYLES = [
  ["vertical", "RP-Hub · 韩漫小清新风", "masterpiece, best quality,[[[artist:dishwasher1910]]], {{yd_(orange_maru)}}, [artist:ciloranko], [artist:sho_(sho_lwlw)], [ningen mame], soft lighting,year 2024"],
  ["comicDoujin", "RP-Hub · 动漫同人风", "masterpiece, best quality, very aesthetic, modern Japanese anime, official anime art, anime key visual, anime screencap, soft cel shading, soft anime coloring, smooth color transitions, natural skin tones, restrained color palette, slightly desaturated, muted colors, soft ambient lighting, gentle contrast, subtle gradients, subtle bloom, detailed anime background"],
  ["r18", "RP-Hub · 2.5D唯美风", "0.9::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, textless version, The image is highly intricate finished drawn. Only the character's face is in anime style, but their body is in realistic style. 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::. 1.63::photorealistic::, 1.63::photo(medium)::, 20::best quality, absurdres, very aesthetic, detailed, masterpiece::,, very aesthetic, masterpiece, no text,"],
  ["anime", "RP-Hub · 日系厚涂风", "1.4::asanagi::,{{{{{artist:asanagi}}}}},1.2::xiaoluo_xl::,1.3::Artist: misaka_12003-gou::,1.2::Artist:shexyo::,0.7::Artist:b.sa_(bbbs)::,1::Artist:qiandaiyiyu::,1.05::artist:natedecock::,1.05::artist:kunaboto::,0.75::artist:kandata_nijou::,1.05::artist:zer0.zer0 ::,1.05::artist:jasony::,0.75::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, {textless version, The image is highly intricate finished drawn,write realistically,true to life}, 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::, 1.63::photorealistic::, 1.63::photo(medium)::, 2::best quality, absurdres, very aesthetic, detailed, masterpiece::,-4::Muscle definition, abs::"],
  ["galgame", "RP-Hub · GalGame风", "artist:ningen_mame,, noyu_(noyu23386566),, toosaka asagi,, location,\n20::best quality, absurdres, very aesthetic, detailed, masterpiece::,:,, very aesthetic, masterpiece, no text,"],
  ["custom", "RP-Hub · 自定义画风", ""],
];

export function mountRphubP1Parity({ kernel, ui, aiConfigSignal }) {
  let pickerState = { type: "world", items: [], selected: [] };
  const byId = (id) => document.getElementById(id);

  function ensurePickerModal() {
    let m = byId("modal-selective-export");
    if (m) return m;
    m = document.createElement("div");
    m.className = "modal-backdrop";
    m.id = "modal-selective-export";
    m.setAttribute("role", "dialog");
    m.innerHTML = `<div class="modal-box" style="max-width:520px;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title" id="sel-exp-title">选择性导出</div><div style="display:flex;gap:6px;"><button class="btn btn-o btn-sm" type="button" id="sel-exp-toggle-all">全选/反选</button><button class="btn btn-o btn-sm" type="button" id="sel-exp-close">关闭</button></div></div><div class="modal-body" id="sel-exp-list" style="max-height:52vh;overflow-y:auto;display:flex;flex-direction:column;gap:6px;"></div><div class="modal-footer" style="display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--bd);"><button class="btn btn-o btn-sm" type="button" id="sel-exp-cancel">取消</button><button class="btn btn-p btn-sm" type="button" id="sel-exp-confirm">导出已选</button></div></div>`;
    document.body.appendChild(m);
    const close = () => m.classList.remove("open");
    m.querySelector("#sel-exp-close").addEventListener("click", close);
    m.querySelector("#sel-exp-cancel").addEventListener("click", close);
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#sel-exp-toggle-all").addEventListener("click", () => {
      const allSel = pickerState.selected.length > 0 && pickerState.selected.every(Boolean);
      pickerState.selected = pickerState.items.map(() => !allSel);
      renderPickerList();
    });
    m.querySelector("#sel-exp-list").addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-sel-idx]");
      if (!cb) return;
      pickerState.selected[Number(cb.dataset.selIdx)] = cb.checked;
      updateConfirmLabel();
    });
    m.querySelector("#sel-exp-confirm").addEventListener("click", () => {
      const card = ui.getActiveCard?.();
      const chosen = pickerState.items.filter((_, i) => pickerState.selected[i]);
      if (!card) return;
      if (!chosen.length) return ui.toast("请至少勾选一项再导出", "error");
      const charPart = sanitizePart(card.data?.name, "character");
      if (pickerState.type === "world") {
        const suffix = chosen.length === 1 ? sanitizePart(chosen[0].comment || chosen[0].name, "entry") : `${chosen.length}items`;
        downloadRphubJson({ entries: chosen }, `${charPart}_world_info_${suffix}.json`);
        ui.toast(`已选择性导出 ${chosen.length} 条世界书`, "success");
      } else {
        const suffix = chosen.length === 1 ? sanitizePart(chosen[0].scriptName || chosen[0].name, "script") : `${chosen.length}items`;
        downloadRphubJson(chosen, `${charPart}_regex_scripts_${suffix}.json`);
        ui.toast(`已选择性导出 ${chosen.length} 条正则脚本`, "success");
      }
      close();
    });
    return m;
  }

  const updateConfirmLabel = () => { const b = byId("sel-exp-confirm"); if (b) b.textContent = `导出已选 (${pickerState.selected.filter(Boolean).length})`; };

  function renderPickerList() {
    const box = byId("sel-exp-list");
    if (!box) return;
    box.innerHTML = pickerState.items.map((item, idx) => {
      const name = pickerState.type === "world" ? (item.comment || item.name || item.keys?.[0] || `世界书条目 #${idx + 1}`) : (item.scriptName || item.name || `正则脚本 #${idx + 1}`);
      const sub = pickerState.type === "world" ? `关键词: ${(item.keys || []).slice(0, 4).join("、") || "无"}` : (item.findRegex || item.regex || "");
      return `<label class="chk-row" style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-sm);background:var(--bg-inset);align-items:flex-start;"><input class="checkbox" type="checkbox" data-sel-idx="${idx}" ${pickerState.selected[idx] ? "checked" : ""} /><div style="min-width:0;flex:1;"><div style="font-size:13px;font-weight:600;">${esc(name)}</div><div style="font-size:11px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(sub)}</div></div></label>`;
    }).join("");
    updateConfirmLabel();
  }

  function openSelectiveExport(type) {
    const card = ui.getActiveCard?.();
    if (!card) return;
    const items = type === "world" ? (card.data?.worldInfo || []) : (card.data?.regexScripts || []);
    if (!items.length) return ui.toast(type === "world" ? "当前角色卡暂无世界书条目" : "当前角色卡暂无正则脚本", "error");
    const m = ensurePickerModal();
    pickerState = { type, items, selected: items.map(() => true) };
    if (m.querySelector("#sel-exp-title")) m.querySelector("#sel-exp-title").textContent = type === "world" ? `选择性导出世界书（共 ${items.length} 条）` : `选择性导出正则脚本（共 ${items.length} 条）`;
    renderPickerList();
    m.classList.add("open");
  }

  document.addEventListener("click", (e) => {
    const btn = e.target?.closest?.('[data-action="export-wi"], [data-action="export-rx"]');
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openSelectiveExport(btn.dataset.action === "export-wi" ? "world" : "regex");
  }, true);

  byId("tools-toggle")?.addEventListener("click", () => {
    const wrap = byId("tools-collapse") || document.querySelector(".tools-extra, .quick-tools-wrap");
    if (!wrap) return ui.toast("工具栏已就绪");
    const open = wrap.style.display === "none" || wrap.classList.contains("hidden");
    wrap.classList.toggle("hidden", !open);
    wrap.style.display = open ? "" : "none";
    if (byId("tools-toggle-icon")) byId("tools-toggle-icon").style.transform = open ? "rotate(180deg)" : "";
  });

  const progExpand = byId("core2-progress-expand");
  progExpand?.addEventListener("click", () => {
    const expanded = progExpand.getAttribute("aria-expanded") === "true";
    const nextExpanded = !expanded;
    progExpand.setAttribute("aria-expanded", String(nextExpanded));
    progExpand.textContent = nextExpanded ? "收起" : "展开";
    const panel = byId("core2-progress-panel");
    if (panel) {
      panel.classList.toggle("hidden", !nextExpanded);
      panel.hidden = !nextExpanded;
      panel.style.maxHeight = nextExpanded ? "360px" : "120px";
    }
  });

  if (typeof window !== "undefined" && window.parent && window.parent !== window) {
    let trustedParentOrigin = "";
    try { if (document.referrer) trustedParentOrigin = new URL(document.referrer).origin; } catch {}
    const isAllowedParentOrigin = (origin) => {
      if (!origin || origin === "null") return false;
      if (trustedParentOrigin) return origin === trustedParentOrigin;
      return origin === window.location?.origin;
    };
    window.addEventListener("message", async (event) => {
      if (event.source !== window.parent || !event.data || !isAllowedParentOrigin(event.origin)) return;
      const { type, settings, error } = event.data;
      if (type === "WORKSHOP_IMPORT_RESULT") return ui.toast(error ? `导入 RP-Hub 失败：${error}` : "已成功导入 RP-Hub 并准备游玩", error ? "error" : "success");
      if (type === "SYNC_SETTINGS" && settings) {
        const cur = aiConfigSignal.peek();
        aiConfigSignal.set({
          ...cur, baseUrl: settings.apiUrl || cur.baseUrl, model: settings.model || settings.balancedModel || cur.model,
          slots: { quality: settings.qualityModel || cur.slots?.quality || "", balanced: settings.balancedModel || cur.slots?.balanced || "", fast: settings.fastModel || cur.slots?.fast || "" },
        });
        if (settings.apiKey) kernel.vault.set("apiKey", String(settings.apiKey));
        if (settings.imageGenKey) {
          kernel.vault.set("naiKey", String(settings.imageGenKey));
          const prevSecs = (await kernel.kv.get("secrets", "keys")) || {};
          await kernel.kv.set("secrets", "keys", { ...prevSecs, imgKeyRphub: String(settings.imageGenKey) });
        }
        if (byId("s-nai-model") && settings.imageModel) byId("s-nai-model").value = settings.imageModel;
        ui.toast("已同步 RP-Hub 主站 API 与生图配置", "success");
      }
    });
    const postToParent = (payload) => {
      const targetOrigin = trustedParentOrigin || (window.location?.origin && window.location.origin !== "null" ? window.location.origin : "");
      if (targetOrigin) window.parent.postMessage(payload, targetOrigin);
    };
    const modeBtn = byId("mode-toggle");
    if (modeBtn?.parentNode && !byId("btn-rphub-play")) {
      const playBtn = document.createElement("button");
      playBtn.type = "button"; playBtn.id = "btn-rphub-play"; playBtn.className = "mode-pill"; playBtn.textContent = "导入游玩"; playBtn.title = "一键发送到 RP-Hub 主站开始游玩";
      playBtn.addEventListener("click", async () => {
        const cur = ui.getActiveCard?.();
        if (!cur) return;
        postToParent({ type: "WORKSHOP_IMPORT_AND_PLAY", card: (await kernel.cards.exportRphub(cur.id)).payload, avatar: null });
        ui.toast("已发送角色卡至 RP-Hub 主站");
      });
      modeBtn.parentNode.insertBefore(playBtn, modeBtn);
    }
    try { postToParent({ type: "WORKSHOP_READY" }); } catch {}
  }

  (async () => {
    const extSaved = (await kernel.kv.get("ext_api", "config")) || { reuse: true, url: "", model: "" };
    const extReuse = byId("s-ext-reuse"), extUrl = byId("s-ext-url"), extModel = byId("s-ext-model");
    const saveExt = () => kernel.kv.set("ext_api", "config", { reuse: extReuse ? extReuse.checked : true, url: extUrl?.value || "", model: extModel?.value || "" });
    if (extReuse) {
      extReuse.checked = extSaved.reuse !== false;
      const syncVis = () => {
        if (extUrl) extUrl.disabled = extReuse.checked;
        if (extModel) extModel.disabled = extReuse.checked;
        const customBox = byId("s-ext-custom");
        if (customBox) { customBox.classList.toggle("hidden", extReuse.checked); customBox.hidden = extReuse.checked; }
      };
      syncVis();
      extReuse.addEventListener("change", () => { syncVis(); saveExt(); ui.toast(extReuse.checked ? "提取模型已复用主 API" : "已启用独立提取 API"); });
    }
    if (extUrl) { extUrl.value = extSaved.url || ""; extUrl.addEventListener("change", saveExt); }
    if (extModel) {
      if (extSaved.model && ![...extModel.options].some((o) => o.value === extSaved.model)) {
        const opt = document.createElement("option");
        opt.value = opt.textContent = extSaved.model;
        extModel.appendChild(opt);
      }
      extModel.value = extSaved.model || "";
      extModel.addEventListener("change", saveExt);
    }
    const imgPrefs = (await kernel.kv.get("img_prefs", "ui")) || { profName: "", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: false };
    const saveImg = () => kernel.kv.set("img_prefs", "ui", imgPrefs);
    for (const [id, k, isChk, msg] of [["s-prof-name", "profName", false], ["s-prof-artist", "profArtist", false], ["s-img-proxy", "proxy", true, (v) => v ? "已启用图片代理模式" : "已关闭图片代理模式"], ["s-reroll-btn-top", "rerollTop", true], ["s-file-upload-button", "fileUploadBtn", true]]) {
      const el = byId(id);
      if (!el) continue;
      if (isChk) el.checked = !!imgPrefs[k]; else el.value = imgPrefs[k] || "";
      el.addEventListener("change", (e) => { imgPrefs[k] = isChk ? e.target.checked : e.target.value; saveImg(); if (msg) ui.toast(msg(imgPrefs[k])); });
    }
    const uiAi = (await kernel.kv.get("ui_tpl_ai", "prefs")) || { analyzeEnabled: false, analyzeModel: "", prompt: "", sourceHtml: "" };
    const saveUiAi = () => kernel.kv.set("ui_tpl_ai", "prefs", uiAi);
    for (const [id, k, ev, isChk] of [["ui-prompt", "prompt", "input", false], ["ui-source-html", "sourceHtml", "input", false], ["ui-analyze-enabled", "analyzeEnabled", "change", true], ["ui-analyze-model", "analyzeModel", "change", false]]) {
      const el = byId(id);
      if (!el) continue;
      if (isChk) el.checked = !!uiAi[k]; else el.value = uiAi[k] || "";
      el.addEventListener(ev, (e) => { uiAi[k] = isChk ? e.target.checked : e.target.value; saveUiAi(); });
    }
  })().catch(() => {});

  const profWrap = byId("s-prof-btns");
  if (profWrap && !byId("rphub-style-select")) {
    const sel = document.createElement("select");
    sel.id = "rphub-style-select"; sel.className = "select select-xs"; sel.style.cssText = "width:auto;min-width:160px;margin-bottom:8px;";
    sel.innerHTML = '<option value="">RP-Hub 画风选择...</option>' + RPHUB_IMAGE_STYLES.map(([v, l]) => `<option value="rphub:${v}">${esc(l)}</option>`).join("");
    sel.addEventListener("change", () => {
      const st = RPHUB_IMAGE_STYLES.find(([v]) => `rphub:${v}` === sel.value);
      if (!st) return;
      const setAndEmit = (id, v) => { const el = byId(id); if (el) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } };
      setAndEmit("s-prof-name", st[1]);
      if (st[0] !== "custom") setAndEmit("s-prof-artist", st[2]);
      ui.toast(`已应用画风：${st[1]}`, "info");
    });
    profWrap.parentElement?.insertAdjacentElement("afterend", sel);
  }
  return { openSelectiveExport };
}
