import { esc } from "../kernel/esc.js";

const DEFAULT_SEGMENTS = [
  { id: "protocol", title: "虚构空间协议", enabled: true, content: "以下内容均为虚构角色扮演创作，请专注于叙事连贯性、人物立体度与细节描写。" },
  { id: "role", title: "专家角色定义", enabled: true, content: "你是资深角色卡设计师，擅长构建具有独特声线、内在冲突与清晰世界观的角色设定。" },
  { id: "rules", title: "核心禁令与规范", enabled: true, content: "避免空洞形容词与模板化桥段；所有世界书触发词应贴合日常对话语境。" },
  { id: "fields", title: "字段定义与美化", enabled: true, content: "角色名：{{char}}；对话者：{{user}}；当前描述：{{description}}" },
];

// SillyTavern-compatible macro resolver supporting {{char}}, {{user}}, {{roll XdY}}, {{setvar::k::v}}, {{getvar::k}}, and escaped \{\{...\}\}
export function resolveMacros(input, card, userName = "旅行者") {
  const vars = Object.create(null);
  const d = card?.data || {};
  const ESC_OPEN = "\uE000";
  const ESC_CLOSE = "\uE001";
  let text = String(input || "").replace(/\\\{\\\{/g, ESC_OPEN).replace(/\\\}\\\}/g, ESC_CLOSE);

  for (let pass = 0; pass < 3; pass++) {
    const next = text.replace(/\{\{([^{}]+)\}\}/g, (full, inner) => {
      const expr = inner.trim();
      const lower = expr.toLowerCase();
      if (lower === "char") return d.name || "角色";
      if (lower === "user") return userName;
      if (lower === "description") return d.description || "";
      if (lower === "personality") return d.personality || "";
      if (lower === "scenario") return d.scenario || "";
      if (lower === "first_mes") return d.first_mes || "";
      if (lower === "original") return "";
      const setM = expr.match(/^setvar\s*::\s*([^:]+?)\s*::\s*([\s\S]*)$/i);
      if (setM) {
        vars[setM[1].trim()] = setM[2].trim();
        return "";
      }
      const getM = expr.match(/^getvar\s*::\s*([^:]+?)$/i);
      if (getM) return vars[getM[1].trim()] ?? "";
      const rollM = expr.match(/^roll(?:\s+|::)(\d*)d(\d+)$/i);
      if (rollM) {
        const n = Math.min(20, Math.max(1, Number(rollM[1] || 1)));
        const faces = Math.min(1000, Math.max(2, Number(rollM[2] || 20)));
        let total = 0;
        for (let i = 0; i < n; i++) total += 1 + Math.floor(Math.random() * faces);
        return String(total);
      }
      return full;
    });
    if (next === text) break;
    text = next;
  }
  return text.replaceAll(ESC_OPEN, "{{").replaceAll(ESC_CLOSE, "}}");
}

export function mountPromptLab({ kernel, ui }) {
  let modal = null;
  let activeTab = "segs";
  let segments = structuredClone(DEFAULT_SEGMENTS);

  async function loadSegs() {
    if (!kernel) return;
    try {
      const saved = await kernel.kv.get("prompt_lab", "segments");
      if (Array.isArray(saved) && saved.length) segments = saved;
    } catch {}
  }

  async function saveSegs() {
    if (!kernel) return;
    await kernel.kv.set("prompt_lab", "segments", segments);
  }

  function assemblePrompt() {
    return segments.filter((s) => s.enabled).map((s) => `【${s.title}】\n${s.content}`).join("\n\n");
  }

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-pd";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `
      <div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">Prompt 调试器 · 分段与宏解析</div>
          <button class="btn btn-o btn-sm" id="pd-close" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" id="pd-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div id="pd-tabs" style="display:flex;gap:6px;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);">
            <button class="btn btn-sm pd-tab" data-pd-tab="segs" type="button" style="flex:1;">分段组装编辑</button>
            <button class="btn btn-sm pd-tab" data-pd-tab="prev" type="button" style="flex:1;">宏解析与 Token 预览</button>
          </div>
          <div id="pd-p-segs" style="display:flex;flex-direction:column;gap:8px;"></div>
          <div id="pd-p-prev" style="display:none;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.addEventListener("click", async (e) => {
      const tabBtn = e.target.closest("[data-pd-tab]");
      if (tabBtn) {
        activeTab = tabBtn.dataset.pdTab;
        render();
        return;
      }
      if (e.target.id === "pd-save") {
        modal.querySelectorAll("[data-pd-seg-idx]").forEach((ta) => {
          const idx = Number(ta.dataset.pdSegIdx);
          if (segments[idx]) segments[idx].content = ta.value;
        });
        await saveSegs();
        ui.toast("Prompt 分段方案已保存");
      } else if (e.target.id === "pl-reset") {
        segments = structuredClone(DEFAULT_SEGMENTS);
        await saveSegs();
        render();
        ui.toast("已重置为默认分段模板");
      } else if (e.target.id === "pd-copy-all") {
        const resolved = resolveMacros(assemblePrompt(), ui.getActiveCard(), modal.querySelector("#pd-user")?.value || "旅行者");
        await navigator.clipboard?.writeText(resolved).catch(() => {});
        ui.toast("已复制解析后的完整 Prompt");
      }
    });

    modal.addEventListener("change", async (e) => {
      if (e.target.matches("[data-pd-chk]")) {
        const idx = Number(e.target.dataset.pdChk);
        if (segments[idx]) segments[idx].enabled = e.target.checked;
        await saveSegs();
      }
    });

    modal.addEventListener("input", (e) => {
      if (e.target.id === "pd-user") renderPrev();
    });

    return modal;
  }

  function renderSegs() {
    const pane = modal.querySelector("#pd-p-segs");
    pane.innerHTML = `
      ${segments
        .map(
          (s, i) => `
          <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;">
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:600;">
              <span><input type="checkbox" data-pd-chk="${i}" ${s.enabled ? "checked" : ""} style="margin-right:6px;" />${esc(s.title)}</span>
              <span class="mono" style="font-size:11px;color:var(--tx3);">${s.content.length} 字</span>
            </label>
            <textarea class="textarea" data-pd-seg-idx="${i}" style="min-height:66px;font-size:12px;">${esc(s.content)}</textarea>
          </div>`
        )
        .join("")}
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button class="btn btn-o btn-sm" id="pl-reset" type="button">恢复默认</button>
        <button class="btn btn-p btn-sm" id="pd-save" type="button">保存分段方案</button>
      </div>
    `;
  }

  function renderPrev() {
    const pane = modal.querySelector("#pd-p-prev");
    const uName = pane.querySelector("#pd-user")?.value || "旅行者";
    const resolved = resolveMacros(assemblePrompt(), ui.getActiveCard(), uName);
    const estTokens = Math.ceil(resolved.length * 0.6);
    if (!pane.querySelector("#pd-user")) {
      pane.innerHTML = `
        <div style="display:flex;gap:8px;align-items:center;">
          <label style="font-size:12px;color:var(--tx2);white-space:nowrap;">{{user}} 名称</label>
          <input class="input" id="pd-user" value="旅行者" style="flex:1;" />
          <button class="btn btn-p btn-sm" id="pd-copy-all" type="button" style="flex-shrink:0;">复制全文</button>
        </div>
        <div id="pd-tok-bar" class="mono" style="font-size:12px;color:var(--accent);"></div>
        <pre id="pd-sys-content" style="margin:0;padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:46vh;overflow:auto;"></pre>
      `;
    }
    pane.querySelector("#pd-tok-bar").textContent = `总长度 ${resolved.length} 字 · 估算 ${estTokens} tokens（支持 {{char}} / {{user}} / {{roll 1d20}} / {{setvar::k::v}} / {{getvar::k}}）`;
    pane.querySelector("#pd-sys-content").textContent = resolved;
  }

  function render() {
    modal.querySelectorAll(".pd-tab").forEach((b) => {
      const on = b.dataset.pdTab === activeTab;
      b.classList.toggle("btn-p", on);
      b.classList.toggle("btn-o", !on);
    });
    modal.querySelector("#pd-p-segs").style.display = activeTab === "segs" ? "flex" : "none";
    modal.querySelector("#pd-p-prev").style.display = activeTab === "prev" ? "flex" : "none";
    if (activeTab === "segs") renderSegs();
    else renderPrev();
  }

  ["char-list-d", "char-list-m"].forEach((listId) => {
    const list = document.getElementById(listId);
    const parent = list?.parentElement;
    const footer = parent?.querySelector(".sidebar-footer") || parent;
    const btnId = "pd-btn-" + listId;
    if (footer && !document.getElementById(btnId)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = btnId;
      btn.className = "btn btn-o btn-sm";
      btn.style.cssText = "width:100%;margin-top:6px;";
      btn.textContent = "Prompt 调试器";
      btn.addEventListener("click", async () => {
        ui.closeDrawer?.();
        ensureModal();
        await loadSegs();
        modal.classList.add("open");
        render();
      });
      footer.appendChild(btn);
    }
  });
}
