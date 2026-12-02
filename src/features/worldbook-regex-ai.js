import { esc } from "../kernel/esc.js";
import { extractBalancedJson } from "../kernel/patch-engine.js";
import { buildWorldbookSplitSystemPrompt, buildRegexGenSystemPrompt } from "../kernel/rphub-prompts.js";

function downloadWiRxJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseJsonArray(raw) {
  const cleaned = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const bal = extractBalancedJson(cleaned);
    if (bal.ok) parsed = bal.value;
    else {
      const start = cleaned.indexOf("[");
      const end = cleaned.lastIndexOf("]");
      if (start === -1 || end === -1) throw new Error("AI 返回中未找到 JSON 数组");
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    }
  }
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr.filter((x) => x && typeof x === "object");
}

export function createWorldbookRegexAiFeature({ kernel, getActiveCard, toast, onCommitted }) {
  let ws2Modal = null;
  let rgModal = null;
  let splitEntries = [];
  let genRegexes = [];

  function ensureWs2Modal() {
    if (ws2Modal) return ws2Modal;
    ws2Modal = document.createElement("div");
    ws2Modal.className = "modal-backdrop";
    ws2Modal.id = "modal-ws2";
    ws2Modal.setAttribute("role", "dialog");
    ws2Modal.innerHTML = `
      <div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">世界书拆分器 · AI 结构化拆条</div>
          <button class="btn btn-o btn-sm" id="ws2-close" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" id="ws2-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <span style="font-size:12px;color:var(--tx3);">快速载入：</span>
            <button class="btn btn-o btn-xs" type="button" data-ws2-src="description">从角色描述</button>
            <button class="btn btn-o btn-xs" type="button" data-ws2-src="scenario">从场景背景</button>
            <button class="btn btn-o btn-xs" type="button" data-ws2-src="all">描述+场景合并</button>
          </div>
          <textarea class="textarea" id="ws2-input" style="min-height:110px;" placeholder="粘贴大段世界观或设定文本，AI 将自动拆分为多个带关键词的结构化世界书条目..."></textarea>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-p btn-sm" id="ws2-run" type="button">AI 开始拆分</button>
            <button class="btn btn-o btn-sm" id="ws2-sa" type="button">全选</button>
            <button class="btn btn-o btn-sm" id="ws2-sn" type="button">全不选</button>
            <button class="btn btn-o btn-sm" id="ws2-add" type="button">追加选中</button>
            <button class="btn btn-o btn-sm" id="ws2-over" type="button">覆盖世界书</button>
            <button class="btn btn-o btn-sm" id="ws2-exp" type="button">导出 JSON</button>
          </div>
          <div id="ws2-list" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>
      </div>
    `;
    document.body.appendChild(ws2Modal);

    function renderSplitList() {
      const box = ws2Modal.querySelector("#ws2-list");
      if (!splitEntries.length) {
        box.innerHTML = `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">拆分结果将显示在这里</div>`;
        return;
      }
      box.innerHTML = splitEntries
        .map(
          (e, i) => `
          <label style="display:flex;gap:8px;align-items:flex-start;border:1px solid var(--bd);border-radius:var(--r-md);padding:9px 10px;background:var(--bg-card);cursor:pointer;">
            <input type="checkbox" data-ws2-chk="${i}" checked style="margin-top:3px;" />
            <div style="flex:1;min-width:0;">
              <div style="display:flex;justify-content:space-between;gap:8px;">
                <strong style="font-size:13px;">${esc(e.comment || `条目 ${i + 1}`)}</strong>
                <span style="font-size:11px;color:var(--accent);">${e.constant ? "常驻" : esc((e.keys || []).join(", "))}</span>
              </div>
              <div style="font-size:12px;color:var(--tx2);margin-top:4px;white-space:pre-wrap;">${esc(e.content || "")}</div>
            </div>
          </label>`
        )
        .join("");
    }

    function getSelected() {
      return [...ws2Modal.querySelectorAll("input[data-ws2-chk]:checked")].map((el) => splitEntries[Number(el.dataset.ws2Chk)]).filter(Boolean);
    }

    ws2Modal.addEventListener("click", (e) => {
      const srcBtn = e.target.closest("[data-ws2-src]");
      if (srcBtn) {
        const card = getActiveCard();
        const d = card?.data || {};
        const mode = srcBtn.dataset.ws2Src;
        const txt = mode === "all" ? `${d.description || ""}\n\n${d.scenario || ""}`.trim() : String(d[mode] || "");
        ws2Modal.querySelector("#ws2-input").value = txt;
      }
    });

    ws2Modal.querySelector("#ws2-sa").addEventListener("click", () => {
      ws2Modal.querySelectorAll("input[data-ws2-chk]").forEach((c) => { c.checked = true; });
    });
    ws2Modal.querySelector("#ws2-sn").addEventListener("click", () => {
      ws2Modal.querySelectorAll("input[data-ws2-chk]").forEach((c) => { c.checked = false; });
    });

    ws2Modal.querySelector("#ws2-run").addEventListener("click", async () => {
      const text = ws2Modal.querySelector("#ws2-input").value.trim();
      if (!text) return toast("请先输入要拆分的设定文本", "err");
      const box = ws2Modal.querySelector("#ws2-list");
      box.innerHTML = `<div style="padding:14px;text-align:center;color:var(--tx3);font-size:12px;">正在调用 AI 拆分世界书...</div>`;
      try {
        const resp = await kernel.ai.invoke({
          stream: false,
          messages: [
            { role: "system", content: buildWorldbookSplitSystemPrompt() },
            { role: "user", content: text },
          ],
        });
        const arr = parseJsonArray(resp.output || resp.text || "");
        splitEntries = arr.map((x, idx) => ({
          comment: String(x.comment || `拆分条目 ${idx + 1}`),
          keys: Array.isArray(x.keys) ? x.keys.map(String) : [],
          content: String(x.content || ""),
          constant: !!x.constant,
          enabled: x.enabled !== false,
          position: Number.isFinite(Number(x.position)) ? Number(x.position) : 1,
          order: Number.isFinite(Number(x.order)) ? Number(x.order) : (idx + 1) * 10,
          probability: Number(x.probability ?? 100),
          useProbability: true,
        }));
        renderSplitList();
        toast(`已拆分为 ${splitEntries.length} 条世界书`);
      } catch (err) {
        box.innerHTML = `<div style="padding:14px;color:var(--err);font-size:12px;">拆分失败：${esc(err.message)}</div>`;
      }
    });

    async function applyEntries(replace) {
      const card = getActiveCard();
      const picked = getSelected();
      if (!card || !picked.length) return toast("请先勾选要写入的条目", "err");
      const next = structuredClone(card.data);
      next.worldInfo = replace ? structuredClone(picked) : [...(next.worldInfo || []), ...structuredClone(picked)];
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "ai-worldbook-split" }); if (onCommitted) onCommitted(updated);
      toast(`${replace ? "已覆盖" : "已追加"} ${picked.length} 条世界书`);
      ws2Modal.classList.remove("open");
    }

    ws2Modal.querySelector("#ws2-add").addEventListener("click", () => applyEntries(false));
    ws2Modal.querySelector("#ws2-over").addEventListener("click", () => applyEntries(true));
    ws2Modal.querySelector("#ws2-exp").addEventListener("click", () => {
      const picked = getSelected();
      if (!picked.length) return toast("暂无可导出的条目", "err");
      downloadWiRxJson("worldbook-split.json", picked);
    });

    renderSplitList();
    return ws2Modal;
  }

  function ensureRgModal() {
    if (rgModal) return rgModal;
    rgModal = document.createElement("div");
    rgModal.className = "modal-backdrop";
    rgModal.id = "modal-rg";
    rgModal.setAttribute("role", "dialog");
    rgModal.innerHTML = `
      <div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <div class="modal-title">AI 正则生成器 · 沙盒预览</div>
          <button class="btn btn-o btn-sm" id="rg-close" type="button" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-body" id="rg-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;">
          <textarea class="textarea" id="rg-req" style="min-height:80px;" placeholder="描述你需要的正则效果（如：将 [状态栏:...] 渲染为卡片样式，或移除思考标签）..."></textarea>
          <input class="input" id="rg-sample" placeholder="预览测试文本（可选）" value="[状态栏: 生命 100 | 心情 愉悦] 你好！" />
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-p btn-sm" id="rg-run" type="button">AI 生成正则</button>
            <button class="btn btn-o btn-sm" id="rg-sa" type="button">全选</button>
            <button class="btn btn-o btn-sm" id="rg-sn" type="button">全不选</button>
            <button class="btn btn-o btn-sm" id="rg-add" type="button">追加选中</button>
            <button class="btn btn-o btn-sm" id="rg-over" type="button">覆盖正则</button>
            <button class="btn btn-o btn-sm" id="rg-exp" type="button">导出 JSON</button>
          </div>
          <div id="rg-list" style="display:flex;flex-direction:column;gap:8px;"></div>
          <iframe id="rg-pv-frame" sandbox="" style="width:100%;height:110px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-card);"></iframe>
        </div>
      </div>
    `;
    document.body.appendChild(rgModal);

    function updatePreview() {
      const sample = rgModal.querySelector("#rg-sample")?.value || "";
      let html = sample;
      for (const r of getSelected()) {
        try {
          const m = String(r.findRegex || "").match(/^\/([\s\S]*)\/([gimsuy]*)$/);
          const re = m ? new RegExp(m[1], m[2] || "g") : new RegExp(String(r.findRegex || ""), "g");
          html = html.replace(re, String(r.replaceString || ""));
        } catch {}
      }
      const frame = rgModal.querySelector("#rg-pv-frame");
      if (frame) frame.srcdoc = `<!doctype html><html><body style="font-family:system-ui,sans-serif;font-size:13px;padding:10px;margin:0;color:#222;">${html}</body></html>`;
    }

    function renderList() {
      const box = rgModal.querySelector("#rg-list");
      if (!genRegexes.length) {
        box.innerHTML = `<div style="padding:12px;text-align:center;color:var(--tx3);font-size:12px;">生成的正则脚本将显示在这里</div>`;
        updatePreview();
        return;
      }
      box.innerHTML = genRegexes
        .map(
          (r, i) => `
          <label style="display:flex;gap:8px;align-items:flex-start;border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);cursor:pointer;">
            <input type="checkbox" data-rg-chk="${i}" checked style="margin-top:3px;" />
            <div style="flex:1;min-width:0;">
              <strong style="font-size:13px;">${esc(r.scriptName || `正则 ${i + 1}`)}</strong>
              <div class="mono" style="font-size:11px;color:var(--accent);word-break:break-all;margin-top:2px;">${esc(r.findRegex)}</div>
              <div class="mono" style="font-size:11px;color:var(--tx2);word-break:break-all;margin-top:2px;">→ ${esc(r.replaceString)}</div>
            </div>
          </label>`
        )
        .join("");
      updatePreview();
    }

    function getSelected() {
      return [...rgModal.querySelectorAll("input[data-rg-chk]:checked")].map((el) => genRegexes[Number(el.dataset.rgChk)]).filter(Boolean);
    }

    rgModal.addEventListener("change", (e) => {
      if (e.target.matches("input[data-rg-chk]") || e.target.id === "rg-sample") updatePreview();
    });
    rgModal.querySelector("#rg-sample").addEventListener("input", updatePreview);
    rgModal.querySelector("#rg-sa").addEventListener("click", () => { rgModal.querySelectorAll("input[data-rg-chk]").forEach((c) => { c.checked = true; }); updatePreview(); });
    rgModal.querySelector("#rg-sn").addEventListener("click", () => { rgModal.querySelectorAll("input[data-rg-chk]").forEach((c) => { c.checked = false; }); updatePreview(); });

    rgModal.querySelector("#rg-run").addEventListener("click", async () => {
      const req = rgModal.querySelector("#rg-req").value.trim();
      if (!req) return toast("请输入正则生成需求", "err");
      const box = rgModal.querySelector("#rg-list");
      box.innerHTML = `<div style="padding:12px;text-align:center;color:var(--tx3);font-size:12px;">正在调用 AI 生成正则...</div>`;
      try {
        const resp = await kernel.ai.invoke({
          stream: false,
          messages: [
            { role: "system", content: buildRegexGenSystemPrompt() },
            { role: "user", content: req },
          ],
        });
        const arr = parseJsonArray(resp.output || resp.text || "");
        genRegexes = arr.map((x, idx) => ({
          id: `rx_${Date.now()}_${idx}`,
          scriptName: String(x.scriptName || `AI 正则 ${idx + 1}`),
          findRegex: String(x.findRegex || ""),
          replaceString: String(x.replaceString || ""),
          placement: Array.isArray(x.placement) ? x.placement : [2],
          disabled: !!x.disabled,
          markdownOnly: x.markdownOnly !== false,
          promptOnly: !!x.promptOnly,
        }));
        renderList();
        toast(`已生成 ${genRegexes.length} 条正则脚本`);
      } catch (err) {
        box.innerHTML = `<div style="padding:12px;color:var(--err);font-size:12px;">生成失败：${esc(err.message)}</div>`;
      }
    });

    async function applyRegex(replace) {
      const card = getActiveCard();
      const picked = getSelected();
      if (!card || !picked.length) return toast("请先勾选要写入的正则", "err");
      const next = structuredClone(card.data);
      next.regexScripts = replace ? structuredClone(picked) : [...(next.regexScripts || []), ...structuredClone(picked)];
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "ai-regex-gen" }); if (onCommitted) onCommitted(updated);
      toast(`${replace ? "已覆盖" : "已追加"} ${picked.length} 条正则脚本`);
      rgModal.classList.remove("open");
    }

    rgModal.querySelector("#rg-add").addEventListener("click", () => applyRegex(false));
    rgModal.querySelector("#rg-over").addEventListener("click", () => applyRegex(true));
    rgModal.querySelector("#rg-exp").addEventListener("click", () => {
      const picked = getSelected();
      if (!picked.length) return toast("暂无可导出的正则", "err");
      downloadWiRxJson("regex-generated.json", picked);
    });

    renderList();
    return rgModal;
  }

  return {
    openWorldbookSplitter() {
      ensureWs2Modal();
      ws2Modal.classList.add("open");
    },
    openRegexGenerator() {
      ensureRgModal();
      rgModal.classList.add("open");
    },
  };
}

export function mountWorldbookRegexAi({ kernel, ui }) {
  const feat = createWorldbookRegexAiFeature({
    kernel,
    getActiveCard: ui.getActiveCard,
    toast: ui.toast,
    onCommitted: (c) => ui.setActiveCard(c),
  });
  const wiBtnAnchor = document.getElementById("wi-filter-dd");
  if (wiBtnAnchor && !document.getElementById("ws2-open")) {
    const b = document.createElement("button");
    b.type = "button";
    b.id = "ws2-open";
    b.className = "btn btn-o btn-sm";
    b.textContent = "AI拆分";
    b.addEventListener("click", () => feat.openWorldbookSplitter());
    wiBtnAnchor.parentNode.insertBefore(b, wiBtnAnchor.nextSibling);
  }
  const rxAddBtn = document.getElementById("rx-filter-dd");
  if (rxAddBtn && !document.getElementById("rg-open")) {
    const b = document.createElement("button");
    b.type = "button";
    b.id = "rg-open";
    b.className = "btn btn-o btn-sm";
    b.textContent = "AI正则";
    b.addEventListener("click", () => feat.openRegexGenerator());
    rxAddBtn.parentNode.insertBefore(b, rxAddBtn);
  }
  return feat;
}
