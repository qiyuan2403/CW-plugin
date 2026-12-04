import { esc } from "../kernel/esc.js";
import { effect } from "../runtime/signal.js";
import { resolveModelMeta } from "../runtime/model-catalog.js";
import { renderUiTemplateString, wrapSandboxPreviewHtml } from "./ui-template-engine.js";

export function mountSettingsProvidersAndUiBridge({ kernel, ui, aiConfigSignal }) {
  let providers = [], activeProviderIdx = 0;
  const byId = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

  const renderModelCapPanel = () => {
    const cfg = aiConfigSignal() || {};
    const meta = resolveModelMeta(cfg.model, cfg.modelMeta);
    const hint = byId("s-model-cap-hint");
    if (hint) {
      const ctxK = Math.round((meta.contextWindow || 128000) / 1000);
      const outTxt = meta.maxTokens ? `${Math.round(meta.maxTokens / 1000)}K` : "默认";
      hint.textContent = `${cfg.model || "未选模型"} · 窗口 ${ctxK}K · 输出 ${outTxt} · 图像 ${meta.vision ? "支持" : "否"} · 推理 ${meta.reasoning ? "是" : "否"} (${meta.source})`;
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
    return {
      id: providers[activeProviderIdx]?.id || `prov_${Date.now()}`,
      name: nameOverride || byId("s-api-provider-name")?.value?.trim() || providers[activeProviderIdx]?.name || `提供商 ${providers.length + 1}`,
      baseUrl: byId("s-url")?.value?.trim() || cfg.baseUrl || "",
      apiKey: byId("s-key")?.value?.trim() || "",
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

  document.addEventListener("change", async (e) => {
    if (e.target.id === "s-api-provider-select" && providers.length) {
      const idx = Number(e.target.value);
      if (Number.isFinite(idx) && providers[idx]) await applyProviderByIndex(idx);
    }
  });

  if (typeof window !== "undefined") {
    window.addEventListener("message", (ev) => {
      if (ev?.data?.type === "cw-ui-trigger-slash" && ev.data.command) ui.toast(`UI 模板触发指令：${String(ev.data.command).slice(0, 60)}`, "info");
    });
  }

  document.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-action]")?.dataset.action;
    if (!act) return;
    if (act === "toggle-api-provider-menu") { byId("s-api-provider-menu")?.classList.toggle("open"); await loadProviders(); }
    else if (act === "add-api-provider" || act === "save-api-provider") {
      const item = snapshotCurrentProvider();
      if (!item.baseUrl) return ui.toast("请先填写 API 地址", "err");
      const existing = providers.findIndex((p) => p.name === item.name);
      if (existing >= 0) { providers[existing] = item; activeProviderIdx = existing; }
      else { providers.push(item); activeProviderIdx = providers.length - 1; }
      await kernel.kv.set("ai", "providers", providers);
      renderProviderSelect();
      ui.toast(`已保存 API 提供商「${item.name}」（含独立密钥与模型槽位）`);
    } else if (act === "apply-api-provider") {
      await applyProviderByIndex(Number(byId("s-api-provider-select")?.value));
    } else if (act === "delete-api-provider") {
      const idx = Number(byId("s-api-provider-select")?.value);
      if (!providers[idx]) return;
      const name = providers[idx].name;
      providers.splice(idx, 1);
      activeProviderIdx = Math.max(0, activeProviderIdx - 1);
      await kernel.kv.set("ai", "providers", providers);
      renderProviderSelect();
      ui.toast(`已删除提供商「${name}」`);
    } else if (act === "preview-ui" || act === "ui-render-current") {
      const card = ui.getActiveCard();
      const first = (card?.data?.uiTemplates?.length ? card.data.uiTemplates : card?.data?.extensions?.rp_hub_ui_templates)?.[0];
      if (!first) return ui.toast("当前角色暂无 UI 模板", "err");
      let pv = byId("modal-ui-live-pv");
      if (!pv) {
        pv = document.createElement("div");
        pv.className = "modal-backdrop"; pv.id = "modal-ui-live-pv";
        pv.innerHTML = '<div class="modal-box" style="max-width:620px;max-height:84vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title" id="ui-pv-title">UI 模板沙盒预览</div><button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" style="padding:10px;"><iframe id="ui-pv-frame" sandbox="allow-scripts" style="width:100%;height:52vh;border:1px solid var(--bd);border-radius:var(--r-md);background:#fff;"></iframe></div></div>';
        document.body.appendChild(pv);
      }
      const vars = { char: card.data.name || "角色", user: "旅行者", ...(typeof first.variableState === "object" ? first.variableState : {}), ...(typeof first.initialVariableState === "object" ? first.initialVariableState : {}) };
      pv.querySelector("#ui-pv-title").textContent = `UI 模板预览 · ${first.name || "未命名"}`;
      pv.querySelector("#ui-pv-frame").srcdoc = wrapSandboxPreviewHtml(renderUiTemplateString(String(first.htmlTemplate || first.html || first.content || ""), vars));
      pv.classList.add("open");
    } else if (act === "enrich-models") {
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
    } else if (act === "save-model-cap") {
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
    } else if (act === "copy-rphub-bridge") {
      const card = ui.getActiveCard();
      if (!card) return;
      await navigator.clipboard?.writeText(JSON.stringify((await kernel.cards.exportRphub(card.id)).payload, null, 2)).catch(() => {});
      ui.toast("已复制 RP-Hub 兼容角色卡 JSON");
    }
  });
  loadProviders();
}
