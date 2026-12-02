import { esc } from "../kernel/esc.js";
// RP-Hub P1 Parity: Selective Worldbook/Regex Export Picker, RP-Hub iframe postMessage bridge, and auxiliary toolbar wiring


function sanitizePart(name, fallback = "item") {
  return String(name || fallback).replace(/[<>:"/\\|?*\x00-\x1F\s]+/g, "_").slice(0, 48) || fallback;
}

function downloadRphubJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function mountRphubP1Parity({ kernel, ui, aiConfigSignal }) {
  // 1. Selective Export Picker Modal (#modal-selective-export)
  let pickerState = { type: "world", items: [], selected: [] };

  function ensurePickerModal() {
    let m = document.getElementById("modal-selective-export");
    if (m) return m;
    m = document.createElement("div");
    m.className = "modal-backdrop";
    m.id = "modal-selective-export";
    m.setAttribute("role", "dialog");
    m.innerHTML = `
      <div class="modal-box" style="max-width:520px;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title" id="sel-exp-title">选择性导出</div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-o btn-sm" type="button" id="sel-exp-toggle-all">全选/反选</button>
            <button class="btn btn-o btn-sm" type="button" id="sel-exp-close">关闭</button>
          </div>
        </div>
        <div class="modal-body" id="sel-exp-list" style="max-height:52vh;overflow-y:auto;display:flex;flex-direction:column;gap:6px;"></div>
        <div class="modal-footer" style="display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--bd);">
          <button class="btn btn-o btn-sm" type="button" id="sel-exp-cancel">取消</button>
          <button class="btn btn-p btn-sm" type="button" id="sel-exp-confirm">导出已选</button>
        </div>
      </div>
    `;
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
      if (!card) return;
      const chosen = pickerState.items.filter((_, i) => pickerState.selected[i]);
      if (!chosen.length) {
        ui.toast("请至少勾选一项再导出", "error");
        return;
      }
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

  function updateConfirmLabel() {
    const btn = document.getElementById("sel-exp-confirm");
    if (!btn) return;
    const cnt = pickerState.selected.filter(Boolean).length;
    btn.textContent = `导出已选 (${cnt})`;
  }

  function renderPickerList() {
    const box = document.getElementById("sel-exp-list");
    if (!box) return;
    box.innerHTML = pickerState.items
      .map((item, idx) => {
        const name = pickerState.type === "world"
          ? (item.comment || item.name || (item.keys || [])[0] || `世界书条目 #${idx + 1}`)
          : (item.scriptName || item.name || `正则脚本 #${idx + 1}`);
        const sub = pickerState.type === "world"
          ? `关键词: ${(item.keys || []).slice(0, 4).join("、") || "无"}`
          : (item.findRegex || item.regex || "");
        return `
          <label class="chk-row" style="padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-sm);background:var(--bg-inset);align-items:flex-start;">
            <input class="checkbox" type="checkbox" data-sel-idx="${idx}" ${pickerState.selected[idx] ? "checked" : ""} />
            <div style="min-width:0;flex:1;">
              <div style="font-size:13px;font-weight:600;">${esc(name)}</div>
              <div style="font-size:11px;color:var(--tx3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(sub)}</div>
            </div>
          </label>
        `;
      })
      .join("");
    updateConfirmLabel();
  }

  function openSelectiveExport(type) {
    const card = ui.getActiveCard?.();
    if (!card) return;
    const items = type === "world" ? (card.data?.worldInfo || []) : (card.data?.regexScripts || []);
    if (!items.length) {
      ui.toast(type === "world" ? "当前角色卡暂无世界书条目" : "当前角色卡暂无正则脚本", "error");
      return;
    }
    const m = ensurePickerModal();
    pickerState = { type, items, selected: items.map(() => true) };
    const titleEl = m.querySelector("#sel-exp-title");
    if (titleEl) titleEl.textContent = type === "world" ? `选择性导出世界书（共 ${items.length} 条）` : `选择性导出正则脚本（共 ${items.length} 条）`;
    renderPickerList();
    m.classList.add("open");
  }

  // Intercept export-wi / export-rx in capture phase so selective picker opens instead of blind full-dump
  document.addEventListener("click", (e) => {
    const btn = e.target?.closest?.('[data-action="export-wi"], [data-action="export-rx"]');
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openSelectiveExport(btn.dataset.action === "export-wi" ? "world" : "regex");
  }, true);

  // 2. Wire #tools-toggle & #core2-progress-expand
  const toolsToggle = document.getElementById("tools-toggle");
  if (toolsToggle) {
    toolsToggle.addEventListener("click", () => {
      const wrap = document.getElementById("tools-collapse") || document.querySelector(".tools-extra, .quick-tools-wrap");
      const icon = document.getElementById("tools-toggle-icon");
      if (wrap) {
        const open = wrap.style.display === "none" || wrap.classList.contains("hidden");
        wrap.classList.toggle("hidden", !open);
        wrap.style.display = open ? "" : "none";
        if (icon) icon.style.transform = open ? "rotate(180deg)" : "";
      } else {
        ui.toast("工具栏已就绪");
      }
    });
  }

  const progExpand = document.getElementById("core2-progress-expand");
  if (progExpand) {
    progExpand.addEventListener("click", () => {
      const panel = document.getElementById("core2-progress-panel");
      const expanded = progExpand.getAttribute("aria-expanded") === "true";
      progExpand.setAttribute("aria-expanded", String(!expanded));
      progExpand.textContent = expanded ? "展开" : "收起";
      if (panel) panel.style.maxHeight = expanded ? "120px" : "360px";
    });
  }

  // 3. RP-Hub Embedded iframe postMessage Bridge (WORKSHOP_READY / SYNC_SETTINGS / WORKSHOP_IMPORT_AND_PLAY)
  const isEmbedded = typeof window !== "undefined" && window.parent && window.parent !== window;
  if (isEmbedded) {
    window.addEventListener("message", async (event) => {
      if (event.source !== window.parent || !event.data) return;
      const { type, settings, error } = event.data;
      if (type === "WORKSHOP_IMPORT_RESULT") {
        ui.toast(error ? `导入 RP-Hub 失败：${error}` : "已成功导入 RP-Hub 并准备游玩", error ? "error" : "success");
        return;
      }
      if (type === "SYNC_SETTINGS" && settings) {
        const cur = aiConfigSignal.peek();
        const nextCfg = {
          ...cur,
          baseUrl: settings.apiUrl || cur.baseUrl,
          model: settings.model || settings.balancedModel || cur.model,
          slots: {
            quality: settings.qualityModel || cur.slots?.quality || "",
            balanced: settings.balancedModel || cur.slots?.balanced || "",
            fast: settings.fastModel || cur.slots?.fast || "",
          },
        };
        aiConfigSignal.set(nextCfg);
        if (settings.apiKey) kernel.vault.set("apiKey", String(settings.apiKey));
        if (settings.imageGenKey) kernel.vault.set("naiKey", String(settings.imageGenKey));
        const modelSel = document.getElementById("s-nai-model");
        if (modelSel && settings.imageModel) modelSel.value = settings.imageModel;
        ui.toast("已同步 RP-Hub 主站 API 与生图配置", "success");
      }
    });

    const modeBtn = document.getElementById("mode-toggle");
    if (modeBtn && modeBtn.parentNode && !document.getElementById("btn-rphub-play")) {
      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.id = "btn-rphub-play";
      playBtn.className = "mode-pill";
      playBtn.textContent = "导入游玩";
      playBtn.title = "一键发送到 RP-Hub 主站开始游玩";
      playBtn.addEventListener("click", async () => {
        const cur = ui.getActiveCard?.();
        if (!cur) return;
        const exported = await kernel.cards.exportRphub(cur.id);
        window.parent.postMessage({ type: "WORKSHOP_IMPORT_AND_PLAY", card: exported.payload, avatar: null }, "*");
        ui.toast("已发送角色卡至 RP-Hub 主站");
      });
      modeBtn.parentNode.insertBefore(playBtn, modeBtn);
    }

    try {
      window.parent.postMessage({ type: "WORKSHOP_READY" }, "*");
    } catch {}
  }

  
  // 4. Wire ALL remaining P1 Settings, Profile, Ext-API, UI-Template-AI & Quick-Helper controls (0 dead UI controls!)
  (async function wireRemainingControls() {
    const $ = (id) => document.getElementById(id);

    // 4a. Ext-API independent config (s-ext-reuse / s-ext-url / s-ext-model)
    const extSaved = (await kernel.kv.get("ext_api", "config")) || { reuse: true, url: "", model: "" };
    const extReuse = $("s-ext-reuse");
    const extUrl = $("s-ext-url");
    const extModel = $("s-ext-model");
    const saveExt = () => kernel.kv.set("ext_api", "config", {
      reuse: extReuse ? extReuse.checked : true,
      url: extUrl?.value || "",
      model: extModel?.value || "",
    });
    if (extReuse) {
      extReuse.checked = extSaved.reuse !== false;
      const syncExtVis = () => {
        const disabled = extReuse.checked;
        if (extUrl) extUrl.disabled = disabled;
        if (extModel) extModel.disabled = disabled;
      };
      syncExtVis();
      extReuse.addEventListener("change", () => { syncExtVis(); saveExt(); ui.toast(extReuse.checked ? "提取模型已复用主 API" : "已启用独立提取 API"); });
    }
    if (extUrl) { extUrl.value = extSaved.url || ""; extUrl.addEventListener("change", saveExt); }
    if (extModel) {
      if (extSaved.model && ![...extModel.options].some((o) => o.value === extSaved.model)) {
        const opt = document.createElement("option");
        opt.value = extSaved.model; opt.textContent = extSaved.model;
        extModel.appendChild(opt);
      }
      extModel.value = extSaved.model || "";
      extModel.addEventListener("change", saveExt);
    }

    // 4b. Image Profile & Preferences (s-prof-name / s-prof-artist / s-del-prof / s-img-proxy / s-reroll-btn-top / s-file-upload-button / s-merge-toggle / s-chk-key)
    const imgPrefs = (await kernel.kv.get("img_prefs", "ui")) || { profName: "", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: false };
    const saveImgPrefs = () => kernel.kv.set("img_prefs", "ui", imgPrefs);
    if ($("s-prof-name")) { $("s-prof-name").value = imgPrefs.profName || ""; $("s-prof-name").addEventListener("change", (e) => { imgPrefs.profName = e.target.value; saveImgPrefs(); }); }
    if ($("s-prof-artist")) { $("s-prof-artist").value = imgPrefs.profArtist || ""; $("s-prof-artist").addEventListener("change", (e) => { imgPrefs.profArtist = e.target.value; saveImgPrefs(); }); }
    // #s-del-prof is handled via data-action="del-profile" in core-actions-parity.js (single handler)
    if ($("s-img-proxy")) { $("s-img-proxy").checked = !!imgPrefs.proxy; $("s-img-proxy").addEventListener("change", (e) => { imgPrefs.proxy = e.target.checked; saveImgPrefs(); ui.toast(imgPrefs.proxy ? "已启用图片代理模式" : "已关闭图片代理模式"); }); }
    if ($("s-reroll-btn-top")) { $("s-reroll-btn-top").checked = !!imgPrefs.rerollTop; $("s-reroll-btn-top").addEventListener("change", (e) => { imgPrefs.rerollTop = e.target.checked; saveImgPrefs(); }); }
    if ($("s-file-upload-button")) { $("s-file-upload-button").checked = !!imgPrefs.fileUploadBtn; $("s-file-upload-button").addEventListener("change", (e) => { imgPrefs.fileUploadBtn = e.target.checked; saveImgPrefs(); }); }
    // #s-merge-toggle (merge-toggle) and #s-chk-key (check-key) are handled by their canonical data-action handlers

    // 4c. UI Template AI Prompt / Source HTML / Analyze Settings (ui-prompt / ui-source-html / ui-analyze-enabled / ui-analyze-model)
    const uiAiPrefs = (await kernel.kv.get("ui_tpl_ai", "prefs")) || { analyzeEnabled: false, analyzeModel: "", prompt: "", sourceHtml: "" };
    const saveUiAi = () => kernel.kv.set("ui_tpl_ai", "prefs", uiAiPrefs);
    if ($("ui-prompt")) { $("ui-prompt").value = uiAiPrefs.prompt || ""; $("ui-prompt").addEventListener("input", (e) => { uiAiPrefs.prompt = e.target.value; saveUiAi(); }); }
    if ($("ui-source-html")) { $("ui-source-html").value = uiAiPrefs.sourceHtml || ""; $("ui-source-html").addEventListener("input", (e) => { uiAiPrefs.sourceHtml = e.target.value; saveUiAi(); }); }
    if ($("ui-analyze-enabled")) { $("ui-analyze-enabled").checked = !!uiAiPrefs.analyzeEnabled; $("ui-analyze-enabled").addEventListener("change", (e) => { uiAiPrefs.analyzeEnabled = e.target.checked; saveUiAi(); }); }
    if ($("ui-analyze-model")) { $("ui-analyze-model").value = uiAiPrefs.analyzeModel || ""; $("ui-analyze-model").addEventListener("change", (e) => { uiAiPrefs.analyzeModel = e.target.value; saveUiAi(); }); }

    // #btn-ku is handled exclusively by data-action="ku" (Canary Easter egg)
  })().catch(() => {});



  // 4. Restore upstream RP-Hub NAI Image Style Selector (fills both #s-prof-name and #s-prof-artist)
  const RPHUB_IMAGE_STYLES = [
    {
      value: "vertical",
      label: "RP-Hub · 韩漫小清新风",
      artist: "masterpiece, best quality,[[[artist:dishwasher1910]]], {{yd_(orange_maru)}}, [artist:ciloranko], [artist:sho_(sho_lwlw)], [ningen mame], soft lighting,year 2024",
    },
    {
      value: "comicDoujin",
      label: "RP-Hub · 动漫同人风",
      artist: "masterpiece, best quality, very aesthetic, modern Japanese anime, official anime art, anime key visual, anime screencap, soft cel shading, soft anime coloring, smooth color transitions, natural skin tones, restrained color palette, slightly desaturated, muted colors, soft ambient lighting, gentle contrast, subtle gradients, subtle bloom, detailed anime background",
    },
    {
      value: "r18",
      label: "RP-Hub · 2.5D唯美风",
      artist: "0.9::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, textless version, The image is highly intricate finished drawn. Only the character's face is in anime style, but their body is in realistic style. 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::. 1.63::photorealistic::, 1.63::photo(medium)::, 20::best quality, absurdres, very aesthetic, detailed, masterpiece::,, very aesthetic, masterpiece, no text,",
    },
    {
      value: "anime",
      label: "RP-Hub · 日系厚涂风",
      artist: "1.4::asanagi::,{{{{{artist:asanagi}}}}},1.2::xiaoluo_xl::,1.3::Artist: misaka_12003-gou::,1.2::Artist:shexyo::,0.7::Artist:b.sa_(bbbs)::,1::Artist:qiandaiyiyu::,1.05::artist:natedecock::,1.05::artist:kunaboto::,0.75::artist:kandata_nijou::,1.05::artist:zer0.zer0 ::,1.05::artist:jasony::,0.75::misaka_12003-gou ::, dino_(dinoartforame), wanke, liduke, year 2025, realistic, 4k, -2::green ::, {textless version, The image is highly intricate finished drawn,write realistically,true to life}, 1.35::A highly finished photo-style artwork that has lively color, graphic texture, realistic skin surface, and lifelike flesh with little obliques::, 1.63::photorealistic::, 1.63::photo(medium)::, 2::best quality, absurdres, very aesthetic, detailed, masterpiece::,-4::Muscle definition, abs::",
    },
    {
      value: "galgame",
      label: "RP-Hub · GalGame风",
      artist: "artist:ningen_mame,, noyu_(noyu23386566),, toosaka asagi,, location,\n20::best quality, absurdres, very aesthetic, detailed, masterpiece::,:,, very aesthetic, masterpiece, no text,",
    },
    {
      value: "custom",
      label: "RP-Hub · 自定义画风",
      artist: "",
    },
  ];
  const profWrap = document.getElementById("s-prof-btns");
  if (profWrap && !document.getElementById("rphub-style-select")) {
    const sel = document.createElement("select");
    sel.id = "rphub-style-select";
    sel.className = "select select-xs";
    sel.style.cssText = "width:auto;min-width:160px;margin-bottom:8px;";
    const defOpt = document.createElement("option");
    defOpt.value = "";
    defOpt.textContent = "RP-Hub 画风选择...";
    sel.appendChild(defOpt);
    for (const st of RPHUB_IMAGE_STYLES) {
      const opt = document.createElement("option");
      opt.value = `rphub:${st.value}`;
      opt.textContent = st.label;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      if (!sel.value) return;
      const st = RPHUB_IMAGE_STYLES.find((x) => `rphub:${x.value}` === sel.value);
      if (!st) return;
      const nameIn = document.getElementById("s-prof-name");
      const artIn = document.getElementById("s-prof-artist");
      if (nameIn) {
        nameIn.value = st.label;
        nameIn.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (artIn && st.value !== "custom") {
        artIn.value = st.artist;
        artIn.dispatchEvent(new Event("input", { bubbles: true }));
      }
      ui.toast(`已应用画风：${st.label}`, "info");
    });
    profWrap.parentElement?.insertAdjacentElement("afterend", sel);
  }

  return { openSelectiveExport };
}
