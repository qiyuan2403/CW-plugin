import { esc } from "../kernel/esc.js";
import { effect } from "../runtime/signal.js";
import { resolveModelMeta } from "../runtime/model-catalog.js";
import { normalizeApiBaseUrl, sanitizeApiKey } from "../runtime/ai-driver.js";

function downloadSettingsJson(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bytesToBase64Bridge(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined") return Buffer.from(u8).toString("base64");
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, Math.min(i + 0x8000, u8.length)));
  return btoa(bin);
}

export async function buildRphubImportPlayPayload(kernel, card) {
  const exported = await kernel.cards.exportRphub(card.id);
  let avatarDataUrl = null;
  if (card?.avatarHash) {
    let bytes = null;
    let mime = "image/png";
    try {
      const rec = await kernel.blobs?.get(card.avatarHash);
      if (rec?.data) {
        mime = rec.mime || mime;
        bytes = rec.data instanceof Uint8Array
          ? rec.data
          : (typeof rec.data.arrayBuffer === "function" ? new Uint8Array(await rec.data.arrayBuffer()) : new Uint8Array(rec.data));
      }
    } catch {}
    if (!bytes) {
      const cached = await kernel.kv?.get("blobs_cache", card.avatarHash).catch(() => null);
      if (Array.isArray(cached) && cached.length) bytes = new Uint8Array(cached);
    }
    if (bytes && bytes.byteLength > 0) {
      avatarDataUrl = `data:${mime};base64,${bytesToBase64Bridge(bytes)}`;
    }
  }
  return { type: "WORKSHOP_IMPORT_AND_PLAY", card: exported.payload, avatar: avatarDataUrl };
}

export function mountSettingsProvidersAndUiBridge({ kernel, ui, aiConfigSignal, store }) {
  let providers = [], activeProviderIdx = 0, editingPresetIdx = -1;
  const byId = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
  const currentFw = () => {
    const fws = store ? store.frameworks.peek() : [];
    const id = store ? store.activeFwId.peek() : "";
    return fws.find((f) => f.id === id) || fws[0] || null;
  };

  const renderModelCapPanel = () => {
    const cfg = aiConfigSignal() || {};
    const meta = resolveModelMeta(cfg.model, cfg.modelMeta);
    const hint = byId("s-model-cap-hint");
    if (hint) {
      const ctxK = Math.round((meta.contextWindow || 128000) / 1000);
      const outTxt = meta.maxTokens ? `${Math.round(meta.maxTokens / 1000)}K` : "默认";
      hint.textContent = `${cfg.model || "未选模型"} · 容量 ${ctxK}K · 输出 ${outTxt} · 识图 ${meta.vision ? "支持" : "不支持"} · 推理 ${meta.reasoning ? "支持" : "常规"}`;
    }
    if (byId("s-mcap-ctx")) byId("s-mcap-ctx").value = String(meta.contextWindow || 128000);
    if (byId("s-mcap-out")) byId("s-mcap-out").value = String(meta.maxTokens || 0);
    if (byId("s-mcap-vis")) byId("s-mcap-vis").checked = Boolean(meta.vision);
    if (byId("s-mcap-rea")) byId("s-mcap-rea").checked = Boolean(meta.reasoning);
  };
  effect(renderModelCapPanel);

  const renderProviderSelect = () => {
    const sel = byId("s-api-provider-select");
    if (sel) sel.innerHTML = providers.length ? providers.map((p, i) => `<option value="${i}" ${i === activeProviderIdx ? "selected" : ""}>${esc(p.name)} (${esc(p.baseUrl)})</option>`).join("") : '<option value="">(尚未保存提供商)</option>';
  };

  async function loadProviders() {
    try { const saved = await kernel.kv.get("ai", "providers"); if (Array.isArray(saved)) providers = saved; } catch {}
    renderProviderSelect();
  }

  function snapshotCurrentProvider(nameOverride) {
    const cfg = aiConfigSignal.peek();
    const cleanUrl = normalizeApiBaseUrl(byId("s-url")?.value || cfg.baseUrl || "");
    const cleanKey = sanitizeApiKey(byId("s-key")?.value || "", "API 密钥");
    if (byId("s-url") && cleanUrl) byId("s-url").value = cleanUrl;
    if (byId("s-key")) byId("s-key").value = cleanKey;
    return {
      id: providers[activeProviderIdx]?.id || `prov_${Date.now()}`,
      name: nameOverride || byId("s-api-provider-name")?.value?.trim() || providers[activeProviderIdx]?.name || `提供商 ${providers.length + 1}`,
      baseUrl: cleanUrl,
      apiKey: cleanKey,
      model: cfg.model || "", models: Array.isArray(cfg.models) ? cfg.models.slice() : [],
      slot: cfg.slot || "balanced", slots: cfg.slots ? { ...cfg.slots } : { quality: cfg.model || "", balanced: cfg.model || "", fast: cfg.model || "" },
    };
  }

  async function applyProviderByIndex(idx) {
    const p = providers[idx];
    if (!p) return ui.toast("请先选择提供商", "err");
    activeProviderIdx = idx;
    if (byId("s-url")) byId("s-url").value = p.baseUrl || "";
    if (byId("s-key")) byId("s-key").value = p.apiKey || "";
    const secs = (await kernel.kv.get("secrets", "keys")) || {};
    secs.apiKey = p.apiKey || "";
    await kernel.kv.set("secrets", "keys", secs);
    p.apiKey ? kernel.vault.set("apiKey", p.apiKey) : kernel.vault.delete?.("apiKey");
    const cur = aiConfigSignal.peek();
    const next = { ...cur, baseUrl: p.baseUrl || cur.baseUrl, model: p.model || cur.model, models: p.models?.length ? p.models.slice() : cur.models, slot: p.slot || cur.slot, slots: p.slots ? { ...p.slots } : cur.slots };
    aiConfigSignal.set(next);
    await kernel.kv.set("ai", "config", next);
    renderProviderSelect();
    ui.toast(`已切换至「${p.name}」（同步切换地址、密钥与模型槽位）`);
  }

  function renderFrameworks() {
    if (!store) return;
    const fws = store.frameworks(), curId = store.activeFwId();
    const fw = fws.find((f) => f.id === curId) || fws[0];
    if (!fw) return;
    if (byId("s-fw-select")) byId("s-fw-select").innerHTML = fws.map((f) => `<option value="${esc(f.id)}" ${f.id === fw.id ? "selected" : ""}>${esc(f.name)}</option>`).join("");
    if (byId("s-fw-name")) byId("s-fw-name").value = fw.name;
    byId("s-del-fw")?.classList.toggle("hidden", fws.length <= 1);
    if (byId("s-preset-items")) {
      byId("s-preset-items").innerHTML = (fw.items || []).map((it, idx) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);margin-bottom:6px;"><label style="display:flex;align-items:center;gap:8px;flex:1;min-width:0;font-size:13px;"><input type="checkbox" data-fw-toggle="${idx}" ${it.enabled ? "checked" : ""} /><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;">${esc(it.name)}</span><span style="font-size:11px;color:var(--accent);">${it.target === "diff" ? "Diff" : "创作"}</span></label><div style="display:flex;gap:4px;"><button class="btn btn-o btn-xs" type="button" data-fw-edit="${idx}">编辑</button><button class="btn btn-o btn-xs" type="button" data-fw-del="${idx}" style="color:var(--err);">删</button></div></div>`).join("");
    }
  }

  function renderExtPrompts() {
    if (!store) return;
    const list = store.extPrompts(), box = byId("s-ext-list");
    if (!box) return;
    box.innerHTML = list.map((p, i) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);margin-bottom:6px;"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;"><label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;"><input type="checkbox" data-ext-chk="${i}" ${p.enabled ? "checked" : ""} /><span>${esc(p.name)}</span></label><button class="btn btn-o btn-xs" type="button" data-ext-del="${i}" style="color:var(--err);">删</button></div><textarea class="textarea" data-ext-ta="${i}" style="min-height:54px;font-size:12px;">${esc(p.content)}</textarea></div>`).join("");
  }

  function renderProfiles() {
    if (!store) return;
    const list = store.profiles(), actId = store.activeProfileId(), wrap = byId("s-prof-btns");
    if (wrap) wrap.innerHTML = list.map((p) => `<button type="button" class="btn btn-xs ${p.id === actId ? "btn-p" : "btn-o"}" data-profile-id="${esc(p.id)}">${esc(p.name)}</button>`).join("");
  }

  if (store) {
    effect(renderFrameworks);
    effect(renderExtPrompts);
    effect(renderProfiles);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("change", async (e) => {
      const t = e.target;
      if (t.id === "s-api-provider-select" && providers.length) {
        const idx = Number(t.value);
        if (Number.isFinite(idx) && providers[idx]) await applyProviderByIndex(idx);
        return;
      }
      if (!store) return;
      if (t.id === "s-fw-select") {
        store.activeFwId.set(t.value);
        await kernel.kv.set("presets", "active_fw_id", t.value);
        return;
      }
      if (t.matches?.("[data-fw-toggle]")) {
        const fws = structuredClone(store.frameworks.peek()), fw = fws.find((f) => f.id === store.activeFwId.peek()) || fws[0];
        const it = fw?.items?.[Number(t.dataset.fwToggle)];
        if (it) { it.enabled = t.checked; store.frameworks.set(fws); await kernel.kv.set("presets", "frameworks", fws); }
        return;
      }
      if (t.matches?.("[data-ext-chk]")) {
        const exts = structuredClone(store.extPrompts.peek()), it = exts[Number(t.dataset.extChk)];
        if (it) { it.enabled = t.checked; store.extPrompts.set(exts); await kernel.kv.set("presets", "ext_prompts", exts); }
        return;
      }
      if (t.matches?.("[data-ext-ta]")) {
        const exts = structuredClone(store.extPrompts.peek()), it = exts[Number(t.dataset.extTa)];
        if (it) { it.content = t.value; store.extPrompts.set(exts); await kernel.kv.set("presets", "ext_prompts", exts); }
        return;
      }
      const file = t.files?.[0];
      if (!file) return;
      if (t.id === "f-preset") {
        try {
          const arr = ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(await file.text()));
          const fws = structuredClone(store.frameworks.peek());
          for (const fw of arr) if (fw?.name) fws.push({ id: `fw_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, name: fw.name, items: fw.items || [] });
          store.frameworks.set(fws);
          await kernel.kv.set("presets", "frameworks", fws);
          ui.toast(`已导入 ${arr.length} 个预设集`);
        } catch (err) { ui.toast("预设导入失败：" + err.message, "err"); }
        t.value = "";
      } else if (t.id === "f-profile") {
        try {
          const arr = ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(await file.text()));
          const profs = [...store.profiles.peek(), ...arr.filter((x) => x?.name)];
          store.profiles.set(profs);
          await kernel.kv.set("profiles", "list", profs);
          ui.toast(`已导入 ${arr.length} 个配置文件`);
        } catch (err) { ui.toast("配置导入失败：" + err.message, "err"); }
        t.value = "";
      }
    });

    document.addEventListener("click", async (e) => {
      if (!store) return;
      const profBtn = e.target?.closest?.("[data-profile-id]");
      if (profBtn) {
        const pid = profBtn.dataset.profileId;
        store.activeProfileId.set(pid);
        const prof = store.profiles.peek().find((p) => p.id === pid);
        if (prof?.ai) { aiConfigSignal.set(prof.ai); await kernel.kv.set("ai", "config", prof.ai); }
        if (prof?.naiMode) { store.naiMode.set(prof.naiMode); await kernel.kv.set("image", "nai_mode", prof.naiMode); }
        return ui.toast(`已切换配置「${prof?.name || pid}」`);
      }
      const fwEdit = e.target?.closest?.("[data-fw-edit]");
      if (fwEdit) {
        editingPresetIdx = Number(fwEdit.dataset.fwEdit);
        const item = currentFw()?.items?.[editingPresetIdx];
        if (!item) return;
        if (byId("pe-name")) byId("pe-name").value = item.name || "";
        if (byId("pe-content")) byId("pe-content").value = item.content || "";
        if (byId("pe-len")) byId("pe-len").textContent = `${(item.content || "").length} 字符`;
        return byId("modal-preset")?.classList.add("open");
      }
      const fwDel = e.target?.closest?.("[data-fw-del]");
      if (fwDel) {
        const idx = Number(fwDel.dataset.fwDel);
        const doDel = async () => {
          const fws = structuredClone(store.frameworks.peek()), fw = fws.find((f) => f.id === store.activeFwId.peek()) || fws[0];
          if (fw) { fw.items.splice(idx, 1); store.frameworks.set(fws); await kernel.kv.set("presets", "frameworks", fws); }
        };
        if (typeof ui?.askConfirm === "function") {
          ui.askConfirm("删除预设项", "确定删除该预设项？此操作不可撤销。", doDel);
        } else {
          await doDel();
        }
        return;
      }
      const extDel = e.target?.closest?.("[data-ext-del]");
      if (extDel) {
        const exts = structuredClone(store.extPrompts.peek());
        exts.splice(Number(extDel.dataset.extDel), 1);
        store.extPrompts.set(exts);
        await kernel.kv.set("presets", "ext_prompts", exts);
      }
    });

    byId("tools-toggle")?.addEventListener("click", () => {
      const wrap = byId("tools-collapse");
      if (!wrap) return ui.toast("工具栏已就绪");
      const open = wrap.style.display === "none" || wrap.classList.contains("hidden");
      wrap.classList.toggle("hidden", !open);
      wrap.style.display = open ? "" : "none";
      if (byId("tools-toggle-icon")) byId("tools-toggle-icon").style.transform = open ? "rotate(180deg)" : "";
    });

    const progExpand = byId("core2-progress-expand");
    progExpand?.addEventListener("click", () => {
      const nextExpanded = progExpand.getAttribute("aria-expanded") !== "true";
      progExpand.setAttribute("aria-expanded", String(nextExpanded));
      progExpand.textContent = nextExpanded ? "收起" : "展开";
      const panel = byId("core2-progress-panel");
      if (panel) {
        panel.classList.toggle("hidden", !nextExpanded);
        panel.hidden = !nextExpanded;
        panel.style.maxHeight = nextExpanded ? "360px" : "120px";
      }
    });
  }

  // RP-Hub host iframe postMessage bridge (only active when embedded inside a trusted parent frame)
  let postToRphubParent = null;
  if (typeof window !== "undefined") {
    window.addEventListener("message", (ev) => {
      if (ev?.data?.type === "cw-ui-trigger-slash" && ev.data.command) {
        ui.toast(`UI 模板触发指令：${String(ev.data.command).slice(0, 60)}`, "info");
      }
    });

    if (window.parent && window.parent !== window) {
      let trustedParentOrigin = "";
      try { if (typeof document !== "undefined" && document.referrer) trustedParentOrigin = new URL(document.referrer).origin; } catch {}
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
      postToRphubParent = (payload) => {
        const targetOrigin = trustedParentOrigin || (window.location?.origin && window.location.origin !== "null" ? window.location.origin : "");
        if (targetOrigin) window.parent.postMessage(payload, targetOrigin);
      };
      byId("btn-rphub-play")?.classList.remove("hidden");
      try { postToRphubParent({ type: "WORKSHOP_READY" }); } catch {}
    }
  }

  // Hydrate auxiliary settings inputs
  if (typeof document !== "undefined") {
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
      const imgPrefs = (await kernel.kv.get("img_prefs", "ui")) || { profName: "", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: true };
      const saveImg = () => kernel.kv.set("img_prefs", "ui", imgPrefs);
      const syncKuButton = () => {
        const kuBtn = byId("btn-ku"), uploadOn = imgPrefs.fileUploadBtn !== false;
        if (!kuBtn) return;
        kuBtn.textContent = uploadOn ? "导" : "词";
        kuBtn.title = uploadOn ? "导入角色卡" : "提示词调试器";
        kuBtn.setAttribute("aria-label", kuBtn.title);
      };
      for (const [id, k, isChk, msg] of [["s-prof-name", "profName", false], ["s-prof-artist", "profArtist", false], ["s-img-proxy", "proxy", true, (v) => v ? "已启用图片代理模式" : "已关闭图片代理模式"], ["s-reroll-btn-top", "rerollTop", true], ["s-file-upload-button", "fileUploadBtn", true, (v) => v ? "主输入栏按钮已切换为导入角色卡" : "主输入栏按钮已切换为提示词调试器"]]) {
        const el = byId(id);
        if (!el) continue;
        if (isChk) el.checked = k === "fileUploadBtn" ? imgPrefs[k] !== false : !!imgPrefs[k]; else el.value = imgPrefs[k] || "";
        el.addEventListener("change", (ev) => { imgPrefs[k] = isChk ? ev.target.checked : ev.target.value; if (k === "fileUploadBtn") syncKuButton(); saveImg(); if (msg) ui.toast(msg(imgPrefs[k])); });
      }
      syncKuButton();
      const uiAi = (await kernel.kv.get("ui_tpl_ai", "prefs")) || { analyzeEnabled: false, analyzeModel: "", prompt: "", sourceHtml: "" };
      const saveUiAi = () => kernel.kv.set("ui_tpl_ai", "prefs", uiAi);
      for (const [id, k, evName, isChk] of [["ui-prompt", "prompt", "input", false], ["ui-source-html", "sourceHtml", "input", false], ["ui-analyze-enabled", "analyzeEnabled", "change", true], ["ui-analyze-model", "analyzeModel", "change", false]]) {
        const el = byId(id);
        if (!el) continue;
        if (isChk) el.checked = !!uiAi[k]; else el.value = uiAi[k] || "";
        el.addEventListener(evName, (ev) => { uiAi[k] = isChk ? ev.target.checked : ev.target.value; saveUiAi(); });
      }
    })().catch(() => {});
  }

  store?.registerActions({
    "rphub-play": async () => {
      const cur = ui.getActiveCard?.();
      if (!cur || !postToRphubParent) return;
      await store.flushPendingFieldCommit();
      postToRphubParent(await buildRphubImportPlayPayload(kernel, cur));
      ui.toast("已发送角色卡至 RP-Hub 主站");
    },
    "toggle-api-provider-menu": async () => { byId("s-api-provider-menu")?.classList.toggle("open"); await loadProviders(); },
    "add-api-provider": async () => {
      const item = snapshotCurrentProvider();
      if (!item.baseUrl) return ui.toast("请先填写 API 地址", "err");
      const existing = providers.findIndex((p) => p.name === item.name);
      if (existing >= 0) { providers[existing] = item; activeProviderIdx = existing; }
      else { providers.push(item); activeProviderIdx = providers.length - 1; }
      await kernel.kv.set("ai", "providers", providers);
      renderProviderSelect();
      ui.toast(`已保存 API 提供商「${item.name}」（含独立密钥与模型槽位）`);
    },
    "save-api-provider": () => store.dispatchAction("add-api-provider"),
    "apply-api-provider": () => applyProviderByIndex(Number(byId("s-api-provider-select")?.value)),
    "delete-api-provider": async () => {
      const idx = Number(byId("s-api-provider-select")?.value);
      if (!providers[idx]) return;
      const name = providers[idx].name;
      providers.splice(idx, 1);
      activeProviderIdx = Math.max(0, activeProviderIdx - 1);
      await kernel.kv.set("ai", "providers", providers);
      renderProviderSelect();
      ui.toast(`已删除提供商「${name}」`);
    },
    "enrich-models": async () => {
      const btn = byId("s-enrich-models");
      if (btn) btn.disabled = true;
      try {
        ui.toast("正在从公开模型目录联网补齐参数...", "info");
        const res = await kernel.ai.enrichModels();
        renderModelCapPanel();
        ui.toast(`模型参数补齐完成：命中 ${res.matched}/${res.total} 个模型${res.sources.length ? `（${res.sources.join(" + ")}）` : "（已用内置规则兜底）"}`, "success");
      } catch (err) {
        ui.toast(`联网补齐失败：${err.message}`, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    },
    "save-model-cap": async () => {
      const curModel = aiConfigSignal.peek().model;
      if (!curModel) return ui.toast("请先选择模型", "err");
      await kernel.ai.setModelMeta(curModel, {
        contextWindow: Math.max(1024, Number(byId("s-mcap-ctx")?.value) || 128000),
        maxTokens: Math.max(0, Number(byId("s-mcap-out")?.value) || 0),
        vision: Boolean(byId("s-mcap-vis")?.checked),
        reasoning: Boolean(byId("s-mcap-rea")?.checked),
      });
      renderModelCapPanel();
      ui.toast(`已保存「${curModel}」的手动能力参数`, "success");
    },
    "copy-rphub-bridge": async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      await navigator.clipboard?.writeText(JSON.stringify((await kernel.cards.exportRphub(card.id)).payload, null, 2)).catch(() => {});
      ui.toast("已复制 RP-Hub 兼容角色卡 JSON");
    },
    "import-fw": () => byId("f-preset")?.click(),
    "import-profiles": () => byId("f-profile")?.click(),
    "add-fw": async () => {
      const fws = structuredClone(store.frameworks.peek());
      const name = byId("s-fw-name")?.value?.trim() || `预设集 ${fws.length + 1}`;
      const fw = { id: `fw_${Date.now()}`, name, items: [] };
      fws.push(fw);
      store.frameworks.set(fws);
      store.activeFwId.set(fw.id);
      await kernel.kv.set("presets", "frameworks", fws);
      await kernel.kv.set("presets", "active_fw_id", fw.id);
      ui.toast(`已新建预设集「${name}」`);
    },
    "del-fw": async () => {
      const fws = store.frameworks.peek();
      if (fws.length <= 1) return ui.toast("至少保留一个预设集", "err");
      const doDelFw = async () => {
        const latest = store.frameworks.peek();
        if (latest.length <= 1) return;
        const next = latest.filter((f) => f.id !== store.activeFwId.peek());
        store.frameworks.set(next);
        store.activeFwId.set(next[0].id);
        await kernel.kv.set("presets", "frameworks", next);
        await kernel.kv.set("presets", "active_fw_id", next[0].id);
        ui.toast("已删除当前预设集");
      };
      if (typeof ui?.askConfirm === "function") {
        ui.askConfirm("删除当前预设集", "确定删除当前选中的整个预设集？此操作不可撤销。", doDelFw);
        return;
      }
      await doDelFw();
    },
    "export-fw": () => {
      const fw = currentFw();
      if (fw) { downloadSettingsJson(`${fw.name || "presets"}.json`, fw); ui.toast("已导出当前预设集 JSON"); }
    },
    "add-preset": async () => {
      const fws = structuredClone(store.frameworks.peek()), fw = fws.find((f) => f.id === store.activeFwId.peek()) || fws[0];
      if (!fw) return;
      fw.items.push({ id: `p_${Date.now()}`, name: `新预设 ${fw.items.length + 1}`, enabled: true, target: "gen", content: "" });
      store.frameworks.set(fws);
      await kernel.kv.set("presets", "frameworks", fws);
      ui.toast("已添加预设项");
    },
    "pe-save": async () => {
      const fws = structuredClone(store.frameworks.peek()), fw = fws.find((f) => f.id === store.activeFwId.peek()) || fws[0];
      const item = fw?.items?.[editingPresetIdx];
      if (item) {
        item.name = byId("pe-name")?.value?.trim() || item.name;
        item.content = byId("pe-content")?.value || "";
        store.frameworks.set(fws);
        await kernel.kv.set("presets", "frameworks", fws);
      }
      byId("modal-preset")?.classList.remove("open");
      ui.toast("预设已保存");
    },
    "pe-restore": () => {
      const doRestore = () => {
        const cIn = byId("pe-content");
        if (cIn && store) cIn.value = store.defaultMakeFrameworks()[0].items[0]?.content || "";
        ui.toast("已恢复默认内容");
      };
      if (typeof ui?.askConfirm === "function") {
        ui.askConfirm("恢复默认预设内容", "确定用内置默认内容覆盖当前编辑框中的预设文本？", doRestore);
        return;
      }
      doRestore();
    },
    "pe-target": (el) => {
      const fws = structuredClone(store.frameworks.peek()), fw = fws.find((f) => f.id === store.activeFwId.peek()) || fws[0];
      const it = fw?.items?.[editingPresetIdx];
      if (it) { it.target = el?.dataset?.val || "gen"; store.frameworks.set(fws); }
    },
    "preset-sub": (el) => {
      document.querySelectorAll("[data-action='preset-sub']").forEach((b) => b.classList.toggle("active", b === el));
      renderFrameworks();
    },
    "ext-sub": (el) => {
      document.querySelectorAll("[data-action='ext-sub']").forEach((b) => b.classList.toggle("active", b === el));
      renderExtPrompts();
    },
    "add-ext-prompt": async () => {
      const exts = [...store.extPrompts.peek(), { id: `ext_${Date.now()}`, name: `提取提示词 ${store.extPrompts.peek().length + 1}`, enabled: true, content: "" }];
      store.extPrompts.set(exts);
      await kernel.kv.set("presets", "ext_prompts", exts);
      ui.toast("已添加提取提示词");
    },
    "add-profile": async () => {
      const profs = store.profiles.peek();
      const name = prompt("输入新配置名称：", `配置 ${profs.length + 1}`);
      if (!name) return;
      const item = { id: `prof_${Date.now()}`, name: name.trim(), ai: aiConfigSignal.peek(), naiMode: store.naiMode.peek() };
      const next = [...profs, item];
      store.profiles.set(next);
      store.activeProfileId.set(item.id);
      await kernel.kv.set("profiles", "list", next);
      ui.toast(`已保存配置「${item.name}」`);
    },
    "del-profile": async () => {
      const profs = store.profiles.peek();
      if (profs.length <= 1) return ui.toast("至少保留一个配置", "err");
      const next = profs.filter((p) => p.id !== store.activeProfileId.peek());
      store.profiles.set(next);
      store.activeProfileId.set(next[0].id);
      await kernel.kv.set("profiles", "list", next);
      ui.toast("已删除配置");
    },
    "reset-profile": async () => {
      const doReset = async () => {
        const defs = { "s-prof-name": "默认画风", "s-prof-artist": "", "s-nai-neg": "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry", "s-nai-steps": "28", "s-nai-scale": "5", "s-nai-cfg": "0", "s-nai-sampler": "k_dpmpp_2m_sde", "s-nai-noise": "karras", "s-nai-seed": "" };
        for (const [id, val] of Object.entries(defs)) if (byId(id)) byId(id).value = val;
        await kernel.kv.set("img_prefs", "ui", { profName: "默认画风", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: false });
        ui.toast("已恢复当前生图配置为内置默认", "success");
      };
      if (typeof ui?.askConfirm === "function") {
        ui.askConfirm("重置生图配置", "确定将当前画风、负向提示词与采样参数恢复为内置默认值？", doReset);
        return;
      }
      await doReset();
    },
    "export-profiles": () => { downloadSettingsJson("char-workshop-profiles.json", store.profiles.peek()); ui.toast("已导出配置文件 JSON"); },
    "merge-toggle": () => byId("s-merge-body")?.classList.toggle("hidden"),
  });

  loadProviders();
}
