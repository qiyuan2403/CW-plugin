import { esc } from "../kernel/esc.js";
import { getDefaultRphubPresetItems } from "../kernel/rphub-prompts.js";

function dlJson(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makeDefaultFrameworks() {
  return [
    {
      id: "fw_default",
      name: "RP-Hub 上游默认提示词（可直接编辑/开关）",
      items: getDefaultRphubPresetItems(),
    },
  ];
}

export function mountCoreActionsParity({ kernel, ui, aiConfigSignal }) {
  let frameworks = makeDefaultFrameworks();
  let activeFwId = "fw_default";
  let extPrompts = [{ id: "ext_1", name: "默认角色关键词提取", enabled: true, content: "提取角色的外貌、服饰、氛围与画风标签，输出英文逗号分隔 Danbooru 标签。" }];
  let profiles = [{ id: "prof_default", name: "默认配置", ai: null, naiMode: "canary" }];
  let activeProfileId = "prof_default";
  let naiMode = "canary";
  let lastImgDebug = "";
  let editingPresetIdx = -1;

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

  function currentFw() {
    return frameworks.find((f) => f.id === activeFwId) || frameworks[0];
  }

  function renderFrameworks() {
    const sel = document.getElementById("s-fw-select");
    const nameIn = document.getElementById("s-fw-name");
    const delBtn = document.getElementById("s-del-fw");
    const listBox = document.getElementById("s-preset-items");
    const fw = currentFw();
    if (!fw) return;
    activeFwId = fw.id;
    if (sel) {
      sel.innerHTML = frameworks.map((f) => `<option value="${esc(f.id)}" ${f.id === fw.id ? "selected" : ""}>${esc(f.name)}</option>`).join("");
    }
    if (nameIn) nameIn.value = fw.name;
    if (delBtn) delBtn.classList.toggle("hidden", frameworks.length <= 1);
    if (listBox) {
      listBox.innerHTML = (fw.items || [])
        .map(
          (it, idx) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);margin-bottom:6px;">
            <label style="display:flex;align-items:center;gap:8px;flex:1;min-width:0;font-size:13px;">
              <input type="checkbox" data-fw-toggle="${idx}" ${it.enabled ? "checked" : ""} />
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;">${esc(it.name)}</span>
              <span style="font-size:11px;color:var(--accent);">${it.target === "diff" ? "Diff" : "创作"}</span>
            </label>
            <div style="display:flex;gap:4px;">
              <button class="btn btn-o btn-xs" type="button" data-fw-edit="${idx}">编辑</button>
              <button class="btn btn-o btn-xs" type="button" data-fw-del="${idx}" style="color:var(--err);">删</button>
            </div>
          </div>`
        )
        .join("");
    }
  }

  function renderExtPrompts() {
    const box = document.getElementById("s-ext-list");
    if (!box) return;
    box.innerHTML = extPrompts
      .map(
        (p, i) => `
        <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);margin-bottom:6px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;">
              <input type="checkbox" data-ext-chk="${i}" ${p.enabled ? "checked" : ""} />
              <span>${esc(p.name)}</span>
            </label>
            <button class="btn btn-o btn-xs" type="button" data-ext-del="${i}" style="color:var(--err);">删</button>
          </div>
          <textarea class="textarea" data-ext-ta="${i}" style="min-height:54px;font-size:12px;">${esc(p.content)}</textarea>
        </div>`
      )
      .join("");
  }

  function renderProfiles() {
    const wrap = document.getElementById("s-prof-btns");
    if (!wrap) return;
    wrap.innerHTML = profiles.map((p) => `<button type="button" class="btn btn-xs ${p.id === activeProfileId ? "btn-p" : "btn-o"}" data-profile-id="${esc(p.id)}">${esc(p.name)}</button>`).join("");
  }

  function syncNaiModeUI() {
    const c = document.getElementById("s-nai-mode-canary");
    const r = document.getElementById("s-nai-mode-rphub");
    if (c) { c.classList.toggle("btn-p", naiMode === "canary"); c.classList.toggle("btn-o", naiMode !== "canary"); }
    if (r) { r.classList.toggle("btn-p", naiMode === "rphub"); r.classList.toggle("btn-o", naiMode !== "rphub"); }
  }

  // Handle file inputs for import-wi, import-rx, import-ui, import-fw, import-profiles
  document.addEventListener("change", async (e) => {
    const t = e.target;
    if (t.id === "s-fw-select") {
      activeFwId = t.value;
      await kernel.kv.set("presets", "active_fw_id", activeFwId);
      renderFrameworks();
      return;
    }
    // Profile switching is handled via click on [data-profile-id] inside #s-prof-btns
    if (t.matches("[data-fw-toggle]")) {
      const fw = currentFw();
      const idx = Number(t.dataset.fwToggle);
      if (fw?.items?.[idx]) {
        fw.items[idx].enabled = t.checked;
        await kernel.kv.set("presets", "frameworks", frameworks);
      }
      return;
    }
    if (t.matches("[data-ext-chk]")) {
      const idx = Number(t.dataset.extChk);
      if (extPrompts[idx]) {
        extPrompts[idx].enabled = t.checked;
        await kernel.kv.set("presets", "ext_prompts", extPrompts);
      }
      return;
    }
    if (t.matches("[data-ext-ta]")) {
      const idx = Number(t.dataset.extTa);
      if (extPrompts[idx]) {
        extPrompts[idx].content = t.value;
        await kernel.kv.set("presets", "ext_prompts", extPrompts);
      }
      return;
    }

    const file = t.files?.[0];
    if (!file) return;

    if (t.id === "f-wi-import") {
      try {
        const raw = JSON.parse(await file.text());
        const arr = Array.isArray(raw) ? raw : Object.values(raw.entries || {});
        const card = ui.getActiveCard();
        if (card && arr.length) {
          const next = structuredClone(card.data);
          next.worldInfo = [...(next.worldInfo || []), ...arr];
          const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "import-wi" });
          ui.setActiveCard(updated);
          ui.toast(`已导入 ${arr.length} 条世界书`);
        }
      } catch (err) { ui.toast("世界书导入失败：" + err.message, "err"); }
      t.value = "";
    } else if (t.id === "f-rx-import") {
      try {
        const raw = JSON.parse(await file.text());
        const arr = Array.isArray(raw) ? raw : [raw];
        const card = ui.getActiveCard();
        if (card && arr.length) {
          const next = structuredClone(card.data);
          next.regexScripts = [...(next.regexScripts || []), ...arr];
          const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "import-rx" });
          ui.setActiveCard(updated);
          ui.toast(`已导入 ${arr.length} 条正则脚本`);
        }
      } catch (err) { ui.toast("正则导入失败：" + err.message, "err"); }
      t.value = "";
    } else if (t.id === "f-ui-import") {
      try {
        const txt = await file.text();
        let items = [];
        if (file.name.endsWith(".json")) {
          const raw = JSON.parse(txt);
          items = Array.isArray(raw) ? raw : [raw];
        } else {
          items = [{ id: `ui_${Date.now()}`, name: file.name.replace(/\.[^.]+$/, ""), html: txt, description: "导入的 HTML UI 模板" }];
        }
        const card = ui.getActiveCard();
        if (card && items.length) {
          const next = structuredClone(card.data);
          next.uiTemplates = [...(next.uiTemplates || []), ...items];
          const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "import-ui" });
          ui.setActiveCard(updated);
          ui.toast(`已导入 ${items.length} 个 UI 模板`);
        }
      } catch (err) { ui.toast("UI 模板导入失败：" + err.message, "err"); }
      t.value = "";
    } else if (t.id === "f-preset") {
      try {
        const raw = JSON.parse(await file.text());
        const arr = Array.isArray(raw) ? raw : [raw];
        for (const fw of arr) {
          if (fw?.name) frameworks.push({ id: `fw_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, name: fw.name, items: fw.items || [] });
        }
        await kernel.kv.set("presets", "frameworks", frameworks);
        renderFrameworks();
        ui.toast(`已导入 ${arr.length} 个预设集`);
      } catch (err) { ui.toast("预设导入失败：" + err.message, "err"); }
      t.value = "";
    } else if (t.id === "f-profile") {
      try {
        const raw = JSON.parse(await file.text());
        const arr = Array.isArray(raw) ? raw : [raw];
        profiles.push(...arr.filter((x) => x && x.name));
        await kernel.kv.set("profiles", "list", profiles);
        renderProfiles();
        ui.toast(`已导入 ${arr.length} 个配置文件`);
      } catch (err) { ui.toast("配置导入失败：" + err.message, "err"); }
      t.value = "";
    }
  });

  // Main delegated handler for all remaining built-in actions
  document.addEventListener("click", async (e) => {
    const profBtn = e.target.closest("[data-profile-id]");
    if (profBtn) {
      activeProfileId = profBtn.dataset.profileId;
      const prof = profiles.find((p) => p.id === activeProfileId);
      if (prof?.ai) {
        aiConfigSignal.set(prof.ai);
        await kernel.kv.set("ai", "config", prof.ai);
      }
      if (prof?.naiMode) {
        naiMode = prof.naiMode;
        syncNaiModeUI();
      }
      renderProfiles();
      ui.toast(`已切换配置「${prof?.name || activeProfileId}」`);
      return;
    }
    const fwEdit = e.target.closest("[data-fw-edit]");
    if (fwEdit) {
      const fw = currentFw();
      editingPresetIdx = Number(fwEdit.dataset.fwEdit);
      const item = fw?.items?.[editingPresetIdx];
      if (!item) return;
      const modal = document.getElementById("modal-preset");
      if (modal) {
        const nIn = document.getElementById("pe-name");
        const cIn = document.getElementById("pe-content");
        if (nIn) nIn.value = item.name || "";
        if (cIn) cIn.value = item.content || "";
        modal.classList.add("open");
      }
      return;
    }
    const fwDel = e.target.closest("[data-fw-del]");
    if (fwDel) {
      const fw = currentFw();
      fw.items.splice(Number(fwDel.dataset.fwDel), 1);
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      return;
    }
    const extDel = e.target.closest("[data-ext-del]");
    if (extDel) {
      extPrompts.splice(Number(extDel.dataset.extDel), 1);
      await kernel.kv.set("presets", "ext_prompts", extPrompts);
      renderExtPrompts();
      return;
    }

    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const act = actEl.dataset.action;

    if (act === "import-wi") { document.getElementById("f-wi-import")?.click(); }
    else if (act === "import-rx") { document.getElementById("f-rx-import")?.click(); }
    else if (act === "import-ui") { document.getElementById("f-ui-import")?.click(); }
    else if (act === "import-fw") { document.getElementById("f-preset")?.click(); }
    else if (act === "import-profiles") { document.getElementById("f-profile")?.click(); }
    else if (act === "export-wi-editor") {
      const entry = {
        enabled: document.getElementById("wi-e-enabled")?.checked !== false,
        comment: document.getElementById("wi-e-comment")?.value || "未命名条目",
        keys: (document.getElementById("wi-e-keys")?.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        content: document.getElementById("wi-e-content")?.value || "",
        constant: !!document.getElementById("wi-e-const")?.checked,
        selective: document.getElementById("wi-e-sel")?.checked !== false,
        use_regex: !!document.getElementById("wi-e-regex")?.checked,
        position: Number(document.getElementById("wi-e-pos")?.value || 1),
        insertion_order: Number(document.getElementById("wi-e-order")?.value || 100),
        probability: Number(document.getElementById("wi-e-prob")?.value ?? 100),
        use_probability: document.getElementById("wi-e-use-probability")?.checked !== false,
        depth: Number(document.getElementById("wi-e-depth")?.value || 4),
        scan_depth: Number(document.getElementById("wi-e-scan-depth")?.value || 2),
        group: document.getElementById("wi-e-group")?.value || "",
        context_percent: Number(document.getElementById("wi-e-ctxpct")?.value ?? 100),
        budget_cap: Number(document.getElementById("wi-e-budget")?.value || 0),
        overflow_alert: !!document.getElementById("wi-e-overflow")?.checked,
      };
      dlJson(`${entry.comment}.json`, entry);
      ui.toast("已导出完整世界书条目 JSON", "success");
    } else if (act === "export-rx-editor") {
      const placement = [];
      if (document.getElementById("rx-p1")?.checked) placement.push(1);
      if (document.getElementById("rx-p2")?.checked) placement.push(2);
      const rx = {
        scriptName: document.getElementById("rx-e-name")?.value || "未命名正则",
        findRegex: document.getElementById("rx-e-find")?.value || "",
        replaceString: document.getElementById("rx-e-replace")?.value || "",
        disabled: document.getElementById("rx-e-disabled")?.checked === false,
        placement: placement.length ? placement : [1, 2],
        markdownOnly: !!document.getElementById("rx-md")?.checked,
        promptOnly: !!document.getElementById("rx-po")?.checked,
        runOnEdit: !!document.getElementById("rx-re")?.checked,
        minDepth: document.getElementById("rx-mind")?.value ? Number(document.getElementById("rx-mind").value) : null,
        maxDepth: document.getElementById("rx-maxd")?.value ? Number(document.getElementById("rx-maxd").value) : null,
      };
      dlJson(`${rx.scriptName}.json`, rx);
      ui.toast("已导出完整正则脚本 JSON", "success");
    } else if (act === "ui-export-toggle-all") {
      const boxes = document.querySelectorAll("#modal-ui-export input[type='checkbox']");
      const allOn = [...boxes].every((b) => b.checked);
      boxes.forEach((b) => { b.checked = !allOn; });
    } else if (act === "gen-ui") {
      const card = ui.getActiveCard();
      if (!card) return;
      try {
        ui.toast("正在调用 AI 生成 UI 模板...");
        const resp = await kernel.ai.invoke({
          stream: false,
          messages: [
            { role: "system", content: "你是 RP-Hub 角色状态栏 UI 模板设计师。只输出一段紧凑干净的 HTML+内联CSS 代码，包含 {{char}} 与状态数值展示。" },
            { role: "user", content: `为角色「${card.data.name || "角色"}」生成一个主题匹配的状态栏卡片。描述：${String(card.data.description || "").slice(0, 300)}` },
          ],
        });
        const html = String(resp.output || resp.text || "").trim().replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/i, "");
        const next = structuredClone(card.data);
        next.uiTemplates = [...(next.uiTemplates || []), { id: `ui_${Date.now()}`, name: "AI 状态栏模板", htmlTemplate: html, html, description: "AI 生成", enabled: true }];
        const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "ai-gen-ui" });
        ui.setActiveCard(updated);
        ui.toast("已生成并添加 UI 模板");
      } catch (err) { ui.toast("UI 生成失败：" + err.message, "err"); }
    } else if (act === "ui-analyze-now") {
      const code = document.getElementById("ui-e-html")?.value || "";
      const vars = [...new Set([...code.matchAll(/\{\{([^}]+)\}\}/g)].map((m) => m[1].trim()))];
      ui.toast(vars.length ? `检测到 ${vars.length} 个模板变量：${vars.join(", ")}` : "未检测到 {{...}} 模板变量");
    } else if (act === "ui-autofill-vars") {
      const ta = document.getElementById("ui-e-vars");
      if (ta) ta.value = JSON.stringify({ char: ui.getActiveCard()?.data?.name || "角色", user: "旅行者", hp: 100, mood: "平静" }, null, 2);
      ui.toast("已自动填充示例预览变量");
    } else if (act === "preview-mode") {
      const frame = document.querySelector("#modal-preview iframe, #ui-pv-frame");
      if (frame) frame.style.maxWidth = actEl.dataset.mode === "mobile" ? "390px" : "100%";
    } else if (act === "add-fw") {
      const name = document.getElementById("s-fw-name")?.value?.trim() || `预设集 ${frameworks.length + 1}`;
      const fw = { id: `fw_${Date.now()}`, name, items: [] };
      frameworks.push(fw);
      activeFwId = fw.id;
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast(`已新建预设集「${name}」`);
    } else if (act === "del-fw") {
      if (frameworks.length <= 1) return ui.toast("至少保留一个预设集", "err");
      frameworks = frameworks.filter((f) => f.id !== activeFwId);
      activeFwId = frameworks[0].id;
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast("已删除当前预设集");
    } else if (act === "export-fw") {
      dlJson(`${currentFw()?.name || "presets"}.json`, currentFw());
      ui.toast("已导出当前预设集 JSON");
    } else if (act === "add-preset") {
      const fw = currentFw();
      fw.items.push({ id: `p_${Date.now()}`, name: `新预设 ${fw.items.length + 1}`, enabled: true, target: "gen", content: "" });
      await kernel.kv.set("presets", "frameworks", frameworks);
      renderFrameworks();
      ui.toast("已添加预设项");
    } else if (act === "pe-save") {
      const fw = currentFw();
      if (fw?.items?.[editingPresetIdx]) {
        fw.items[editingPresetIdx].name = document.getElementById("pe-name")?.value?.trim() || fw.items[editingPresetIdx].name;
        fw.items[editingPresetIdx].content = document.getElementById("pe-content")?.value || "";
        await kernel.kv.set("presets", "frameworks", frameworks);
        renderFrameworks();
      }
      document.getElementById("modal-preset")?.classList.remove("open");
      ui.toast("预设已保存");
    } else if (act === "pe-restore") {
      const def = DEFAULT_FWS[0].items[0];
      const cIn = document.getElementById("pe-content");
      if (cIn) cIn.value = def.content;
      ui.toast("已恢复默认内容");
    } else if (act === "pe-target") {
      const fw = currentFw();
      if (fw?.items?.[editingPresetIdx]) {
        fw.items[editingPresetIdx].target = actEl.dataset.val || "gen";
      }
    } else if (act === "preset-sub" || act === "ext-sub") {
      const target = actEl.dataset.target;
      if (target) document.getElementById(target)?.classList.toggle("open");
    } else if (act === "add-ext-prompt") {
      extPrompts.push({ id: `ext_${Date.now()}`, name: `提取提示词 ${extPrompts.length + 1}`, enabled: true, content: "" });
      await kernel.kv.set("presets", "ext_prompts", extPrompts);
      renderExtPrompts();
      ui.toast("已添加提取提示词");
    } else if (act === "add-profile") {
      const name = prompt("输入新配置名称：", `配置 ${profiles.length + 1}`);
      if (!name) return;
      const item = { id: `prof_${Date.now()}`, name: name.trim(), ai: aiConfigSignal.peek(), naiMode };
      profiles.push(item);
      activeProfileId = item.id;
      await kernel.kv.set("profiles", "list", profiles);
      renderProfiles();
      ui.toast(`已保存配置「${item.name}」`);
    } else if (act === "del-profile") {
      if (profiles.length <= 1) return ui.toast("至少保留一个配置", "err");
      profiles = profiles.filter((p) => p.id !== activeProfileId);
      activeProfileId = profiles[0].id;
      await kernel.kv.set("profiles", "list", profiles);
      renderProfiles();
      ui.toast("已删除配置");
    } else if (act === "reset-profile") {
      const defaults = {
        "s-prof-name": "默认画风",
        "s-prof-artist": "",
        "s-nai-neg": "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry",
        "s-nai-steps": "28",
        "s-nai-scale": "5",
        "s-nai-cfg": "0",
        "s-nai-sampler": "k_dpmpp_2m_sde",
        "s-nai-noise": "karras",
        "s-nai-seed": "",
      };
      for (const [id, val] of Object.entries(defaults)) {
        const el = document.getElementById(id);
        if (el) el.value = val;
      }
      await kernel.kv.set("img_prefs", "ui", { profName: "默认画风", profArtist: "", proxy: false, rerollTop: false, fileUploadBtn: false });
      ui.toast("已恢复当前生图配置为内置默认", "success");
    } else if (act === "export-profiles") {
      dlJson("char-workshop-profiles.json", profiles);
      ui.toast("已导出配置文件 JSON");
    } else if (act === "merge-toggle") {
      document.getElementById("s-merge-body")?.classList.toggle("hidden");
    } else if (act === "undo-diff") {
      const card = ui.getActiveCard();
      if (!card) return;
      const snaps = await kernel.snapshots.list(card.id);
      if (!snaps.length) return ui.toast("暂无可撤销的历史快照", "err");
      if (!window.__cwUndoCursor) window.__cwUndoCursor = new Map();
      const prevCursor = window.__cwUndoCursor.get(card.id);
      const effectiveRev = (prevCursor && prevCursor.cardRev === card.rev) ? prevCursor.targetRev : card.rev;
      const target = snaps.find((s) => s.rev < effectiveRev);
      if (!target) return ui.toast("已到达最早的历史快照", "info");
      const updated = await kernel.snapshots.rollback(card.id, target.id);
      window.__cwUndoCursor.set(card.id, { cardRev: updated.rev, targetRev: target.rev });
      ui.setActiveCard(updated);
      ui.toast(`已撤销并回滚至 rev ${target.rev}（不产生冗余快照）`);
    } else if (act === "close-maintainer-notice") {
      try { localStorage.setItem("cw_maintainer_notice_seen", "1"); } catch {}
      document.getElementById("modal-maintainer-notice")?.classList.remove("open");
    } else if (act === "ku") {
      ui.toast("大师，我抽出的怎么是凶啊", "info");
    }
  });

  loadAllKv();
}
