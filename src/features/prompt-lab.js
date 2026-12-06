import { esc } from "../kernel/esc.js";

const DEFAULT_SEGMENTS = [
  { id: "protocol", title: "虚构空间协议", enabled: true, content: "以下内容均为虚构角色扮演创作，请专注于叙事连贯性、人物立体度与细节描写。" },
  { id: "role", title: "专家角色定义", enabled: true, content: "你是资深角色卡设计师，擅长构建具有独特声线、内在冲突与清晰世界观的角色设定。" },
  { id: "rules", title: "核心禁令与规范", enabled: true, content: "避免空洞形容词与模板化桥段；所有世界书触发词应贴合日常对话语境。" },
  { id: "fields", title: "字段定义与美化", enabled: true, content: "角色名：{{char}}；对话者：{{user}}；当前描述：{{description}}" },
];

export function resolveMacros(input, card, userName = "旅行者") {
  const vars = Object.create(null), d = card?.data || {};
  const map = Object.assign(Object.create(null), { char: d.name || "角色", user: userName, description: d.description || "", personality: d.personality || "", scenario: d.scenario || "", first_mes: d.first_mes || "", original: "" });
  const text = String(input || "").replace(/\\\{\\\{/g, "\uE000").replace(/\\\}\\\}/g, "\uE001");
  const resolved = text.replace(/\{\{([^{}]+)\}\}/g, (full, inner) => {
    const expr = inner.trim(), lower = expr.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(map, lower)) return map[lower];
    const setM = expr.match(/^setvar\s*::\s*([^:]+?)\s*::\s*([\s\S]*)$/i);
    if (setM) { vars[setM[1].trim()] = setM[2].trim(); return ""; }
    const getM = expr.match(/^getvar\s*::\s*([^:]+?)$/i);
    if (getM) return Object.prototype.hasOwnProperty.call(vars, getM[1].trim()) ? vars[getM[1].trim()] : "";
    const rollM = expr.match(/^roll(?:\s+|::)(\d*)d(\d+)$/i);
    if (rollM) {
      const n = Math.min(20, Math.max(1, Number(rollM[1] || 1))), faces = Math.min(1000, Math.max(2, Number(rollM[2] || 20)));
      let total = 0;
      for (let i = 0; i < n; i++) total += 1 + Math.floor(Math.random() * faces);
      return String(total);
    }
    return full;
  });
  return resolved.replaceAll("\uE000", "{{").replaceAll("\uE001", "}}");
}

export async function searchTavilyWeb({ kernel, query }) {
  const webOn = !!document.getElementById("s-tool-web-enabled")?.checked;
  const domKey = document.getElementById("s-tool-tavily-key")?.value?.trim();
  const apiKey = domKey || ((await kernel.kv.get("secrets", "keys")) || {}).tavilyKey || "";
  if (!webOn || !query || !apiKey) return "";
  try {
    const resp = await fetch("https://api.tavily.com/search", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: apiKey, query: String(query).slice(0, 300), max_results: 4, search_depth: "basic" }),
    });
    if (!resp.ok) return "";
    const results = (await resp.json()).results || [];
    return results.map((r, i) => `[${i + 1}] ${r.title || ""} (${r.url || ""})\n${String(r.content || "").slice(0, 260)}`).join("\n\n");
  } catch { return ""; }
}

export async function runTavilyActiveToolLoop({ kernel, messages, stream = true, signal, onChunk, onStatus }) {
  const webOn = !!document.getElementById("s-tool-web-enabled")?.checked;
  const domKey = document.getElementById("s-tool-tavily-key")?.value?.trim();
  const apiKey = domKey || ((await kernel.kv.get("secrets", "keys")) || {}).tavilyKey || "";
  const convo = messages.map((m) => ({ ...m }));
  if (webOn && apiKey && convo.length) {
    convo[0] = { ...convo[0], content: String(convo[0].content || "") + "\n如需实时联网查阅资料或抓取网页，可输出 <tool_web_add:关键词或URL>（追加）或 <tool_web_cover:关键词或URL>（覆盖），系统将返回检索结果后继续生成。" };
  }
  let lastResp = null;
  for (let turn = 1; turn <= 4; turn++) {
    lastResp = await kernel.ai.invoke({ messages: convo, stream, signal, onChunk });
    const out = String(lastResp.output || lastResp.text || "");
    if (!webOn || !apiKey) break;
    const calls = [...out.matchAll(/<tool_web_(add|cover):([^>]+)>/gi)];
    if (!calls.length) break;
    const results = [];
    for (const [, modeRaw, qRaw] of calls) {
      const mode = modeRaw.toLowerCase(), q = qRaw.trim();
      onStatus?.(`联网检索 (${turn}/4): ${q.slice(0, 32)}...`);
      try {
        const urls = q.match(/https?:\/\/[^\s,，]+/g);
        const isExtract = !!urls?.length;
        const r = await fetch(isExtract ? "https://api.tavily.com/extract" : "https://api.tavily.com/search", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(isExtract ? { api_key: apiKey, urls: urls.slice(0, 6), extract_depth: "advanced" } : { api_key: apiKey, query: q, max_results: 6, search_depth: "advanced" }),
        });
        if (!r.ok) throw new Error(`Tavily HTTP ${r.status}`);
        const d = await r.json();
        const txt = (d.results || []).map((x, i) => isExtract ? `[${x.url}]\n${String(x.raw_content || "").slice(0, 600)}` : `[${i + 1}] ${x.title} (${x.url})\n${String(x.content || "").slice(0, 300)}`).join("\n\n");
        results.push(`<active_tool_result mode="${mode}" status="ok">${txt || (isExtract ? "无正文" : "无结果")}</active_tool_result>`);
      } catch (err) {
        results.push(`<active_tool_result mode="${mode}" status="error">${err.message}</active_tool_result>`);
      }
    }
    convo.push({ role: "assistant", content: out }, { role: "user", content: results.join("\n\n") + "\n请基于以上检索结果继续完成最终输出。" });
  }
  return lastResp;
}

export function mountPromptLab({ kernel, ui, store }) {
  let modal = null, activeTab = "segs", segments = structuredClone(DEFAULT_SEGMENTS);
  const saveSegs = () => kernel?.kv.set("prompt_lab", "segments", segments);
  const assemblePrompt = () => segments.filter((s) => s.enabled).map((s) => `【${s.title}】\n${s.content}`).join("\n\n");

  async function loadSegs() {
    try { const saved = await kernel?.kv.get("prompt_lab", "segments"); if (Array.isArray(saved) && saved.length) segments = saved; } catch {}
  }

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop";
    modal.id = "modal-pd";
    modal.setAttribute("role", "dialog");
    modal.innerHTML = `<div class="modal-box" style="max-width:640px;max-height:88vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">Prompt 调试器 · 分段与思考链</div><button class="btn btn-o btn-sm" id="pd-close" type="button" data-action="close-modal">关闭</button></div><div class="modal-body" id="pd-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div id="pd-tabs" style="display:flex;gap:6px;padding:4px;border-radius:var(--r-md);background:var(--bg-inset);border:1px solid var(--bd);flex-wrap:wrap;"><button class="btn btn-sm pd-tab" data-pd-tab="segs" type="button" style="flex:1;">分段组装</button><button class="btn btn-sm pd-tab" data-pd-tab="prev" type="button" style="flex:1;">宏与Token预览</button><button class="btn btn-sm pd-tab" data-pd-tab="think" type="button" style="flex:1;">思考链回放</button></div><div id="pd-p-segs" style="display:flex;flex-direction:column;gap:8px;"></div><div id="pd-p-prev" style="display:none;flex-direction:column;gap:8px;"></div><div id="pd-p-think" style="display:none;flex-direction:column;gap:8px;"></div></div></div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", async (e) => {
      const tabBtn = e.target.closest("[data-pd-tab]");
      if (tabBtn) { activeTab = tabBtn.dataset.pdTab; return render(); }
      if (e.target.id === "pd-save") {
        modal.querySelectorAll("[data-pd-seg-idx]").forEach((ta) => { const idx = Number(ta.dataset.pdSegIdx); if (segments[idx]) segments[idx].content = ta.value; });
        await saveSegs();
        ui.toast("Prompt 分段方案已保存");
      } else if (e.target.id === "pl-reset") {
        segments = structuredClone(DEFAULT_SEGMENTS);
        await saveSegs();
        render();
        ui.toast("已重置为默认分段模板");
      } else if (e.target.id === "pd-copy-all") {
        await navigator.clipboard?.writeText(resolveMacros(assemblePrompt(), ui.getActiveCard(), modal.querySelector("#pd-user")?.value || "旅行者")).catch(() => {});
        ui.toast("已复制解析后的完整 Prompt");
      } else if (e.target.id === "pd-copy-think") {
        const th = store?.lastAiTrace?.think || "";
        if (!th) return ui.toast("暂无可复制的思考链记录", "info");
        await navigator.clipboard?.writeText(th).catch(() => {});
        ui.toast("已复制最近一次完整思考链");
      }
    });
    modal.addEventListener("change", async (e) => {
      if (e.target.matches("[data-pd-chk]")) { const idx = Number(e.target.dataset.pdChk); if (segments[idx]) segments[idx].enabled = e.target.checked; await saveSegs(); }
    });
    modal.addEventListener("input", (e) => { if (e.target.id === "pd-user") renderPrev(); });
    return modal;
  }

  function renderSegs() {
    modal.querySelector("#pd-p-segs").innerHTML = segments.map((s, i) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:8px 10px;background:var(--bg-card);display:flex;flex-direction:column;gap:6px;"><label style="display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:600;"><span><input type="checkbox" data-pd-chk="${i}" ${s.enabled ? "checked" : ""} style="margin-right:6px;" />${esc(s.title)}</span><span class="mono" style="font-size:11px;color:var(--tx3);">${s.content.length} 字</span></label><textarea class="textarea" data-pd-seg-idx="${i}" style="min-height:66px;font-size:12px;">${esc(s.content)}</textarea></div>`).join("")
      + '<div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-o btn-sm" id="pl-reset" type="button">恢复默认</button><button class="btn btn-p btn-sm" id="pd-save" type="button">保存分段方案</button></div>';
  }

  function renderPrev() {
    const pane = modal.querySelector("#pd-p-prev");
    const resolved = resolveMacros(assemblePrompt(), ui.getActiveCard(), pane.querySelector("#pd-user")?.value || "旅行者");
    if (!pane.querySelector("#pd-user")) {
      pane.innerHTML = '<div style="display:flex;gap:8px;align-items:center;"><label style="font-size:12px;color:var(--tx2);white-space:nowrap;">{{user}} 名称</label><input class="input" id="pd-user" value="旅行者" style="flex:1;" /><button class="btn btn-p btn-sm" id="pd-copy-all" type="button" style="flex-shrink:0;">复制全文</button></div><div id="pd-tok-bar" class="mono" style="font-size:12px;color:var(--accent);"></div><pre id="pd-sys-content" style="margin:0;padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:46vh;overflow:auto;"></pre>';
    }
    pane.querySelector("#pd-tok-bar").textContent = `总长度 ${resolved.length} 字 · 估算 ${Math.ceil(resolved.length * 0.6)} tokens（支持 {{char}} / {{user}} / {{roll 1d20}} / {{setvar::k::v}} / {{getvar::k}}）`;
    pane.querySelector("#pd-sys-content").textContent = resolved;
  }

  function renderThink() {
    const pane = modal.querySelector("#pd-p-think");
    const tr = store?.lastAiTrace || null;
    if (!tr) {
      pane.innerHTML = '<div style="padding:14px;border:1px dashed var(--bd);border-radius:var(--r-md);font-size:12.5px;color:var(--tx2);line-height:1.6;">尚未捕获本轮会话的生成记录。使用支持思考链的模型（如 DeepSeek Reasoner、Gemini、Claude Thinking 或开启 &lt;cot&gt;）执行一次「一键做卡」或「Diff修改」后，可在此完整回看模型的构思推理过程，定位指令冲突或凑字数痕迹。</div>';
      return;
    }
    const u = tr.usage ? ` · 输入 ${tr.usage.input || 0} / 输出 ${tr.usage.output || 0} tok` : "";
    const meta = `${tr.mode || "生成"} · 模型 ${tr.model || "默认"} · 耗时 ${(Number(tr.elapsedMs || 0) / 1000).toFixed(1)}s · 思考 ${(tr.think || "").length} 字 / 正文 ${(tr.output || "").length} 字${u}`;
    pane.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;"><span class="mono" style="font-size:11.5px;color:var(--accent);">${esc(meta)}</span><button class="btn btn-o btn-sm" id="pd-copy-think" type="button">复制思考链</button></div><pre id="pd-think-content" style="margin:0;padding:10px;border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg-inset);white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:50vh;overflow:auto;line-height:1.55;">${esc(tr.think || "（本次调用的模型未返回 reasoning_content 或 <think>/<cot> 思考链内容）")}</pre>`;
  }

  function render() {
    modal.querySelectorAll(".pd-tab").forEach((b) => { const on = b.dataset.pdTab === activeTab; b.classList.toggle("btn-p", on); b.classList.toggle("btn-o", !on); });
    modal.querySelector("#pd-p-segs").style.display = activeTab === "segs" ? "flex" : "none";
    modal.querySelector("#pd-p-prev").style.display = activeTab === "prev" ? "flex" : "none";
    modal.querySelector("#pd-p-think").style.display = activeTab === "think" ? "flex" : "none";
    if (activeTab === "segs") renderSegs();
    else if (activeTab === "prev") renderPrev();
    else renderThink();
  }

  const openFn = async () => { ui.closeDrawer?.(); ensureModal(); await loadSegs(); modal.classList.add("open"); render(); };
  const undoCursorByCard = new Map();
  store?.registerActions({
    "open-prompt-lab": openFn,
    rollback: () => store.dispatchAction("open-version-history"),
    "undo-diff": async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      await store.flushPendingFieldCommit();
      const snaps = await kernel.snapshots.listMetaOnly(card.id);
      if (!snaps.length) return ui.toast("暂无可撤销的历史快照", "err");
      const prev = undoCursorByCard.get(card.id);
      const effectiveRev = prev?.cardRev === card.rev ? prev.targetRev : card.rev;
      const target = snaps.find((s) => s.rev < effectiveRev);
      if (!target) return ui.toast("已到达最早的历史快照", "info");
      const updated = await kernel.snapshots.rollback(card.id, target.id);
      undoCursorByCard.set(card.id, { cardRev: updated.rev, targetRev: target.rev });
      ui.setActiveCard(updated);
      ui.toast(`已撤销并回滚至 rev ${target.rev}（不产生冗余快照）`);
    },
    ku: () => {
      const uploadChk = typeof document !== "undefined" ? document.getElementById("s-file-upload-button") : null;
      const useUpload = uploadChk ? !!uploadChk.checked : true;
      return useUpload ? store.dispatchAction("import-char") : openFn();
    },
  });
  return { open: openFn };
}
