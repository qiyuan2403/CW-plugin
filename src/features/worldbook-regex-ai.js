import { esc } from "../kernel/esc.js";
import { extractBalancedJson, fixAndParse } from "../kernel/patch-engine.js";
import { buildWorldbookSplitSystemPrompt, buildRegexGenSystemPrompt } from "../kernel/rphub-prompts.js";
import { normalizeRegexScript, applySafeRegex } from "../kernel/compat/regex.js";
import { normalizeUiTemplate, scanUiTemplateVariables } from "../kernel/compat/ui-template.js";
import { renderUiTemplateString, wrapSandboxPreviewHtml } from "./ui-template-engine.js";

function downloadWiRxJson(filename, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseJsonArray(raw) {
  const cleaned = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed;
  try { parsed = JSON.parse(cleaned); }
  catch {
    const bal = extractBalancedJson(cleaned);
    if (bal.ok) parsed = bal.value;
    else {
      const s = cleaned.indexOf("["), e = cleaned.lastIndexOf("]");
      if (s === -1 || e === -1) throw new Error("AI 返回中未找到 JSON 数组");
      parsed = JSON.parse(cleaned.slice(s, e + 1));
    }
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((x) => x && typeof x === "object");
}

export function createWorldbookRegexAiFeature({ kernel, getActiveCard, toast, onCommitted }) {
  let ws2Modal = null, rgModal = null, splitEntries = [], genRegexes = [];

  async function commitArray(field, picked, replace, reason, modalEl, label) {
    const card = getActiveCard();
    if (!card || !picked.length) return toast(`请先勾选要写入的${label}`, "err");
    const next = structuredClone(card.data);
    next[field] = replace ? structuredClone(picked) : [...(next[field] || []), ...structuredClone(picked)];
    onCommitted?.(await kernel.cards.commit(card.id, card.rev, next, { reason }));
    toast(`${replace ? "已覆盖" : "已追加"} ${picked.length} 条${label}`);
    modalEl.classList.remove("open");
  }

  function ensureWs2Modal() {
    if (ws2Modal) return ws2Modal;
    ws2Modal = document.createElement("div");
    ws2Modal.className = "modal-backdrop";
    ws2Modal.id = "modal-ws2";
    ws2Modal.setAttribute("role", "dialog");
    ws2Modal.innerHTML = `<div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">世界书拆分器 · AI 结构化拆条</div><button class="btn btn-o btn-sm" id="ws2-close" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" id="ws2-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;"><span style="font-size:12px;color:var(--tx3);">快速载入：</span><button class="btn btn-o btn-xs" type="button" data-ws2-src="description">从角色描述</button><button class="btn btn-o btn-xs" type="button" data-ws2-src="scenario">从场景背景</button><button class="btn btn-o btn-xs" type="button" data-ws2-src="all">描述+场景合并</button></div><textarea class="textarea" id="ws2-input" style="min-height:110px;" placeholder="粘贴大段世界观或设定文本，AI 将自动拆分为多个带关键词的结构化世界书条目..."></textarea><div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-p btn-sm" id="ws2-run" type="button">AI 开始拆分</button><button class="btn btn-o btn-sm" id="ws2-sa" type="button">全选</button><button class="btn btn-o btn-sm" id="ws2-sn" type="button">全不选</button><button class="btn btn-o btn-sm" id="ws2-add" type="button">追加选中</button><button class="btn btn-o btn-sm" id="ws2-over" type="button">覆盖世界书</button><button class="btn btn-o btn-sm" id="ws2-exp" type="button">导出 JSON</button></div><div id="ws2-list" style="display:flex;flex-direction:column;gap:8px;"></div></div></div>`;
    document.body.appendChild(ws2Modal);
    const getSelected = () => [...ws2Modal.querySelectorAll("input[data-ws2-chk]:checked")].map((el) => splitEntries[Number(el.dataset.ws2Chk)]).filter(Boolean);
    const renderSplitList = () => {
      const box = ws2Modal.querySelector("#ws2-list");
      box.innerHTML = !splitEntries.length
        ? '<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">拆分结果将显示在这里</div>'
        : splitEntries.map((e, i) => `<label style="display:flex;gap:8px;align-items:flex-start;border:1px solid var(--bd);border-radius:var(--r-md);padding:9px 10px;background:var(--bg-card);cursor:pointer;"><input type="checkbox" data-ws2-chk="${i}" checked style="margin-top:3px;" /><div style="flex:1;min-width:0;"><div style="display:flex;justify-content:space-between;gap:8px;"><strong style="font-size:13px;">${esc(e.comment || `条目 ${i + 1}`)}</strong><span style="font-size:11px;color:var(--accent);">${e.constant ? "常驻" : esc((e.keys || []).join(", "))}</span></div><div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;">${esc(e.content || "")}</div></div></label>`).join("");
    };
    ws2Modal.addEventListener("click", (e) => {
      const srcBtn = e.target.closest("[data-ws2-src]");
      if (srcBtn) {
        const d = getActiveCard()?.data || {}, m = srcBtn.dataset.ws2Src;
        ws2Modal.querySelector("#ws2-input").value = m === "all" ? `${d.description || ""}\n\n${d.scenario || ""}`.trim() : String(d[m] || "");
      }
    });
    ws2Modal.querySelector("#ws2-sa").addEventListener("click", () => ws2Modal.querySelectorAll("input[data-ws2-chk]").forEach((c) => { c.checked = true; }));
    ws2Modal.querySelector("#ws2-sn").addEventListener("click", () => ws2Modal.querySelectorAll("input[data-ws2-chk]").forEach((c) => { c.checked = false; }));
    ws2Modal.querySelector("#ws2-run").addEventListener("click", async () => {
      const text = ws2Modal.querySelector("#ws2-input").value.trim();
      if (!text) return toast("请先输入要拆分的设定文本", "err");
      const box = ws2Modal.querySelector("#ws2-list");
      box.innerHTML = '<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">正在调用 AI 拆分世界书...</div>';
      try {
        const resp = await kernel.ai.invoke({ messages: [{ role: "system", content: buildWorldbookSplitSystemPrompt() }, { role: "user", content: text }] });
        splitEntries = parseJsonArray(resp.output || resp.text || "").map((x, idx) => ({
          comment: String(x.comment || `拆分条目 ${idx + 1}`), keys: Array.isArray(x.keys) ? x.keys.map(String) : [],
          content: String(x.content || ""), constant: !!x.constant, enabled: x.enabled !== false,
          position: Number.isFinite(Number(x.position)) ? Number(x.position) : 1,
          order: Number.isFinite(Number(x.order)) ? Number(x.order) : (idx + 1) * 10,
          probability: Number(x.probability ?? 100), useProbability: true,
        }));
        renderSplitList();
        toast(`已拆分为 ${splitEntries.length} 条世界书`);
      } catch (err) { box.innerHTML = `<div style="padding:14px;color:var(--err);font-size:12px;">拆分失败：${esc(err.message)}</div>`; }
    });
    ws2Modal.querySelector("#ws2-add").addEventListener("click", () => commitArray("worldInfo", getSelected(), false, "ai-worldbook-split", ws2Modal, "世界书"));
    ws2Modal.querySelector("#ws2-over").addEventListener("click", () => commitArray("worldInfo", getSelected(), true, "ai-worldbook-split", ws2Modal, "世界书"));
    ws2Modal.querySelector("#ws2-exp").addEventListener("click", () => { const p = getSelected(); p.length ? downloadWiRxJson("worldbook-split.json", p) : toast("暂无可导出的条目", "err"); });
    renderSplitList();
    return ws2Modal;
  }

  function ensureRgModal() {
    if (rgModal) return rgModal;
    rgModal = document.createElement("div");
    rgModal.className = "modal-backdrop";
    rgModal.id = "modal-rg";
    rgModal.setAttribute("role", "dialog");
    rgModal.innerHTML = `<div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">AI 正则生成器 · 沙盒预览</div><button class="btn btn-o btn-sm" id="rg-close" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" id="rg-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><textarea class="textarea" id="rg-req" style="min-height:80px;" placeholder="描述你需要的正则效果（如：将 [状态栏:...] 渲染为卡片样式，或移除思考标签）..."></textarea><input class="input" id="rg-sample" placeholder="预览测试文本（可选）" value="[状态栏: 生命 100 | 心情 愉悦] 你好！" /><div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-p btn-sm" id="rg-run" type="button">AI 生成正则</button><button class="btn btn-o btn-sm" id="rg-sa" type="button">全选</button><button class="btn btn-o btn-sm" id="rg-sn" type="button">全不选</button><button class="btn btn-o btn-sm" id="rg-add" type="button">追加选中</button><button class="btn btn-o btn-sm" id="rg-over" type="button">覆盖正则</button><button class="btn btn-o btn-sm" id="rg-exp" type="button">导出 JSON</button></div><div id="rg-list" style="display:flex;flex-direction:column;gap:8px;"></div><iframe id="rg-pv-frame" sandbox="" style="width:100%;height:110px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);"></iframe></div></div>`;
    document.body.appendChild(rgModal);
    const getSelected = () => [...rgModal.querySelectorAll("input[data-rg-chk]:checked")].map((el) => genRegexes[Number(el.dataset.rgChk)]).filter(Boolean);
    const updatePreview = () => {
      let html = rgModal.querySelector("#rg-sample")?.value || "";
      for (const r of getSelected()) {
        try {
          const m = String(r.findRegex || "").match(/^\/([\s\S]*)\/([gimsuy]*)$/);
          html = html.replace(m ? new RegExp(m[1], m[2] || "g") : new RegExp(String(r.findRegex || ""), "g"), String(r.replaceString || ""));
        } catch {}
      }
      const frame = rgModal.querySelector("#rg-pv-frame");
      if (frame) frame.srcdoc = `<!doctype html><html><body style="font-family:system-ui,sans-serif;font-size:13px;padding:10px;margin:0;color:#222;">${html}</body></html>`;
    };
    const renderList = () => {
      const box = rgModal.querySelector("#rg-list");
      box.innerHTML = !genRegexes.length
        ? '<div style="padding:12px;text-align:center;color:var(--tx3);font-size:12px;">生成的正则脚本将显示在这里</div>'
        : genRegexes.map((r, i) => `<label style="display:flex;gap:8px;align-items:flex-start;border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);cursor:pointer;"><input type="checkbox" data-rg-chk="${i}" checked style="margin-top:3px;" /><div style="flex:1;min-width:0;"><strong style="font-size:13px;">${esc(r.scriptName || `正则 ${i + 1}`)}</strong><div class="mono" style="font-size:11px;color:var(--accent);word-break:break-all;margin-top:2px;">${esc(r.findRegex)}</div><div class="mono" style="font-size:11px;color:var(--tx2);word-break:break-all;margin-top:2px;">→ ${esc(r.replaceString)}</div></div></label>`).join("");
      updatePreview();
    };
    rgModal.addEventListener("change", (e) => { if (e.target.matches("input[data-rg-chk]") || e.target.id === "rg-sample") updatePreview(); });
    rgModal.querySelector("#rg-sample").addEventListener("input", updatePreview);
    rgModal.querySelector("#rg-sa").addEventListener("click", () => { rgModal.querySelectorAll("input[data-rg-chk]").forEach((c) => { c.checked = true; }); updatePreview(); });
    rgModal.querySelector("#rg-sn").addEventListener("click", () => { rgModal.querySelectorAll("input[data-rg-chk]").forEach((c) => { c.checked = false; }); updatePreview(); });
    rgModal.querySelector("#rg-run").addEventListener("click", async () => {
      const req = rgModal.querySelector("#rg-req").value.trim();
      if (!req) return toast("请输入正则生成需求", "err");
      const box = rgModal.querySelector("#rg-list");
      box.innerHTML = '<div style="padding:12px;text-align:center;color:var(--tx3);font-size:12px;">正在调用 AI 生成正则...</div>';
      try {
        const resp = await kernel.ai.invoke({ messages: [{ role: "system", content: buildRegexGenSystemPrompt() }, { role: "user", content: req }] });
        genRegexes = parseJsonArray(resp.output || resp.text || "").map((x, idx) => ({
          id: `rx_${Date.now()}_${idx}`, scriptName: String(x.scriptName || `AI 正则 ${idx + 1}`),
          findRegex: String(x.findRegex || ""), replaceString: String(x.replaceString || ""),
          placement: Array.isArray(x.placement) ? x.placement : [2], disabled: !!x.disabled,
          markdownOnly: x.markdownOnly !== false, promptOnly: !!x.promptOnly,
        }));
        renderList();
        toast(`已生成 ${genRegexes.length} 条正则脚本`);
      } catch (err) { box.innerHTML = `<div style="padding:12px;color:var(--err);font-size:12px;">生成失败：${esc(err.message)}</div>`; }
    });
    rgModal.querySelector("#rg-add").addEventListener("click", () => commitArray("regexScripts", getSelected(), false, "ai-regex-gen", rgModal, "正则脚本"));
    rgModal.querySelector("#rg-over").addEventListener("click", () => commitArray("regexScripts", getSelected(), true, "ai-regex-gen", rgModal, "正则脚本"));
    rgModal.querySelector("#rg-exp").addEventListener("click", () => { const p = getSelected(); p.length ? downloadWiRxJson("regex-generated.json", p) : toast("暂无可导出的正则", "err"); });
    renderList();
    return rgModal;
  }

  return {
    openWorldbookSplitter() { ensureWs2Modal(); ws2Modal.classList.add("open"); },
    openRegexGenerator() { ensureRgModal(); rgModal.classList.add("open"); },
  };
}

export function buildGreetingPreviewHtml(card, greetingIdx = 0, { userName = "旅行者" } = {}) {
  const d = card?.data || card || {};
  const idx = Math.max(0, Number(greetingIdx) || 0);
  const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
  const rawGreeting = idx === 0 ? String(d.first_mes || "") : String(alts[idx - 1] ?? "");
  const charName = String(d.name || "角色");
  const uName = String(userName || "旅行者");

  let text = rawGreeting
    .replace(/\{\{char\}\}/gi, charName)
    .replace(/\{\{user\}\}/gi, uName);

  const displayRegexes = (Array.isArray(d.regexScripts) ? d.regexScripts : [])
    .filter((r) => r && !(r.disabled || r.enabled === false) && !(r.promptOnly || r.prompt_only));
  let regexChanged = false;
  for (const rx of displayRegexes) {
    const nextText = applySafeRegex(text, rx);
    if (nextText !== text) regexChanged = true;
    text = nextText;
  }

  const greetingHtml = !text.trim()
    ? '<div style="color:#666;font-size:13px;padding:12px;">(当前开场白为空)</div>'
    : (regexChanged && /<[a-z][\s\S]*>/i.test(text))
      ? `<div class="greeting-preview-body" style="line-height:1.7;white-space:pre-wrap;word-break:break-word;">${text}</div>`
      : `<div class="greeting-preview-body" style="line-height:1.7;white-space:pre-wrap;word-break:break-word;">${esc(text).replace(/\r?\n/g, "<br>")}</div>`;

  const rawUis = (Array.isArray(d.uiTemplates) && d.uiTemplates.length
    ? d.uiTemplates
    : (Array.isArray(d.extensions?.rp_hub_ui_templates) ? d.extensions.rp_hub_ui_templates : []))
    .filter((u) => u && u.enabled !== false)
    .sort((a, b) => Number(a.order ?? 100) - Number(b.order ?? 100));

  const topUiParts = [];
  const bottomUiParts = [];
  for (const tpl of rawUis) {
    const vars = {
      char: charName,
      user: uName,
      ...(tpl.initialVariableState && typeof tpl.initialVariableState === "object" ? tpl.initialVariableState : {}),
      ...(tpl.variableState && typeof tpl.variableState === "object" ? tpl.variableState : {}),
    };
    const rendered = renderUiTemplateString(String(tpl.htmlTemplate || tpl.html || tpl.content || ""), vars);
    if (tpl.placement === "top") topUiParts.push(rendered);
    else bottomUiParts.push(rendered);
  }

  return wrapSandboxPreviewHtml([...topUiParts, greetingHtml, ...bottomUiParts].filter(Boolean).join("\n"));
}

export function mountWorldbookRegexAi({ kernel, ui, store }) {
  const feat = createWorldbookRegexAiFeature({ kernel, getActiveCard: ui.getActiveCard, toast: ui.toast, onCommitted: (c) => ui.setActiveCard(c) });
  const g = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

  const openGreetingPreview = () => {
    const card = ui.getActiveCard();
    if (!card) return ui.toast("请先选择角色卡", "err");
    const idx = store?.activeGreetingIdx?.peek?.() || 0;
    const html = buildGreetingPreviewHtml(card, idx);
    const modal = g("modal-preview");
    const frame = g("preview-frame");
    if (modal && frame) {
      const titleEl = g("preview-title");
      if (titleEl) titleEl.textContent = `开场白预览 · #${idx + 1}${idx === 0 ? " 主开场" : " 分支"}`;
      g("preview-toggle")?.classList.add("hidden");
      frame.srcdoc = html;
      ui.openModal ? ui.openModal("modal-preview") : modal.classList.add("open");
      return;
    }
    let pv = g("modal-ui-live-pv");
    if (!pv) {
      pv = document.createElement("div");
      pv.className = "modal-backdrop"; pv.id = "modal-ui-live-pv";
      pv.innerHTML = '<div class="modal-box" style="max-width:620px;max-height:84vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title" id="ui-pv-title">开场白预览</div><button class="btn btn-o btn-sm" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" style="padding:10px;"><iframe id="ui-pv-frame" sandbox="allow-scripts" style="width:100%;height:52vh;border:1px solid var(--bd);border-radius:var(--r-md);background:#fff;"></iframe></div></div>';
      document.body.appendChild(pv);
    }
    pv.querySelector("#ui-pv-title").textContent = `开场白预览 · #${idx + 1}${idx === 0 ? " 主开场" : " 分支"}`;
    pv.querySelector("#ui-pv-frame").srcdoc = html;
    pv.classList.add("open");
  };

  const openLiveUiPreview = () => {
    const card = ui.getActiveCard();
    const first = (card?.data?.uiTemplates?.length ? card.data.uiTemplates : card?.data?.extensions?.rp_hub_ui_templates)?.[0];
    if (!first) return ui.toast("当前角色暂无 UI 模板", "err");
    let pv = g("modal-ui-live-pv");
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
  };

  store?.registerActions({
    "open-wi-splitter": () => feat.openWorldbookSplitter(),
    "open-rx-generator": () => feat.openRegexGenerator(),
    "import-rx": () => g("f-rx-import")?.click(),
    "import-ui": () => g("f-ui-import")?.click(),
    "export-rx-editor": () => {
      const pl = [1, 2].filter((n) => g(`rx-p${n}`)?.checked);
      const rx = {
        scriptName: g("rx-e-name")?.value || "未命名正则", findRegex: g("rx-e-find")?.value || "",
        replaceString: g("rx-e-replace")?.value || "", disabled: g("rx-e-disabled")?.checked === false,
        placement: pl.length ? pl : [1, 2], markdownOnly: !!g("rx-md")?.checked,
        promptOnly: !!g("rx-po")?.checked, runOnEdit: !!g("rx-re")?.checked,
        minDepth: g("rx-mind")?.value ? Number(g("rx-mind").value) : null,
        maxDepth: g("rx-maxd")?.value ? Number(g("rx-maxd").value) : null,
      };
      downloadWiRxJson(`${rx.scriptName}.json`, rx);
      ui.toast("已导出完整正则脚本 JSON", "success");
    },
    "gen-ui": async () => {
      const card = ui.getActiveCard();
      if (!card || !store) return;
      const userPrompt = g("ui-prompt")?.value?.trim() || "";
      const sourceHtml = g("ui-source-html")?.value?.trim() || "";
      const activeMode = document.querySelector("[data-action='ui-mode'].active")?.dataset?.val || "create";
      const targetIdx = Number(g("ui-target")?.value);
      const existing = Number.isInteger(targetIdx) && targetIdx >= 0 ? card.data.uiTemplates?.[targetIdx] : null;
      const reqParts = [
        `为角色「${card.data.name || "角色"}」生成一个主题匹配的状态栏卡片。`,
        `角色描述：${String(card.data.description || "").slice(0, 300)}`,
        userPrompt ? `用户具体需求：${userPrompt}` : "",
        activeMode === "diff" && existing ? `待修改原模板「${existing.name || ""}」：\n${String(existing.htmlTemplate || existing.html || "").slice(0, 2000)}` : "",
        (activeMode === "fromHtml" || activeMode === "html") && sourceHtml ? `参考 HTML 结构：\n${sourceHtml.slice(0, 2000)}` : "",
      ].filter(Boolean).join("\n\n");
      try {
        ui.toast("正在调用 AI 生成 UI 模板...");
        const resp = await kernel.ai.invoke({
          messages: [
            { role: "system", content: "你是 RP-Hub 角色状态栏 UI 模板设计师。只输出一段紧凑干净的 HTML+内联CSS 代码，包含 {{char}} 与状态数值展示。" },
            { role: "user", content: reqParts },
          ],
        });
        const html = String(resp.output || resp.text || "").trim().replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/i, "");
        if (activeMode === "diff" && existing && Number.isInteger(targetIdx) && targetIdx >= 0) {
          await store.mutateActiveCard(
            [{ type: "ui_template", action: "update", index: targetIdx, template: { htmlTemplate: html } }],
            { reason: "ai-diff-ui", toastMsg: `已更新模板「${existing.name || `#${targetIdx + 1}`}」`, targetCardId: card.id }
          );
        } else {
          const item = normalizeUiTemplate({ id: `ui_${Date.now()}`, name: userPrompt ? userPrompt.slice(0, 18) : "AI 状态栏模板", htmlTemplate: html, description: "AI 生成", enabled: true });
          await store.mutateActiveCard(
            [{ type: "ui_template", action: "add", template: item }],
            { reason: "ai-gen-ui", toastMsg: "已生成并添加 UI 模板", targetCardId: card.id }
          );
        }
      } catch (err) { ui.toast("UI 生成失败：" + err.message, "err"); }
    },
    "ui-analyze-now": async () => {
      const card = ui.getActiveCard();
      if (!card || !store) return;
      const tpls = Array.isArray(card.data.uiTemplates) ? card.data.uiTemplates : [];
      const enabledIndices = tpls.map((t, idx) => (t && t.enabled !== false ? idx : -1)).filter((idx) => idx >= 0);
      if (!enabledIndices.length) return ui.toast("当前角色没有启用的 UI 模板", "err");
      const statusEl = g("ui-analyze-status");
      const pickedModel = g("ui-analyze-model")?.value?.trim() || undefined;
      if (statusEl) statusEl.textContent = "正在根据当前角色设定与开场白刷新模板变量...";
      try {
        const ops = [];
        for (const idx of enabledIndices) {
          const tpl = tpls[idx];
          const detectedKeys = scanUiTemplateVariables(tpl.htmlTemplate || tpl.html || "");
          const seedObj = {
            ...(Object.fromEntries(detectedKeys.map((k) => [k, ""]))),
            ...(tpl.initialVariableState || {}),
            ...(tpl.variableState || {}),
          };
          const schemaTxt = typeof tpl.variableSchema === "string" ? tpl.variableSchema : JSON.stringify(tpl.variableSchema || "");
          const resp = await kernel.ai.invoke({
            ...(pickedModel ? { model: pickedModel } : {}),
            messages: [
              {
                role: "system",
                content: "你是角色卡 UI 模板变量刷新器。根据给定的角色设定、场景和开场白，生成或更新当前变量 JSON 对象。只输出一个合法 JSON 对象，不要附加 Markdown 围栏或任何解释。",
              },
              {
                role: "user",
                content: `角色名：${card.data.name || "未命名"}\n角色描述：${String(card.data.description || "").slice(0, 800)}\n场景：${String(card.data.scenario || "").slice(0, 500)}\n开场白：${String(card.data.first_mes || "").slice(0, 900)}\n\n当前模板变量 JSON：\n${JSON.stringify(seedObj, null, 2)}${schemaTxt ? `\n\n变量说明：\n${schemaTxt.slice(0, 600)}` : ""}`,
              },
            ],
          });
          const rawTxt = String(resp.output || resp.text || "").replace(/<\/?ui_template_updates[^>]*>/gi, "").trim();
          const parsedVars = fixAndParse(rawTxt);
          if (parsedVars && typeof parsedVars === "object" && !Array.isArray(parsedVars)) {
            ops.push({ type: "ui_template", action: "update", index: idx, template: { variableState: parsedVars } });
          }
        }
        if (!ops.length) throw new Error("未解析出有效的变量 JSON 对象");
        await store.mutateActiveCard(ops, { reason: "ui-analyze-vars", skipSnapshot: true });
        if (statusEl) statusEl.textContent = `已刷新 ${ops.length} 个模板的当前变量（点击「渲染当前变量」查看效果）`;
        ui.toast(`已刷新 ${ops.length} 个 UI 模板变量`, "success");
      } catch (err) {
        if (statusEl) statusEl.textContent = `变量刷新失败：${err.message}`;
        ui.toast(`变量刷新失败：${err.message}`, "err");
      }
    },
    "ui-autofill-vars": () => {
      const html = g("ui-e-html")?.value || "";
      const keys = scanUiTemplateVariables(html).filter((k) => !k.startsWith("@") && k !== "this");
      let curVars = {};
      try {
        const parsed = JSON.parse(g("ui-e-vars")?.value?.trim() || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) curVars = parsed;
      } catch {}
      const merged = { ...curVars };
      for (const k of keys) {
        if (merged[k] === undefined) {
          merged[k] = k === "char" || k === "name" ? (ui.getActiveCard()?.data?.name || "角色") : k === "user" ? "旅行者" : "";
        }
      }
      if (g("ui-e-vars")) g("ui-e-vars").value = JSON.stringify(merged, null, 2);
      if (g("ui-e-var-count")) g("ui-e-var-count").textContent = `${Object.keys(merged).length} 个变量`;
      ui.toast(keys.length ? `已从模板识别并补齐 ${keys.length} 个变量` : "模板中未发现 {{变量}} 占位符，已保留现有 JSON");
    },
    "preview-greeting": openGreetingPreview,
    "preview-ui": openLiveUiPreview,
    "ui-render-current": openLiveUiPreview,
    "preview-mode": (el) => {
      const val = el?.dataset?.mode || el?.dataset?.val || "desktop";
      const f = document.querySelector("#modal-preview iframe, #ui-pv-frame");
      if (f) f.style.maxWidth = (val === "mobile" || val === "original") ? "390px" : "100%";
      document.querySelectorAll("[data-action='preview-mode']").forEach((b) => b.classList.toggle("active", b === el));
    },
  });

  g("f-rx-import")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file || !store) return;
    try {
      const raw = JSON.parse(await file.text());
      const arr = (Array.isArray(raw) ? raw : [raw]).map(normalizeRegexScript);
      const cur = ui.getActiveCard();
      if (cur && arr.length) {
        await store.mutateActiveCard(
          [{ type: "regex", action: "set_all", scripts: [...(cur.data.regexScripts || []), ...arr] }],
          { reason: "import-rx", toastMsg: `已导入 ${arr.length} 条正则脚本` }
        );
      }
    } catch (err) { ui.toast("导入失败：" + err.message, "err"); }
    e.target.value = "";
  });

  g("f-ui-import")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file || !store) return;
    try {
      const txt = await file.text();
      const rawItems = file.name.endsWith(".json")
        ? ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(txt))
        : [{ id: `ui_${Date.now()}`, name: file.name.replace(/\.[^.]+$/, ""), htmlTemplate: txt, description: "导入的 HTML UI 模板" }];
      const items = rawItems.map((it) => normalizeUiTemplate(it));
      const cur = ui.getActiveCard();
      if (cur && items.length) {
        await store.mutateActiveCard(
          [{ type: "ui_template", action: "set_all", templates: [...(cur.data.uiTemplates || []), ...items] }],
          { reason: "import-ui", toastMsg: `已导入 ${items.length} 个 UI 模板` }
        );
      }
    } catch (err) { ui.toast("导入失败：" + err.message, "err"); }
    e.target.value = "";
  });

  return feat;
}
