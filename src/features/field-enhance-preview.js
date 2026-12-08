import { esc } from "../kernel/esc.js";
import { effect } from "../runtime/signal.js";
import { buildFieldEnhanceSystemPrompt } from "../kernel/rphub-prompts.js";
import { diffText, compactDiffParts } from "../kernel/patch-engine.js";

const FIELD_META = [
  ["description", "角色描述"], ["personality", "性格设定"], ["scenario", "场景背景"],
  ["first_mes", "开场白"], ["mes_example", "对话示例"], ["system_prompt", "系统提示词"], ["creator_notes", "作者注释"],
];

export function renderInlineDiffHtml(beforeText = "", afterText = "") {
  const parts = compactDiffParts(diffText(String(beforeText ?? ""), String(afterText ?? "")));
  let added = 0, removed = 0;
  const html = parts.map((p) => {
    if (p.type === "del") { removed += p.text.length; return `<del>${esc(p.text)}</del>`; }
    if (p.type === "add") { added += p.text.length; return `<ins>${esc(p.text)}</ins>`; }
    if (p.type === "gap") return `<span style="color:var(--tx3);padding:0 4px;">${esc(p.text)}</span>`;
    return esc(p.text);
  }).join("");
  return { html, added, removed };
}

export function createFieldEnhancePreviewFeature({ kernel, getActiveCard, toast, onCommitted, store = null }) {
  let feModal = null, pvModal = null, activeField = "description", aiDraft = "", aiDiffMode = "diff";

  const getActiveGreetingIdx = () => Math.max(0, Number(store?.activeGreetingIdx?.peek?.() || 0));
  const readFieldValue = (card, field) => {
    if (field === "first_mes") {
      const gIdx = getActiveGreetingIdx();
      if (gIdx > 0) return String(card?.data?.alternate_greetings?.[gIdx - 1] ?? "");
    }
    return String(card?.data?.[field] ?? "");
  };
  const writeFieldValue = (nextData, field, val) => {
    if (field === "first_mes") {
      const gIdx = getActiveGreetingIdx();
      if (gIdx > 0) {
        const alts = Array.isArray(nextData.alternate_greetings) ? nextData.alternate_greetings.map((g) => String(g ?? "")) : [];
        while (alts.length < gIdx) alts.push("");
        alts[gIdx - 1] = val;
        nextData.alternate_greetings = alts;
        return;
      }
    }
    nextData[field] = val;
  };
  const getFieldLabel = (field) => {
    const base = FIELD_META.find(([k]) => k === field)?.[1] || field;
    if (field === "first_mes") {
      const gIdx = getActiveGreetingIdx();
      return gIdx > 0 ? `${base} (#${gIdx + 1} 分支)` : `${base} (#1 主开场)`;
    }
    return base;
  };

  function ensureFeModal() {
    if (feModal) return feModal;
    feModal = document.createElement("div");
    feModal.className = "modal-backdrop";
    feModal.id = "modal-fe";
    feModal.setAttribute("role", "dialog");
    feModal.innerHTML = `<div class="modal-box" style="max-width:680px;max-height:90vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title" id="fe-hd">专注编辑 · AI 字段精修</div><div style="display:flex;gap:6px;"><button class="btn btn-p btn-sm" id="fe-accept" type="button">保存修改</button><button class="btn btn-o btn-sm" id="fe-cancel" type="button" data-action="close-modal">关闭</button></div></div><div class="modal-body" id="fe-bd" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><select class="select" id="fe-field-sel" style="flex:1;min-width:140px;">${FIELD_META.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select><span id="fe-char-cnt" class="mono" style="font-size:12px;color:var(--tx3);">0 字</span></div><textarea class="textarea" id="fe-editor" style="min-height:220px;line-height:1.65;" placeholder="在此专注编辑该字段内容..."></textarea><div style="display:flex;gap:8px;"><input class="input" id="fe-custom-inst" placeholder="输入 AI 精修要求..." style="flex:1;min-width:0;" /><button class="btn btn-o btn-sm" id="fe-run-custom" type="button" style="flex-shrink:0;">执行精修</button></div><div id="fe-ai-box" style="display:none;flex-direction:column;gap:8px;border:1px solid var(--bd);border-radius:var(--r-md);padding:10px;background:var(--bg-inset);"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;"><div style="display:flex;align-items:center;gap:8px;"><strong style="font-size:12px;color:var(--accent);">AI 精修结果预览</strong><span id="fe-diff-stat" class="mono" style="font-size:11px;"></span></div><div style="display:flex;gap:4px;"><button class="btn btn-p btn-xs" id="fe-view-diff" type="button">红绿对比</button><button class="btn btn-o btn-xs" id="fe-view-raw" type="button">纯文本</button><button class="btn btn-p btn-xs" id="fe-apply-ai" type="button">填入编辑器</button></div></div><div id="fe-ai-diff" class="fe-diff-view"></div><pre id="fe-ai-out" style="display:none;margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:200px;overflow:auto;padding:8px 10px;border-radius:var(--r-sm);background:var(--bg-card);border:1px solid var(--bd);"></pre></div></div></div>`;
    document.body.appendChild(feModal);
    const ed = feModal.querySelector("#fe-editor"), sel = feModal.querySelector("#fe-field-sel"), cnt = feModal.querySelector("#fe-char-cnt");
    const diffEl = feModal.querySelector("#fe-ai-diff"), rawEl = feModal.querySelector("#fe-ai-out"), statEl = feModal.querySelector("#fe-diff-stat");
    const btnDiff = feModal.querySelector("#fe-view-diff"), btnRaw = feModal.querySelector("#fe-view-raw");
    const syncCnt = () => { cnt.textContent = `${ed.value.length} 字`; };
    const syncViewMode = () => {
      const showDiff = aiDiffMode === "diff";
      if (diffEl) diffEl.style.display = showDiff ? "block" : "none";
      if (rawEl) rawEl.style.display = showDiff ? "none" : "block";
      btnDiff?.classList.toggle("btn-p", showDiff); btnDiff?.classList.toggle("btn-o", !showDiff);
      btnRaw?.classList.toggle("btn-p", !showDiff); btnRaw?.classList.toggle("btn-o", showDiff);
    };
    btnDiff?.addEventListener("click", () => { aiDiffMode = "diff"; syncViewMode(); });
    btnRaw?.addEventListener("click", () => { aiDiffMode = "raw"; syncViewMode(); });
    ed.addEventListener("input", syncCnt);
    sel.addEventListener("change", () => {
      activeField = sel.value;
      ed.value = readFieldValue(getActiveCard(), activeField);
      if (feModal.querySelector("#fe-hd")) feModal.querySelector("#fe-hd").textContent = `专注编辑 · ${getFieldLabel(activeField)}`;
      syncCnt();
    });
    feModal.querySelector("#fe-run-custom").addEventListener("click", async () => {
      const inst = feModal.querySelector("#fe-custom-inst").value.trim(), curText = ed.value.trim();
      if (!inst) return toast("请输入精修要求", "err");
      if (!curText) return toast("当前字段内容为空", "err");
      const box = feModal.querySelector("#fe-ai-box");
      box.style.display = "flex";
      if (diffEl) diffEl.textContent = "正在调用 AI 精修...";
      if (rawEl) rawEl.textContent = "正在调用 AI 精修...";
      if (statEl) statEl.textContent = "";
      try {
        const resp = await kernel.ai.invoke({
          messages: [
            { role: "system", content: buildFieldEnhanceSystemPrompt({ cardName: getActiveCard()?.data?.name || "未命名", field: activeField }) },
            { role: "user", content: `要求：${inst}\n\n原文：\n${curText}` },
          ],
        });
        aiDraft = String(resp.output || resp.text || "").trim();
        rawEl.textContent = aiDraft || "(AI 返回为空)";
        const diffRes = renderInlineDiffHtml(curText, aiDraft);
        if (diffEl) diffEl.innerHTML = diffRes.html || esc(aiDraft || "(AI 返回为空)");
        if (statEl) statEl.innerHTML = `<span style="color:var(--ok);">+${diffRes.added}</span> <span style="color:var(--err);">-${diffRes.removed}</span>`;
        aiDiffMode = "diff";
        syncViewMode();
      } catch (err) {
        if (diffEl) diffEl.textContent = `精修失败：${err.message}`;
        if (rawEl) rawEl.textContent = `精修失败：${err.message}`;
      }
    });
    feModal.querySelector("#fe-apply-ai").addEventListener("click", () => { if (!aiDraft) return; ed.value = aiDraft; syncCnt(); toast("已将 AI 精修内容填入编辑器"); });
    feModal.querySelector("#fe-accept").addEventListener("click", async () => {
      const card = getActiveCard();
      if (!card) return;
      const next = structuredClone(card.data);
      writeFieldValue(next, activeField, ed.value);
      onCommitted?.(await kernel.cards.commit(card.id, card.rev, next, { reason: `field-edit:${activeField}` }));
      feModal.classList.remove("open");
      toast(`已保存「${getFieldLabel(activeField)}」`);
    });
    return feModal;
  }

  function resolveVars(template, card, userName = "旅行者") {
    const d = card?.data || {};
    const wiText = (d.worldInfo || []).filter((e) => e.enabled !== false && e.constant).map((e) => e.content || "").join("\n\n");
    return String(template || "")
      .replace(/\{\{char\}\}/gi, d.name || "角色").replace(/\{\{user\}\}/gi, userName)
      .replace(/\{\{description\}\}/gi, d.description || "").replace(/\{\{personality\}\}/gi, d.personality || "")
      .replace(/\{\{scenario\}\}/gi, d.scenario || "").replace(/\{\{first_mes\}\}/gi, d.first_mes || "").replace(/\{\{worldinfo\}\}/gi, wiText);
  }

  function ensurePvModal() {
    if (pvModal) return pvModal;
    pvModal = document.createElement("div");
    pvModal.className = "modal-backdrop";
    pvModal.id = "modal-pv";
    pvModal.setAttribute("role", "dialog");
    pvModal.innerHTML = `<div class="modal-box" style="max-width:640px;max-height:86vh;display:flex;flex-direction:column;"><div class="modal-header"><div class="modal-title">对话与提示词变量预览</div><div style="display:flex;gap:6px;"><button class="btn btn-o btn-sm" id="pv-copy-orig" type="button">复制原模板</button><button class="btn btn-p btn-sm" id="pv-copy-result" type="button">复制解析全文</button><button class="btn btn-o btn-sm" id="pv-close" type="button" data-action="close-modal">关闭</button></div></div><div class="modal-body" id="pv-body" style="display:flex;flex-direction:column;gap:10px;overflow-y:auto;"><div style="display:flex;gap:8px;align-items:center;"><label style="font-size:12px;color:var(--tx2);white-space:nowrap;">{{user}} 模拟名</label><input class="input" id="pv-user-name" value="旅行者" style="flex:1;" /></div><div id="pv-cards" style="display:flex;flex-direction:column;gap:8px;"></div></div></div>`;
    document.body.appendChild(pvModal);
    let lastOrig = "", lastResolved = "";
    const renderPv = () => {
      const card = getActiveCard();
      if (!card) return;
      const d = card.data || {}, uName = pvModal.querySelector("#pv-user-name")?.value || "旅行者";
      const blocks = [
        ["系统提示词 (system_prompt)", d.system_prompt || "你是 {{char}}。\n{{description}}\n{{personality}}"],
        ["场景背景 (scenario)", d.scenario || ""],
        ["开场白 (first_mes)", d.first_mes || ""],
      ].filter(([, r]) => r.trim());
      lastOrig = blocks.map(([t, r]) => `### ${t}\n${r}`).join("\n\n");
      lastResolved = blocks.map(([t, r]) => `### ${t}\n${resolveVars(r, card, uName)}`).join("\n\n");
      pvModal.querySelector("#pv-cards").innerHTML = blocks.length
        ? blocks.map(([t, r]) => `<div style="border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;background:var(--bg-card);"><div style="font-size:12px;font-weight:600;color:var(--accent);margin-bottom:6px;">${esc(t)}</div><div style="font-size:13px;line-height:1.65;white-space:pre-wrap;word-break:break-word;">${esc(resolveVars(r, card, uName))}</div></div>`).join("")
        : '<div style="padding:18px;text-align:center;color:var(--tx3);font-size:13px;">当前角色尚未填写开场白或场景</div>';
    };
    pvModal.querySelector("#pv-user-name").addEventListener("input", renderPv);
    pvModal.querySelector("#pv-copy-orig").addEventListener("click", async () => { await navigator.clipboard?.writeText(lastOrig).catch(() => {}); toast("已复制原始模板"); });
    pvModal.querySelector("#pv-copy-result").addEventListener("click", async () => { await navigator.clipboard?.writeText(lastResolved).catch(() => {}); toast("已复制变量解析全文"); });
    pvModal._render = renderPv;
    return pvModal;
  }

  return {
    openFieldEnhance(field = "description") {
      ensureFeModal();
      activeField = field;
      const ed = feModal.querySelector("#fe-editor");
      feModal.querySelector("#fe-field-sel").value = field;
      if (feModal.querySelector("#fe-hd")) feModal.querySelector("#fe-hd").textContent = `专注编辑 · ${getFieldLabel(field)}`;
      ed.value = readFieldValue(getActiveCard(), field);
      feModal.querySelector("#fe-char-cnt").textContent = `${ed.value.length} 字`;
      feModal.querySelector("#fe-ai-box").style.display = "none";
      feModal.classList.add("open");
    },
    openDialogPreview() { ensurePvModal(); pvModal._render(); pvModal.classList.add("open"); },
  };
}

export function mountFieldEnhancePreview({ kernel, ui, store }) {
  const feat = createFieldEnhancePreviewFeature({
    kernel,
    getActiveCard: ui.getActiveCard,
    toast: ui.toast,
    onCommitted: (c) => ui.setActiveCard(c),
    store,
  });

  function renderCardTagsAndExtras(card) {
    if (!card) return;
    const wrap = document.getElementById("c-tags-wrap"), inp = document.getElementById("c-tags-input");
    if (wrap && inp) {
      wrap.querySelectorAll(".tag-chip-v2").forEach((n) => n.remove());
      for (const tag of Array.isArray(card.data?.tags) ? card.data.tags : []) {
        const chip = document.createElement("span");
        chip.className = "tag-chip-v2";
        chip.style.cssText = "display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:99px;background:var(--bg-inset);border:1px solid var(--bd);font-size:12px;color:var(--tx);";
        chip.innerHTML = `<span>${esc(tag)}</span><button type="button" data-action="remove-tag" data-tag="${esc(tag)}" style="background:none;border:none;color:var(--tx3);cursor:pointer;font-size:13px;line-height:1;padding:0 2px;">×</button>`;
        wrap.insertBefore(chip, inp);
      }
    }
    const talkEl = document.getElementById("c-talkativeness"), tv = String(card.data?.talkativeness ?? "0.5");
    if (talkEl && document.activeElement !== talkEl) talkEl.value = tv;
    const talkValEl = document.getElementById("c-talk-val");
    if (talkValEl) talkValEl.textContent = tv;
    const favEl = document.getElementById("c-fav");
    if (favEl) favEl.checked = !!card.data?.fav;
  }

  if (store?.activeCard) {
    effect(() => renderCardTagsAndExtras(store.activeCard()));
  }

  const tagsInput = document.getElementById("c-tags-input");
  tagsInput?.addEventListener("keydown", async (e) => {
    if (!["Enter", ",", "，"].includes(e.key)) return;
    e.preventDefault();
    const raw = tagsInput.value.replace(/[,，]/g, "").trim(), card = ui.getActiveCard();
    if (!raw || !card) return;
    const list = Array.isArray(card.data?.tags) ? card.data.tags : [];
    tagsInput.value = "";
    if (!list.includes(raw) && store) {
      await store.mutateActiveCard([{ type: "field", field: "tags", value: [...list, raw] }], { reason: "tag-add", skipSnapshot: true });
    }
  });

  const talkEl = document.getElementById("c-talkativeness");
  if (talkEl) {
    talkEl.addEventListener("input", () => {
      const lbl = document.getElementById("c-talk-val");
      if (lbl) lbl.textContent = talkEl.value;
    });
    talkEl.addEventListener("change", () => {
      store?.mutateActiveCard([{ type: "field", field: "talkativeness", value: String(talkEl.value) }], { reason: "field-talkativeness", skipSnapshot: true });
    });
  }
  const favEl = document.getElementById("c-fav");
  favEl?.addEventListener("change", () => {
    store?.mutateActiveCard([{ type: "field", field: "fav", value: !!favEl.checked }], { reason: "field-fav", skipSnapshot: true });
  });

  store?.registerActions({
    "open-field-enhance": () => feat.openFieldEnhance("description"),
    "open-dialog-preview": () => feat.openDialogPreview(),
    "remove-tag": async (btn) => {
      const card = ui.getActiveCard(), tag = btn?.dataset?.tag;
      if (!card || !tag || !store) return;
      const nextTags = (Array.isArray(card.data?.tags) ? card.data.tags : []).filter((t) => t !== tag);
      await store.mutateActiveCard([{ type: "field", field: "tags", value: nextTags }], { reason: "tag-remove", skipSnapshot: true });
    },
  });

  return { ...feat, renderTags: renderCardTagsAndExtras };
}
