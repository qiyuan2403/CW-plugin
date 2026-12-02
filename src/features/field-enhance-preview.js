import { esc } from "../kernel/esc.js";
import { buildFieldEnhanceSystemPrompt } from "../kernel/rphub-prompts.js";

const FIELD_META = [
  { key: "description", label: "角色描述" },
  { key: "personality", label: "性格设定" },
  { key: "scenario", label: "场景背景" },
  { key: "first_mes", label: "开场白" },
  { key: "mes_example", label: "对话示例" },
  { key: "system_prompt", label: "系统提示词" },
  { key: "creator_notes", label: "作者注释" },
];

export function createFieldEnhancePreviewFeature({ kernel, getActiveCard, toast, onCommitted }) {
  let feModal = null;
  let pvModal = null;
  let activeField = "description";
  let aiDraft = "";

  function ensureFeModal() {
    if (feModal) return feModal;
    feModal = document.createElement("div");
    feModal.className = "modal-backdrop";
    feModal.id = "modal-fe";
    feModal.setAttribute("role", "dialog");
    feModal.innerHTML = `
      <div class="modal-box" style="max-width:680px;max-height:90vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title" id="fe-hd">专注编辑 · AI 字段精修</div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-p btn-sm" id="fe-accept" type="button">保存修改</button>
            <button class="btn btn-o btn-sm" id="fe-cancel" type="button" data-action="close-modal">关闭</button>
          </div>
        </div>
        <div class="modal-body" id="fe-bd" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <select class="select" id="fe-field-sel" style="flex:1;min-width:140px;">
              ${FIELD_META.map((f) => `<option value="${f.key}">${f.label}</option>`).join("")}
            </select>
            <span id="fe-char-cnt" class="mono" style="font-size:12px;color:var(--tx3);">0 字</span>
          </div>
          <textarea class="textarea" id="fe-editor" style="min-height:220px;line-height:1.65;" placeholder="在此专注编辑该字段内容..."></textarea>
          <div style="display:flex;gap:8px;">
            <input class="input" id="fe-custom-inst" placeholder="输入 AI 精修要求..." style="flex:1;min-width:0;" />
            <button class="btn btn-o btn-sm" id="fe-run-custom" type="button" style="flex-shrink:0;">执行精修</button>
          </div>
          <div id="fe-ai-box" style="display:none;flex-direction:column;gap:8px;border:1px solid var(--bd);border-radius:var(--r-md);padding:10px;background:var(--bg-inset);">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong style="font-size:12px;color:var(--accent);">AI 精修结果预览</strong>
              <button class="btn btn-p btn-xs" id="fe-apply-ai" type="button">填入编辑器</button>
            </div>
            <pre id="fe-ai-out" style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:180px;overflow:auto;"></pre>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(feModal);

    const ed = feModal.querySelector("#fe-editor");
    const sel = feModal.querySelector("#fe-field-sel");
    const cnt = feModal.querySelector("#fe-char-cnt");
    const syncCnt = () => { cnt.textContent = `${ed.value.length} 字`; };

    ed.addEventListener("input", syncCnt);
    sel.addEventListener("change", () => {
      activeField = sel.value;
      const card = getActiveCard();
      ed.value = String(card?.data?.[activeField] || "");
      syncCnt();
    });

    async function runEnhance(inst) {
      const curText = ed.value.trim();
      if (!curText) return toast("当前字段内容为空", "err");
      const box = feModal.querySelector("#fe-ai-box");
      const out = feModal.querySelector("#fe-ai-out");
      box.style.display = "flex";
      out.textContent = "正在调用 AI 精修...";
      try {
        const card = getActiveCard();
        const resp = await kernel.ai.invoke({
          stream: false,
          messages: [
            { role: "system", content: buildFieldEnhanceSystemPrompt({ cardName: card?.data?.name || "未命名", field: activeField }) },
            { role: "user", content: `要求：${inst}\n\n原文：\n${curText}` },
          ],
        });
        aiDraft = String(resp.output || resp.text || "").trim();
        out.textContent = aiDraft || "(AI 返回为空)";
      } catch (err) {
        out.textContent = `精修失败：${err.message}`;
      }
    }

    feModal.querySelector("#fe-run-custom").addEventListener("click", () => {
      const inst = feModal.querySelector("#fe-custom-inst").value.trim();
      if (!inst) return toast("请输入精修要求", "err");
      runEnhance(inst);
    });

    feModal.querySelector("#fe-apply-ai").addEventListener("click", () => {
      if (!aiDraft) return;
      ed.value = aiDraft;
      syncCnt();
      toast("已将 AI 精修内容填入编辑器");
    });

    feModal.querySelector("#fe-accept").addEventListener("click", async () => {
      const card = getActiveCard();
      if (!card) return;
      const next = structuredClone(card.data);
      next[activeField] = ed.value;
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: `field-edit:${activeField}` }); if (onCommitted) onCommitted(updated);
      feModal.classList.remove("open");
      toast(`已保存「${FIELD_META.find((f) => f.key === activeField)?.label || activeField}」`);
    });

    return feModal;
  }

  function resolveVars(template, card, userName = "旅行者") {
    const d = card?.data || {};
    const wiText = (d.worldInfo || [])
      .filter((e) => e.enabled !== false && e.constant)
      .map((e) => e.content || "")
      .join("\n\n");
    return String(template || "")
      .replace(/\{\{char\}\}/gi, d.name || "角色")
      .replace(/\{\{user\}\}/gi, userName)
      .replace(/\{\{description\}\}/gi, d.description || "")
      .replace(/\{\{personality\}\}/gi, d.personality || "")
      .replace(/\{\{scenario\}\}/gi, d.scenario || "")
      .replace(/\{\{first_mes\}\}/gi, d.first_mes || "")
      .replace(/\{\{worldinfo\}\}/gi, wiText);
  }

  function ensurePvModal() {
    if (pvModal) return pvModal;
    pvModal = document.createElement("div");
    pvModal.className = "modal-backdrop";
    pvModal.id = "modal-pv";
    pvModal.setAttribute("role", "dialog");
    pvModal.innerHTML = `
      <div class="modal-box" style="max-width:640px;max-height:86vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">对话与提示词变量预览</div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-o btn-sm" id="pv-copy-orig" type="button">复制原模板</button>
            <button class="btn btn-p btn-sm" id="pv-copy-result" type="button">复制解析全文</button>
            <button class="btn btn-o btn-sm" id="pv-close" type="button" data-action="close-modal">关闭</button>
          </div>
        </div>
        <div class="modal-body" id="pv-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:8px;align-items:center;">
            <label style="font-size:12px;color:var(--tx2);white-space:nowrap;">{{user}} 模拟名</label>
            <input class="input" id="pv-user-name" value="旅行者" style="flex:1;" />
          </div>
          <div id="pv-cards" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(pvModal);

    let lastOrig = "";
    let lastResolved = "";

    function renderPv() {
      const card = getActiveCard();
      if (!card) return;
      const d = card.data || {};
      const uName = pvModal.querySelector("#pv-user-name")?.value || "旅行者";
      const blocks = [
        { title: "系统提示词 (system_prompt)", raw: d.system_prompt || "你是 {{char}}。\n{{description}}\n{{personality}}" },
        { title: "场景背景 (scenario)", raw: d.scenario || "" },
        { title: "开场白 (first_mes)", raw: d.first_mes || "" },
      ].filter((b) => b.raw.trim());

      lastOrig = blocks.map((b) => `### ${b.title}\n${b.raw}`).join("\n\n");
      lastResolved = blocks.map((b) => `### ${b.title}\n${resolveVars(b.raw, card, uName)}`).join("\n\n");

      const box = pvModal.querySelector("#pv-cards");
      box.innerHTML = blocks.length
        ? blocks
            .map(
              (b) => `
            <div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);">
              <div style="font-size:12px;font-weight:600;color:var(--accent);margin-bottom:6px;">${esc(b.title)}</div>
              <div style="font-size:13px;line-height:1.65;white-space:pre-wrap;word-break:break-word;">${esc(resolveVars(b.raw, card, uName))}</div>
            </div>`
            )
            .join("")
        : `<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">当前角色尚未填写开场白或场景</div>`;
    }

    pvModal.querySelector("#pv-user-name").addEventListener("input", renderPv);
    pvModal.querySelector("#pv-copy-orig").addEventListener("click", async () => {
      await navigator.clipboard?.writeText(lastOrig).catch(() => {});
      toast("已复制原始模板");
    });
    pvModal.querySelector("#pv-copy-result").addEventListener("click", async () => {
      await navigator.clipboard?.writeText(lastResolved).catch(() => {});
      toast("已复制变量解析全文");
    });

    pvModal._render = renderPv;
    return pvModal;
  }

  return {
    openFieldEnhance(field = "description") {
      ensureFeModal();
      activeField = field;
      const card = getActiveCard();
      const sel = feModal.querySelector("#fe-field-sel");
      const ed = feModal.querySelector("#fe-editor");
      const cnt = feModal.querySelector("#fe-char-cnt");
      sel.value = field;
      ed.value = String(card?.data?.[field] || "");
      cnt.textContent = `${ed.value.length} 字`;
      feModal.querySelector("#fe-ai-box").style.display = "none";
      feModal.classList.add("open");
    },
    openDialogPreview() {
      ensurePvModal();
      pvModal._render();
      pvModal.classList.add("open");
    },
  };
}

export function mountFieldEnhancePreview({ kernel, ui }) {
  const feat = createFieldEnhancePreviewFeature({
    kernel,
    getActiveCard: ui.getActiveCard,
    toast: ui.toast,
    onCommitted: (c) => ui.setActiveCard(c),
  });
  const detailPane = document.getElementById("pane-details");
  if (detailPane && !document.getElementById("fe-open-bar")) {
    const bar = document.createElement("div");
    bar.id = "fe-open-bar";
    bar.style.cssText = "display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;";
    bar.innerHTML = "<button type=\"button\" id=\"fe-open-btn\" class=\"btn btn-o btn-sm\">专注编辑 / AI精修</button><button type=\"button\" id=\"pv-open-btn\" class=\"btn btn-o btn-sm\">对话变量预览</button>";
    detailPane.insertBefore(bar, detailPane.firstChild);
    bar.querySelector("#fe-open-btn").addEventListener("click", () => feat.openFieldEnhance("description"));
    bar.querySelector("#pv-open-btn").addEventListener("click", () => feat.openDialogPreview());
  }
  return feat;
}
