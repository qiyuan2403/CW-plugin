import { esc } from "../kernel/esc.js";
import { getDefaultRphubPresetItems } from "../kernel/rphub-prompts.js";
import { normalizeWorldbookEntry } from "../kernel/compat/worldbook.js";
import { normalizeRegexScript } from "../kernel/compat/regex.js";
import { normalizeUiTemplate } from "../kernel/compat/ui-template.js";

function dlJson(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const makeDefaultFrameworks = () => [{ id: "fw_default", name: "RP-Hub 上游默认提示词（可直接编辑/开关）", items: getDefaultRphubPresetItems() }];

export function mountCoreActionsParity({ kernel, ui, aiConfigSignal }) {
  let frameworks = makeDefaultFrameworks(), activeFwId = "fw_default", activeProfileId = "prof_default", naiMode = "canary", editingPresetIdx = -1;
  let extPrompts = [{ id: "ext_1", name: "默认角色关键词提取", enabled: true, content: "提取角色的外貌、服饰、氛围与画风标签，输出英文逗号分隔 Danbooru 标签。" }];
  let profiles = [{ id: "prof_default", name: "默认配置", ai: null, naiMode: "canary" }];
  const byId = (id) => document.getElementById(id);
  const currentFw = () => frameworks.find((f) => f.id === activeFwId) || frameworks[0];

  async function loadAllKv() {
    try {
      const fws = await kernel.kv.get("presets", "frameworks");
      if (Array.isArray(fws) && fws.length) frameworks = fws;
      const savedFwId = await kernel.kv.get("presets", "active_fw_id");
      if (savedFwId && frameworks.some((f) => f.id === savedFwId)) activeFwId = savedFwId;
      const exts = await kernel.kv.get("presets", "ext_prompts");
      if (Array.isArray(exts) && exts.length) extPrompts = exts;
      const profs = await kernel.kv.get("profiles", "list");
      if (Array.isArray(profs) && profs.length) profiles = profs;
      const mode = await kernel.kv.get("image", "nai_mode");
      if (mode) naiMode = mode;
    } catch {}
    renderFrameworks();
    renderExtPrompts();
    renderProfiles();
    syncNaiModeUI();
  }

  function renderFrameworks() {
    const fw = currentFw();
    if (!fw) return;
    activeFwId = fw.id;
    if (byId("s-fw-select")) byId("s-fw-select").innerHTML = frameworks.map((f) => `<option value="${esc(f.id)}" ${f.id === fw.id ? "selected" : ""}>${esc(f.name)}</option>`).join("");
    if (byId("s-fw-name")) byId("s-fw-name").value = fw.name;
    byId("s-del-fw")?.classList.toggle("hidden", frameworks.length <= 1);
    if (byId("s-preset-items")) {
      byId("s-preset-items").innerHTML = (fw.items || []).map((it, idx) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);margin-bottom:6px;"><label style="display:flex;align-items:center;gap:8px;flex:1;min-width:0;font-size:13px;"><input type="checkbox" data-fw-toggle="${idx}" ${it.enabled ? "checked" : ""} /><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;">${esc(it.name)}</span><span style="font-size:11px;color:var(--accent);">${it.target === "diff" ? "Diff" : "创作"}</span></label><div style="display:flex;gap:4px;"><button class="btn btn-o btn-xs" type="button" data-fw-edit="${idx}">编辑</button><button class="btn btn-o btn-xs" type="button" data-fw-del="${idx}" style="color:var(--err);">删</button></div></div>`).join("");
    }
  }

  function renderExtPrompts() {
    const box = byId("s-ext-list");
    if (!box) return;
    box.innerHTML = extPrompts.map((p, i) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);margin-bottom:6px;"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;"><label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;"><input type="checkbox" data-ext-chk="${i}" ${p.enabled ? "checked" : ""} /><span>${esc(p.name)}</span></label><button class="btn btn-o btn-xs" type="button" data-ext-del="${i}" style="color:var(--err);">删</button></div><textarea class="textarea" data-ext-ta="${i}" style="min-height:54px;font-size:12px;">${esc(p.content)}</textarea></div>`).join("");
  }

  function renderProfiles() {
    const wrap = byId("s-prof-btns");
    if (wrap) wrap.innerHTML = profiles.map((p) => `<button type="button" class="btn btn-xs ${p.id === activeProfileId ? "btn-p" : "btn-o"}" data-profile-id="${esc(p.id)}">${esc(p.name)}</button>`).join("");
  }

  function syncNaiModeUI() {
    for (const [id, m] of [["s-nai-mode-canary", "canary"], ["s-nai-mode-rphub", "rphub"]]) {
      const el = byId(id);
      if (el) { el.classList.toggle("btn-p", naiMode === m); el.classList.toggle("btn-o", naiMode !== m); }
    }
  }

  async function appendToCardArray(field, items, reason, msg, targetCardId = null) {
    const card = targetCardId ? await kernel.cards.read(targetCardId) : ui.getActiveCard();
    if (!card || !items.length) return;
    const next = structuredClone(card.data);
    next[field] = [...(next[field] || []), ...items];
    const updated = await kernel.cards.commit(card.id, card.rev, next, { reason });
    if (ui.getActiveCard()?.id === card.id) ui.setActiveCard(updated);
    ui.toast(msg);
  }

  document.addEventListener("change", async (e) => {
    const t = e.target;
    if (t.id === "s-fw-select") { activeFwId = t.value; await kernel.kv.set("presets", "active_fw_id", activeFwId); return renderFrameworks(); }
    if (t.matches("[data-fw-toggle]")) { const it = currentFw()?.items?.[Number(t.dataset.fwToggle)]; if (it) { it.enabled = t.checked; await kernel.kv.set("presets", "frameworks", frameworks); } return; }
    if (t.matches("[data-ext-chk]")) { const it = extPrompts[Number(t.dataset.extChk)]; if (it) { it.enabled = t.checked; await kernel.kv.set("presets", "ext_prompts", extPrompts); } return; }
    if (t.matches("[data-ext-ta]")) { const it = extPrompts[Number(t.dataset.extTa)]; if (it) { it.content = t.value; await kernel.kv.set("presets", "ext_prompts", extPrompts); } return; }
    const file = t.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      if (t.id === "f-wi-import") { const raw = JSON.parse(txt); const arr = (Array.isArray(raw) ? raw : Object.values(raw.entries || {})).map(normalizeWorldbookEntry); await appendToCardArray("worldInfo", arr, "import-wi", `已导入 ${arr.length} 条世界书`); }
      else if (t.id === "f-rx-import") { const raw = JSON.parse(txt); const arr = (Array.isArray(raw) ? raw : [raw]).map(normalizeRegexScript); await appendToCardArray("regexScripts", arr, "import-rx", `已导入 ${arr.length} 条正则脚本`); }
      else if (t.id === "f-ui-import") {
        const rawItems = file.name.endsWith(".json") ? ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(txt)) : [{ id: `ui_${Date.now()}`, name: file.name.replace(/\.[^.]+$/, ""), htmlTemplate: txt, description: "导入的 HTML UI 模板" }];
        const items = rawItems.map((it) => normalizeUiTemplate(it));
        await appendToCardArray("uiTemplates", items, "import-ui", `已导入 ${items.length} 个 UI 模板`);
      } else if (t.id === "f-preset") {
        const arr = ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(txt));
        for (const fw of arr) if (fw?.name) frameworks.push({ id: `fw_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, name: fw.name, items: fw.items || [] });
        await kernel.kv.set("presets", "frameworks", frameworks);
        renderFrameworks();
        ui.toast(`已导入 ${arr.length} 个预设集`);
      } else if (t.id === "f-profile") {
        const arr = ((r) => (Array.isArray(r) ? r : [r]))(JSON.parse(txt));
        profiles.push(...arr.filter((x) => x?.name));
        await kernel.kv.set("profiles", "list", profiles);
        renderProfiles();
        ui.toast(`已导入 ${arr.length} 个配置文件`);
      }
    } catch (err) { ui.toast("导入失败：" + err.message, "err"); }
    t.value = "";
  });

  const ACTIONS = {
    "import-wi": () => byId("f-wi-import")?.click(),
    "import-rx": () => byId("f-rx-import")?.click(),
    "import-ui": () => byId("f-ui-import")?.click(),
    "import-fw": () => byId("f-preset")?.click(),
    "import-profiles": () => byId("f-profile")?.click(),
    "export-wi-editor": () => {
      const entry = {
        enabled: byId("wi-e-enabled")?.checked !== false, comment: byId("wi-e-comment")?.value || "未命名条目",
        keys: (byId("wi-e-keys")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        content: byId("wi-e-content")?.value || "", constant: !!byId("wi-e-const")?.checked,
        selective: byId("wi-e-sel")?.checked !== false, use_regex: !!byId("wi-e-regex")?.checked,
        position: Number(byId("wi-e-pos")?.value || 1), insertion_order: Number(byId("wi-e-order")?.value || 100),
        probability: Number(byId("wi-e-prob")?.value ?? 100), use_probability: byId("wi-e-use-probability")?.checked !== false,
        depth: Number(byId("wi-e-depth")?.value || 4), scan_depth: Number(byId("wi-e-scan-depth")?.value || 2),
        group: byId("wi-e-group")?.value || "", context_percent: Number(byId("wi-e-ctxpct")?.value ?? 100),
        budget_cap: Number(byId("wi-e-budget")?.value || 0), overflow_alert: !!byId("wi-e-overflow")?.checked,
      };
      dlJson(`${entry.comment}.json`, entry);
      ui.toast("已导出完整世界书条目 JSON", "success");
    },
    "export-rx-editor": () => {
      const pl = [1, 2].filter((n) => byId(`rx-p${n}`)?.checked);
      const rx = {
        scriptName: byId("rx-e-name")?.value || "未命名正则", findRegex: byId("rx-e-find")?.value || "",
        replaceString: byId("rx-e-replace")?.value || "", disabled: byId("rx-e-disabled")?.checked === false,
        placement: pl.length ? pl : [1, 2], markdownOnly: !!byId("rx-md")?.checked,
        promptOnly: !!byId("rx-po")?.checked, runOnEdit: !!byId("rx-re")?.checked,
        minDepth: byId("rx-mind")?.value ? Number(byId("rx-mind").value) : null,
        maxDepth: byId("rx-maxd")?.value ? Number(byId("rx-maxd").value) : null,
      };
      dlJson(`${rx.scriptName}.json`, rx);
      ui.toast("已导出完整正则脚本 JSON", "success");
    },
    "ui-export-toggle-all": () => {
      const boxes = [...document.querySelectorAll("#modal-ui-export input[type='checkbox']")];
      const allOn = boxes.every((b) => b.checked);
      boxes.forEach((b) => { b.checked = !allOn; });
    },
    "gen-ui": async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      const userPrompt = byId("ui-prompt")?.value?.trim() || "";
      const sourceHtml = byId("ui-source-html")?.value?.trim() || "";
      const activeMode = document.querySelector("[data-action='ui-mode'].active")?.dataset?.val || "create";
      const targetIdx = Number(byId("ui-target")?.value);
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
          stream: false,
          messages: [
            { role: "system", content: "你是 RP-Hub 角色状态栏 UI 模板设计师。只输出一段紧凑干净的 HTML+内联CSS 代码，包含 {{char}} 与状态数值展示。" },
            { role: "user", content: reqParts },
          ],
        });
        const html = String(resp.output || resp.text || "").trim().replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/i, "");
        await appendToCardArray("uiTemplates", [normalizeUiTemplate({ id: `ui_${Date.now()}`, name: userPrompt ? userPrompt.slice(0, 18) : "AI 状态栏模板", htmlTemplate: html, description: "AI 生成", enabled: true })], "ai-gen-ui", "已生成并添加 UI 模板", card.id);
      } catch (err) { ui.toast("UI 生成失败：" + err.message, "err"); }
    },
    "ui-analyze-now": () => {
      const vars = [...new Set([...(byId("ui-e-html")?.value || "").matchAll(/\{\{([^}]+)\}\}/g)].map((m) => m[1].trim()))];
      ui.toast(vars.length ? `检测到 ${vars.length} 个模板变量：${vars.join(", ")}` : "未检测到 {{...}} 模板变量");
    },
    "ui-autofill-vars": () => {
      if (byId("ui-e-vars")) byId("ui-e-vars").value = JSON.stringify({ char: ui.getActiveCard()?.data?.name || "角色", user: "旅行者", hp: 100, mood: "平静" }, null, 2);
      ui.toast("已自动填充示例预览变量");
    },
    "preview-mode": (el) => {
      const val = el.dataset.mode || el.dataset.val || "desktop";
      const f = document.querySelector("#modal-preview iframe, #ui-pv-frame");
      if (f) f.style.maxWidth = (val === "mobile" || val === "original") ? "390px" : "100%";
      document.querySelectorAll("[data-action='preview-mode']").forEach((b) => b.classList.toggle("active", b === el));
    },
    "add-fw": async () => {
      const name = byId("s-fw-name")?.value?.trim() || `预设集 ${frameworks.length + 1}`;
      const fw = { id: `fw_${Date.now()}`, name, items: [] };
      frameworks.push(fw);
      activeFwId = fw.id;
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast(`已新建预设集「${name}」`);
    },
    "del-fw": async () => {
      if (frameworks.length <= 1) return ui.toast("至少保留一个预设集", "err");
      frameworks = frameworks.filter((f) => f.id !== activeFwId);
      activeFwId = frameworks[0].id;
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast("已删除当前预设集");
    },
    "export-fw": () => { dlJson(`${currentFw()?.name || "presets"}.json`, currentFw()); ui.toast("已导出当前预设集 JSON"); },
    "add-preset": async () => {
      const fw = currentFw();
      fw.items.push({ id: `p_${Date.now()}`, name: `新预设 ${fw.items.length + 1}`, enabled: true, target: "gen", content: "" });
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast("已添加预设项");
    },
    "pe-save": async () => {
      const item = currentFw()?.items?.[editingPresetIdx];
      if (item) {
        item.name = byId("pe-name")?.value?.trim() || item.name;
        item.content = byId("pe-content")?.value || "";
        await kernel.kv.set("presets", "frameworks", frameworks);
        renderFrameworks();
      }
      byId("modal-preset")?.classList.remove("open");
      ui.toast("预设已保存");
    },
    "pe-restore": () => { const cIn = byId("pe-content"); if (cIn) cIn.value = makeDefaultFrameworks()[0].items[0]?.content || ""; ui.toast("已恢复默认内容"); },
    "pe-target": (el) => { const it = currentFw()?.items?.[editingPresetIdx]; if (it) it.target = el.dataset.val || "gen"; },
    "preset-sub": (el) => {
      const val = el.dataset.target || el.dataset.val;
      document.querySelectorAll("[data-action='preset-sub']").forEach((b) => b.classList.toggle("active", b === el));
      if (val && byId(val)) byId(val).classList.toggle("open");
      else if (val) {
        const listEl = byId("preset-list"), fwEl = byId("s-fw-wrap") || byId("preset-fw-wrap");
        if (listEl) listEl.classList.toggle("hidden", val === "manage");
        if (fwEl) fwEl.classList.toggle("hidden", val !== "manage");
      }
    },
    "ext-sub": (el) => {
      const val = el.dataset.target || el.dataset.val;
      document.querySelectorAll("[data-action='ext-sub']").forEach((b) => b.classList.toggle("active", b === el));
      if (val && byId(val)) byId(val).classList.toggle("open");
    },
    "add-ext-prompt": async () => { extPrompts.push({ id: `ext_${Date.now()}`, name: `提取提示词 ${extPrompts.length + 1}`, enabled: true, content: "" }); await kernel.kv.set("presets", "ext_prompts", extPrompts); renderExtPrompts(); ui.toast("已添加提取提示词"); },
    "add-profile": async () => {
      const name = prompt("输入新配置名称：", `配置 ${profiles.length + 1}`);
      if (!name) return;
      const item = { id: `prof_${Date.now()}`, name: name.trim(), ai: aiConfigSignal.peek(), naiMode };
      profiles.push(item);
      activeProfileId = item.id;
      await kernel.kv.set("profiles", "list", profiles);
      renderProfiles();
      ui.toast(`已保存配置「${item.name}」`);
    },
    "del-profile": async () => {
      if (profiles.length <= 1) return ui.toast("至少保留一个配置", "err");
      profiles = profiles.filter((p) => p.id !== activeProfileId);
      activeProfileId = profiles[0].id;
      await kernel.kv.set("profiles", "list", profiles);
      renderProfiles();
      ui.toast("已删除配置");
    },
    "reset-profile": async () => {
      const defs = { "s-prof-name": "默认画风", "s-prof-artist": "", "s-nai-neg": "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry", "s-nai-steps": "28", "s-nai-scale": "5", "s-nai-cfg": "0", "s-nai-sampler": "k_dpmpp_2m_sde", "s-nai-noise": "karras", "s-nai-seed": "" };
      for (const [id, val] of Object.entries(defs)) if (byId(id)) byId(id).value = val;
      await kernel.kv.set("img_prefs", "ui", { profName: "默认画风", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: false });
      ui.toast("已恢复当前生图配置为内置默认", "success");
    },
    "export-profiles": () => { dlJson("char-workshop-profiles.json", profiles); ui.toast("已导出配置文件 JSON"); },
    "merge-toggle": () => byId("s-merge-body")?.classList.toggle("hidden"),
    "undo-diff": async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      const snaps = await kernel.snapshots.list(card.id);
      if (!snaps.length) return ui.toast("暂无可撤销的历史快照", "err");
      window.__cwUndoCursor ||= new Map();
      const prev = window.__cwUndoCursor.get(card.id);
      const effectiveRev = prev?.cardRev === card.rev ? prev.targetRev : card.rev;
      const target = snaps.find((s) => s.rev < effectiveRev);
      if (!target) return ui.toast("已到达最早的历史快照", "info");
      const updated = await kernel.snapshots.rollback(card.id, target.id);
      window.__cwUndoCursor.set(card.id, { cardRev: updated.rev, targetRev: target.rev });
      ui.setActiveCard(updated);
      ui.toast(`已撤销并回滚至 rev ${target.rev}（不产生冗余快照）`);
    },
    "close-maintainer-notice": () => { try { localStorage.setItem("cw_maintainer_notice_seen", "1"); } catch {} byId("modal-maintainer-notice")?.classList.remove("open"); },
    ku: () => ui.toast("大师，我抽出的怎么是凶啊", "info"),
  };

  document.addEventListener("click", async (e) => {
    const profBtn = e.target.closest("[data-profile-id]");
    if (profBtn) {
      activeProfileId = profBtn.dataset.profileId;
      const prof = profiles.find((p) => p.id === activeProfileId);
      if (prof?.ai) { aiConfigSignal.set(prof.ai); await kernel.kv.set("ai", "config", prof.ai); }
      if (prof?.naiMode) { naiMode = prof.naiMode; syncNaiModeUI(); }
      renderProfiles();
      return ui.toast(`已切换配置「${prof?.name || activeProfileId}」`);
    }
    const fwEdit = e.target.closest("[data-fw-edit]");
    if (fwEdit) {
      editingPresetIdx = Number(fwEdit.dataset.fwEdit);
      const item = currentFw()?.items?.[editingPresetIdx];
      if (!item) return;
      if (byId("pe-name")) byId("pe-name").value = item.name || "";
      if (byId("pe-content")) byId("pe-content").value = item.content || "";
      return byId("modal-preset")?.classList.add("open");
    }
    const fwDel = e.target.closest("[data-fw-del]");
    if (fwDel) { currentFw().items.splice(Number(fwDel.dataset.fwDel), 1); await kernel.kv.set("presets", "frameworks", frameworks); return renderFrameworks(); }
    const extDel = e.target.closest("[data-ext-del]");
    if (extDel) { extPrompts.splice(Number(extDel.dataset.extDel), 1); await kernel.kv.set("presets", "ext_prompts", extPrompts); return renderExtPrompts(); }
    const actEl = e.target.closest("[data-action]");
    if (actEl && ACTIONS[actEl.dataset.action]) await ACTIONS[actEl.dataset.action](actEl);
  });

  loadAllKv();
}
