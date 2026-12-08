import {
  PROFILE_FIELDS, PROMPT_FIELDS, ALL_TEXT_FIELDS,
  AGENTS_MAX_CHARS, AGENTS_WARN_CHARS,
  uid, esc, ellipsize, fmtTime, fieldLabel, posLabel,
  pruneForLlm, renderMarkdown, IncrementalMarkdownStream,
  myersLineDiff, summarizeDiffFields,
} from "./primitives.js";
import { SESS_IDX_KEY, SESS_ACT_KEY } from "./store.js";
import { createProductionIdealCore } from "./core.js";
import { BUILTIN_PI_SKILLS } from "./builtin-skills.js";
import { RPHUB_PLAYTEST_PRESET_META } from "./rphub-playtest.js";

const globalScope = typeof window !== "undefined" ? window : globalThis;

// ============================================================================
// LAYER 5: FLAT DEPTH-1 MOBILE WORKBENCH UI (CWPluginHost)
// ============================================================================
if (!globalScope.CWPluginHost) {
  if (typeof module !== "undefined" && module.exports) {
    // Allow CommonJS unit-test inspection without a live browser CWPluginHost
  } else {
    throw new Error("CWPluginHost not found");
  }
}

globalScope.CWPluginHost?.register("pi-harness", function activatePiAgentV41(ctx) {
  const SLASH_COMMANDS = [
    { cmd: "new", run: "/new", desc: "开启全新独立会话" },
    { cmd: "model", insert: "/model ", desc: "查看或切换模型与能力参数" },
    { cmd: "mode", insert: "/mode ", desc: "切换协作策略（auto-edit / suggest / plan）" },
    { cmd: "review", run: "/review", desc: "打开暂存 Diff 审阅弹窗" },
    { cmd: "tree", run: "/tree", desc: "查看当前会话分支树" },
    { cmd: "fork", insert: "/fork ", desc: "从当前节点分叉新分支" },
    { cmd: "compact", run: "/compact", desc: "压缩历史上下文（保留不变量）" },
    { cmd: "plan", run: "/plan", desc: "查看或清空当前执行计划" },
    { cmd: "undo", run: "/undo", desc: "回退最近一次人工直接编辑" },
    { cmd: "rollback", run: "/rollback", desc: "回滚到最近一次 AI 写入前快照" },
    { cmd: "card", view: "card", desc: "切换至角色卡视图" },
    { cmd: "play", view: "play", desc: "切换至 RP-Hub 试聊联调台" },
    { cmd: "context", run: "/context", desc: "打开上下文与 AGENTS.md 弹窗" },
    { cmd: "form", run: "/form", desc: "切回传统表单工坊" },
  ];
  const getFilteredSlashCommands = (raw) => {
    const s = String(raw || "");
    if (!s.startsWith("/")) return [];
    const q = s.slice(1).split(/\s+/)[0].toLowerCase();
    return q ? SLASH_COMMANDS.filter((c) => c.cmd.includes(q) || c.desc.toLowerCase().includes(q)) : SLASH_COMMANDS;
  };

  const refs = {}, mdStream = new IncrementalMarkdownStream();
  let rafStreamHandle = null, pendingStreamData = null;

  async function probeDomRender(trace, vw, captureScreenshot, shotRing, maxSlots) {
    let domProbe = null, screenshot = null;
    if (typeof document === "undefined" || !document.body) return { domProbe, screenshot };
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-same-origin");
    iframe.style.cssText = `position:fixed;left:-99999px;top:0;width:${vw}px;height:800px;border:0;visibility:hidden;pointer-events:none;`;
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 600);
        iframe.onload = () => { clearTimeout(timer); resolve(); };
        iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>*{box-sizing:border-box}html,body{margin:0;padding:10px;width:${vw}px;background:#141418;color:#ececf2;font:14px/1.6 system-ui,-apple-system,sans-serif;overflow-x:auto;word-break:break-word;}</style></head><body><div id="cw-probe-root">${trace.renderedHtml || ""}</div></body></html>`;
        document.body.appendChild(iframe);
      });
      const idoc = iframe.contentDocument, root = idoc?.getElementById("cw-probe-root");
      if (idoc && root) {
        const clientWidth = idoc.documentElement.clientWidth || vw, scrollWidth = Math.max(idoc.documentElement.scrollWidth || 0, root.scrollWidth || 0), scrollHeight = Math.max(root.scrollHeight || 0, idoc.body.scrollHeight || 0), els = [...root.querySelectorAll("*")];
        let zeroSizedElements = 0, brokenImages = 0;
        for (const el of els) {
          const tag = el.tagName.toLowerCase();
          if (/^(style|br|wbr|hr)$/.test(tag)) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0 && (el.textContent || "").trim().length > 0) zeroSizedElements++;
          if (tag === "img" && (!el.complete || el.naturalWidth === 0)) brokenImages++;
        }
        const visibleTextLen = (root.innerText || root.textContent || "").trim().length;
        domProbe = { viewportWidth: vw, clientWidth, scrollWidth, scrollHeight, overflowX: scrollWidth > clientWidth + 1, overflowPx: Math.max(0, Math.round(scrollWidth - clientWidth)), zeroSizedElements, brokenImages, visibleTextLen, emptyRender: trace.inputLen > 0 && visibleTextLen === 0 && els.length === 0 };
        if (captureScreenshot) {
          const capH = Math.max(120, Math.min(1600, scrollHeight + 24));
          try {
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${capH}"><foreignObject width="100%" height="100%">${new XMLSerializer().serializeToString(idoc.documentElement)}</foreignObject></svg>`;
            const dataUrl = await new Promise((res, rej) => {
              const img = new Image(), t = setTimeout(() => rej(new Error("SCREENSHOT_TIMEOUT")), 1200);
              img.onload = () => { clearTimeout(t); try { const cv = document.createElement("canvas"); cv.width = vw; cv.height = capH; const c2 = cv.getContext("2d"); c2.fillStyle = "#141418"; c2.fillRect(0, 0, vw, capH); c2.drawImage(img, 0, 0); res(cv.toDataURL("image/webp", 0.78)); } catch (e) { rej(e); } };
              img.onerror = () => { clearTimeout(t); rej(new Error("SVG_FOREIGN_OBJECT_FAILED")); };
              img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
            });
            const shotId = uid("shot");
            shotRing.push({ id: shotId, ts: Date.now(), width: vw, height: capH, dataUrl });
            while (shotRing.length > maxSlots) shotRing.shift();
            screenshot = { ok: true, id: shotId, width: vw, height: capH, storedCount: shotRing.length, maxSlots, approxBytes: dataUrl.length };
          } catch (shotErr) { screenshot = { ok: false, error: String(shotErr?.message || shotErr), maxSlots, storedCount: shotRing.length }; }
        }
      }
    } finally { iframe.remove(); }
    return { domProbe, screenshot };
  }

  function flushStreamFrame() {
    rafStreamHandle = null;
    if (!pendingStreamData) return;
    const { think = "", output = "", step = 1, label = "" } = pendingStreamData;
    pendingStreamData = null;
    const scroll = refs.container?.querySelector("#pi2-chat-scroll");
    if (!scroll) return;
    updateStatusOnly(label);
    const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
    let box = scroll.querySelector("#pi2-stream-card");
    if (!box) {
      mdStream.reset();
      scroll.insertAdjacentHTML("beforeend", `<div class="pi2-card" id="pi2-stream-card" style="border-color:var(--accent);"><div class="pi2-meta"><span><span class="pi2-tag">PI</span>第 ${step} 步生成中…</span></div><details class="pi2-think" id="pi2-stream-think" style="display:none;"${state.showThinking ? " open" : ""}><summary id="pi2-stream-think-sum">思考过程</summary><div id="pi2-stream-think-body" style="margin-top:4px;white-space:pre-wrap;"></div></details><div id="pi2-stream-committed" class="pi2-md"></div><div id="pi2-stream-active" class="pi2-md"></div></div>`);
      box = scroll.querySelector("#pi2-stream-card");
    }
    const tWrap = box.querySelector("#pi2-stream-think"), tSum = box.querySelector("#pi2-stream-think-sum"), tBody = box.querySelector("#pi2-stream-think-body");
    if (tWrap && tBody && think) { tWrap.style.display = ""; if (tSum) tSum.textContent = `思考过程 (${think.length} 字)`; tBody.textContent = think; }
    const { newlyCommitted, activeHtml } = mdStream.update(output || "");
    const comEl = box.querySelector("#pi2-stream-committed"), actEl = box.querySelector("#pi2-stream-active");
    if (comEl && newlyCommitted.length) comEl.insertAdjacentHTML("beforeend", newlyCommitted.join(""));
    if (actEl) actEl.innerHTML = activeHtml || (newlyCommitted.length || think ? "" : "…");
    if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
  }

  const core = createProductionIdealCore(ctx, {
    probeDomRender,
    onStreamChunk(data) {
      pendingStreamData = data;
      if (!rafStreamHandle) rafStreamHandle = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flushStreamFrame) : setTimeout(flushStreamFrame, 16);
    },
    onNodesPatched(updatedNodes, sysNode) {
      for (const n of updatedNodes || []) upsertChatNodeIncremental(n);
      if (sysNode) upsertChatNodeIncremental(sysNode);
      updateChatChrome();
      if (state.mobileTab === "play") renderHudFeedOnly();
    },
    onPlaytestUpdate() {
      if (state.mobileTab === "play" || state.deskRightTab === "play") renderPlaytestAreaOnly();
    },
  });
  const { state, store, tokenTracker, tools, playtest, ensureStableUid, findEntryIndex, buildSystemPrompt, computeBranchCacheStats, getCardStaged, setCardStaged, getCardDeltas, isVisionActive, formatAskAnswers, clearPendingAsk, togglePlanStep, clearPlanSteps } = core;

  const getCurrentBranchLabel = (path) => { for (let i = path.length - 1; i >= 0; i--) if (path[i].label && path[i].role !== "compact" && path[i].label !== "compact") return path[i].label; return "main"; };
  const computeContextBreakdown = () => tokenTracker.compute(buildSystemPrompt(), state.card, store.getActivePath(), state.contextWindow, core.getContextMessagesFromPath);

  const fnvSkillHash = (str = "") => {
    let h = 0x811c9dc5;
    const s = String(str);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
  };

  async function ensureBuiltinSkillsSeeded({ forceReset = false } = {}) {
    if (!ctx.skills?.list || !ctx.skills?.upsert) return 0;
    const seededMeta = await ctx.kv.get("builtin_skills_seeded_v1").catch(() => null);
    const existing = await ctx.skills.list().catch(() => []);
    const byName = new Map(existing.map((s) => [String(s?.name || "").trim().toLowerCase(), s]));
    const prevHashes = (seededMeta && typeof seededMeta === "object" && seededMeta.hashes) ? seededMeta.hashes : null;
    const prevSeededSet = new Set(
      Array.isArray(seededMeta?.seededNames)
        ? seededMeta.seededNames
        : (seededMeta ? BUILTIN_PI_SKILLS.map((s) => s.name.toLowerCase()) : [])
    );
    const nextHashes = { ...(prevHashes || {}) };
    const nextSeeded = new Set(prevSeededSet);
    let written = 0;

    for (const sk of BUILTIN_PI_SKILLS) {
      const key = sk.name.toLowerCase();
      const targetHash = fnvSkillHash(sk.content);
      const curMeta = byName.get(key);

      if (forceReset) {
        await ctx.skills.upsert({
          name: sk.name,
          description: sk.description,
          stages: sk.stages || ["all"],
          enabled: true,
          content: sk.content,
        });
        nextHashes[key] = targetHash;
        nextSeeded.add(key);
        written++;
        continue;
      }

      if (!curMeta) {
        // Respect user deletions: only seed if this built-in skill was NEVER seeded before
        if (!prevSeededSet.has(key)) {
          await ctx.skills.upsert({
            name: sk.name,
            description: sk.description,
            stages: sk.stages || ["all"],
            enabled: true,
            content: sk.content,
          });
          nextHashes[key] = targetHash;
          nextSeeded.add(key);
          written++;
        }
        continue;
      }

      nextSeeded.add(key);
      if (!seededMeta) {
        // Pre-existing user skill before first seed -> keep user's version untouched!
        continue;
      }

      // Already seeded before -> curMeta from skills.list() already carries full content even when enabled===false
      const curContent = String(curMeta.content ?? "");
      const curHash = fnvSkillHash(curContent);
      const isUntouchedLegacyV1 = !prevHashes && /^#\s+(角色立体塑造|小说第一章|小说级大局|角色卡 HTML|HTML \/ 正则|多角色卡|RP-Hub 生态|角色卡四视角)/.test(curContent.trim());
      if (curHash !== targetHash && ((prevHashes && prevHashes[key] && curHash === prevHashes[key]) || isUntouchedLegacyV1)) {
        await ctx.skills.upsert({
          id: curMeta.id,
          name: sk.name,
          description: sk.description,
          stages: sk.stages || ["all"],
          enabled: curMeta.enabled !== false,
          content: sk.content,
        });
        nextHashes[key] = targetHash;
        written++;
      } else if (!prevHashes && curHash === targetHash) {
        nextHashes[key] = targetHash;
      }
    }

    await ctx.kv.set("builtin_skills_seeded_v1", {
      v: 2,
      count: BUILTIN_PI_SKILLS.length,
      seededNames: [...nextSeeded],
      hashes: nextHashes,
      at: Date.now(),
    }).catch(() => {});
    return written;
  }

  async function syncModelFromHost() {
    if (typeof ctx.ai?.getConfig !== "function") return;
    try {
      const [cfg, list] = await Promise.all([ctx.ai.getConfig(), ctx.ai.listModels ? ctx.ai.listModels() : []]);
      state.activeModel = cfg?.model || ""; state.modelList = Array.isArray(list) ? list : [];
      const meta = typeof ctx.ai.getModelMeta === "function" ? await ctx.ai.getModelMeta(state.activeModel) : null;
      if (meta) { state.modelMeta = meta; state.contextWindow = Number(meta.contextWindow) || 128000; }
    } catch {}
  }

  async function createSession({ title = "", projectId = undefined, cardId = undefined, activate = true } = {}) {
    const sid = uid("sess"), now = Date.now();
    const resolvedCardId = cardId === undefined ? state.cardId : cardId;
    const resolvedProjId = projectId === undefined ? (state.activeNsId === "default" ? null : state.activeNsId) : projectId;
    const cardName = resolvedCardId ? (state.cardList.find((c) => c.id === resolvedCardId)?.name || state.card?.data?.name || "") : "";
    const tree = store.createEmptyTree(cardName);
    const meta = { id: sid, title: String(title || "").trim() || (cardName ? `${cardName} · 新会话` : "新会话"), projectId: resolvedProjId, cardId: resolvedCardId || null, pinned: false, createdAt: now, updatedAt: now, messageCount: 1 };
    store.sessions = [meta, ...store.sessions];
    store.setTree(sid, tree);
    await ctx.kv.set(`pi_node_v4:${sid}:n_root`, tree.nodes.n_root);
    if (activate) {
      store.activeSessionId = sid;
      state.planSteps = [];
      state.pendingAsk = null;
      state.askDraft = {};
      if (resolvedCardId && resolvedCardId !== state.cardId) { state.cardId = resolvedCardId; state.card = await ctx.cards.read(resolvedCardId); }
    }
    await store.flushHeadsNow();
    return meta;
  }

  async function loadSession(sessionId) {
    const meta = store.sessions.find((x) => x.id === sessionId);
    if (!meta) return false;
    const cardName = meta.cardId ? (state.cardList.find((c) => c.id === meta.cardId)?.name || "") : "";
    store.activeSessionId = sessionId;
    const tree = await store.loadTree(sessionId, cardName);
    state.planSteps = Array.isArray(tree?.planSteps) ? tree.planSteps.map((x) => ({ ...x })) : [];
    state.pendingAsk = tree?.pendingAsk || null;
    state.askDraft = {};
    if (meta.cardId && meta.cardId !== state.cardId) {
      state.cardId = meta.cardId; state.card = await ctx.cards.read(meta.cardId);
      const cardAgents = await ctx.kv.get(`agents_md:card:${meta.cardId}`);
      state.agentsCard = state.agentsDraftCard = typeof cardAgents === "string" ? cardAgents : "";
    }
    await store.flushHeadsNow();
    return true;
  }

  async function switchActiveCardInPi(targetCardId) {
    if (!targetCardId) return false;
    state.cardId = targetCardId;
    await ctx.ui?.selectCard?.(targetCardId);
    state.card = await ctx.cards.read(targetCardId);
    state.cardList = await ctx.cards.listMeta();
    const cardAgents = await ctx.kv.get(`agents_md:card:${targetCardId}`);
    state.agentsCard = state.agentsDraftCard = typeof cardAgents === "string" ? cardAgents : "";
    const cardSessions = store.sessions
      .filter((s) => s.cardId === targetCardId)
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    if (cardSessions.length) {
      await loadSession(cardSessions[0].id);
    } else {
      await createSession({ cardId: targetCardId, activate: true });
    }
    if (state.card) {
      await playtest.ensureCardLoaded(state.card).catch(() => {});
    }
    state.editingWiUid = state.expandedField = state.promptStackResult = null;
    state.wiPage = 1;
    state.stagedSheetOpen = false;
    renderAll();
    return true;
  }

  async function assignSessionProject(sessionId, projectId) {
    const meta = store.sessions.find((x) => x.id === sessionId);
    if (!meta) return false;
    meta.projectId = projectId || null; meta.updatedAt = Date.now();
    await store.flushHeadsNow(); return true;
  }

  async function deleteSession(sessionId) {
    const idx = store.sessions.findIndex((x) => x.id === sessionId);
    if (idx < 0) return false;
    store.sessions.splice(idx, 1);
    await store.purgeSessionStorage(sessionId);
    if (store.activeSessionId === sessionId) { if (store.sessions.length) await loadSession(store.sessions[0].id); else await createSession({ activate: true }); }
    await store.flushHeadsNow(); return true;
  }

  // C: Snapshot before direct manual edit to support /undo
  async function commitCardEdit(reason, mutator, toastMsg = "") {
    const fresh = await core.resolveCard(null, { bypassCache: true });
    if (!fresh) return null;
    const next = structuredClone(fresh.data);
    if (mutator(next) === false) return null;
    if (ctx.snapshots?.create) {
      try { state.lastManualSnapId = (await ctx.snapshots.create(fresh.id, `manual:${reason}`))?.id || state.lastManualSnapId; } catch {}
    }
    const updated = await ctx.cards.commit(fresh.id, fresh.rev, next, { reason, skipSnapshot: true });
    tokenTracker.invalidate();
    if (toastMsg) ctx.ui?.toast?.(toastMsg);
    renderAll();
    return updated;
  }

  async function handleSlashCommand(rawInput, { fromUi = false } = {}) {
    const [cmdRaw, ...rest] = String(rawInput || "").trim().split(/\s+/), cmd = (cmdRaw || "").toLowerCase(), arg = rest.join(" ").trim();
    const forceYes = /(?:^|\s)(?:--yes|-y)(?:\s|$)/.test(arg);
    const cleanArg = arg.replace(/(?:^|\s)(?:--yes|-y)(?=\s|$)/g, "").trim();
    const handlers = {
      "/help": () => {
        store.appendNode(store.activeSessionId, {
          role: "system",
          text: "可用斜杠命令：\n/new [标题] 开启独立会话 · /fork [标签] 分叉分支 · /tree [节点ID] 切换分支\n/mode [auto-edit|suggest|plan] 策略 · /model [模型ID] 切换模型\n/compact [说明] 压缩上下文 · /plan [clear] 查看计划 · /review 审阅暂存\n/undo 撤销上次人工编辑 · /rollback [快照ID] 回滚 · /card 角色卡 · /context 上下文 · /form 返回表单",
        });
        renderAll();
      },
      "/form": () => { wsCtrl.deactivate(); ctx.ui?.toast?.("已切回传统表单工坊"); },
      "/tree": async () => {
        const tree = store.getTree();
        const parts = arg.split(/\s+/).filter(Boolean);
        const nodeId = parts.find((p) => !p.startsWith("--")) || "";
        const wantSync = parts.includes("--sync");
        if (nodeId && tree?.nodes?.[nodeId]) {
          // Record latest card snapshot on the branch we are leaving so we can always return to it
          const leavingNode = tree.nodes[tree.activeId];
          if (leavingNode && state.cardId && ctx.snapshots?.create) {
            try {
              const leaveSnap = await ctx.snapshots.create(state.cardId, `branch-leave:${leavingNode.label || leavingNode.id}`);
              if (leaveSnap?.id) store.updateNode(store.activeSessionId, leavingNode.id, { cardSnapshotId: leaveSnap.id, cardId: state.cardId, cardRev: state.card?.rev || 1 });
            } catch {}
          }
          tree.activeId = nodeId;
          const targetNode = tree.nodes[nodeId];
          await store.flushHeadsNow();
          if (targetNode?.cardSnapshotId && targetNode.cardId === state.cardId) {
            if (wantSync) {
              const res = await tools.rollback_snapshot({ snapId: targetNode.cardSnapshotId });
              state.pendingBranchSync = null;
              ctx.ui?.toast?.(res.ok ? `已切换至分支并同步卡片状态 (v${res.rev})` : `分支已切换，但卡片同步失败：${res.error}`);
            } else {
              state.pendingBranchSync = { nodeId, label: targetNode.label || nodeId, snapId: targetNode.cardSnapshotId, cardId: targetNode.cardId, cardRev: targetNode.cardRev || null };
              ctx.ui?.toast?.(`已切换至分支「${targetNode.label || nodeId}」，可一键同步对应卡片状态`);
            }
          } else {
            state.pendingBranchSync = null;
            ctx.ui?.toast?.(`已切换至节点 ${nodeId}`);
          }
          renderAll();
        } else { state.branchPopOpen = true; renderAll(); }
      },
      "/fork": async () => {
        const tree = store.getTree(), hasExp = !!(arg && tree?.nodes?.[arg]), target = tree?.nodes?.[hasExp ? arg : tree?.activeId];
        const isLeaf = target && !(store.getTreeChildrenMap().get(target.id)?.length);
        const forkParentId = hasExp ? target.id : (isLeaf && target.parentId ? target.parentId : (target?.id || tree?.rootId));
        const label = (!hasExp && arg) ? arg : `branch-${store.getBranchCount() + 1}`;
        let snapId = null;
        if (state.cardId && ctx.snapshots?.create) {
          try {
            const snap = await ctx.snapshots.create(state.cardId, `fork:${label}`);
            snapId = snap?.id || null;
            if (snapId && target) store.updateNode(store.activeSessionId, target.id, { cardSnapshotId: snapId, cardId: state.cardId, cardRev: state.card?.rev || 1 });
          } catch {}
        }
        store.appendNode(store.activeSessionId, {
          role: "system", label,
          ...(snapId ? { cardSnapshotId: snapId, cardId: state.cardId, cardRev: state.card?.rev || 1 } : {}),
          text: `已创建新分支「${label}」${snapId ? "（已绑定当前卡片快照，切分支可同步还原）" : ""}——原分支已保留。`,
        }, forkParentId);
        state.pendingBranchSync = null;
        renderAll(); ctx.ui?.toast?.(`已分叉分支：${label}`);
      },
      "/compact": async () => {
        const execCompact = async () => {
          const cNode = await core.runCompaction(cleanArg, false);
          if (cNode && !upsertChatNodeIncremental(cNode)) renderAll();
          syncLiveChrome({ refreshSecondary: false });
        };
        if (fromUi && !forceYes) {
          return askPiConfirm({
            title: "浓缩对话上下文",
            message: "将当前分支的早期对话浓缩为摘要（关键设定、待审改动与技能约束会自动保留），确定继续？",
            confirmLabel: "开始浓缩",
          }, execCompact);
        }
        await execCompact();
      },
      "/undo": async () => {
        if (!state.lastManualSnapId) return ctx.ui?.toast?.("暂无可撤销的人工编辑快照", "info");
        const execUndo = async () => {
          const res = await tools.rollback_snapshot({ snapId: state.lastManualSnapId });
          store.appendNode(store.activeSessionId, { role: "system", text: res.ok ? `已撤销上一次人工编辑（恢复至 v${res.rev}）。` : `撤销失败：${res.error}` });
          renderAll();
        };
        if (fromUi && !forceYes) {
          return askPiConfirm({
            title: "撤销人工编辑",
            message: "将角色卡恢复至上一次人工直接编辑前的快照，未保存的后续改动将被覆盖，确定撤销？",
            confirmLabel: "确认撤销",
            danger: true,
          }, execUndo);
        }
        await execUndo();
      },
      "/rollback": async () => {
        const execRollback = async () => {
          const res = await tools.rollback_snapshot({ snapId: cleanArg || undefined });
          store.appendNode(store.activeSessionId, { role: "system", text: res.ok ? `已回滚至快照 ${res.snapshotId}（v${res.rev}）。` : `回滚失败：${res.error}` });
          renderAll();
        };
        if (fromUi && !forceYes) {
          return askPiConfirm({
            title: "回滚角色卡快照",
            message: `确定将当前角色卡回滚至${cleanArg ? `快照 ${cleanArg}` : "最近一次 AI 写入前的快照"}？`,
            confirmLabel: "确认回滚",
            danger: true,
          }, execRollback);
        }
        await execRollback();
      },
      "/review": () => { state.stagedSheetOpen = true; renderPatchSheet(); },
      "/card": () => switchView("card"),
      "/play": () => switchView("play"),
      "/context": () => { state.contextSheetOpen = true; renderContextSheet(); },
      "/new": async () => { await createSession({ title: arg || "", activate: true }); renderAll(); ctx.ui?.toast?.("已开启全新独立会话"); },
      "/clear": async () => { await createSession({ title: arg || "", activate: true }); renderAll(); ctx.ui?.toast?.("已开启全新独立会话"); },
      "/model": async () => {
        await syncModelFromHost();
        if (!arg) {
          const lines = state.modelList.slice(0, 12).map((m) => `${m.id === state.activeModel ? "› " : "  "}${m.id} (${Math.round((m.contextWindow || 128000) / 1000)}K)`);
          store.appendNode(store.activeSessionId, { role: "system", text: `当前模型：${state.activeModel || "未配置"}\n可用模型（/model <模型ID> 切换）：\n${lines.join("\n") || "（请先在宿主设置中拉取模型）"}` });
        } else if (typeof ctx.ai?.setModel === "function") {
          await ctx.ai.setModel(arg); await syncModelFromHost();
          store.appendNode(store.activeSessionId, { role: "system", text: `已切换模型为 ${state.activeModel}（窗口 ${Math.round((state.modelMeta.contextWindow || 128000) / 1000)}K）。` });
        }
        renderAll();
      },
      "/mode": () => {
        const next = arg.toLowerCase(), descMap = { plan: "只聊思路", suggest: "先看修改", "auto-edit": "直接改卡" };
        if (!descMap[next]) store.appendNode(store.activeSessionId, { role: "system", text: `当前改卡方式：${descMap[state.approvalMode] || state.approvalMode}。可选：/mode auto-edit · /mode suggest · /mode plan` });
        else { state.approvalMode = next; store.appendNode(store.activeSessionId, { role: "system", text: `已切换改卡方式为「${descMap[next]}」（${next}）。` }); }
        renderAll();
      },
      "/plan": () => {
        if (cleanArg === "clear") {
          const execClear = () => {
            clearPlanSteps();
            store.appendNode(store.activeSessionId, { role: "system", text: "已清空当前执行计划。" });
            renderAll();
          };
          if (fromUi && !forceYes && state.planSteps.length > 0) {
            return askPiConfirm({
              title: "清空改卡步骤",
              message: `确定清空当前 ${state.planSteps.length} 项改卡步骤清单？`,
              confirmLabel: "确认清空",
              danger: true,
            }, execClear);
          }
          return execClear();
        }
        if (!state.planSteps.length) store.appendNode(store.activeSessionId, { role: "system", text: "当前暂无执行计划。" });
        else store.appendNode(store.activeSessionId, { role: "system", text: `当前执行计划：\n${state.planSteps.map((s) => `${s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]"} ${s.step}`).join("\n")}` });
        renderAll();
      },
    };
    if (handlers[cmd]) { await handlers[cmd](); return true; }
    if (typeof ctx.skills?.load === "function" && cmd.length > 1) {
      const sk = await ctx.skills.load(cmd.startsWith("/skill:") ? cmd.slice(7) : cmd.slice(1));
      if (sk) {
        store.appendNode(store.activeSessionId, { role: "tool", toolName: "load_skill", text: `已激活技能 /skill:${sk.name}（${sk.chars} 字）`, llmContent: `Skill: ${sk.name}\n${pruneForLlm(sk.content || "", 6000)}`, uiDetails: { ok: true, name: sk.name, content: sk.content }, statusText: "已加载", statusCls: "ok" });
        renderAll();
        if (arg) await runTurn(arg);
        return true;
      }
    }
    return false;
  }

  async function runTurn(userGoal, { fromUi = false } = {}) {
    const text = String(userGoal || "").trim();
    if (!text) return;
    if (text.startsWith("/") && await handleSlashCommand(text, { fromUi })) return;
    if (state.running) { state.steeringQueue.push(text); syncLiveChrome({ refreshSecondary: false }); return; }
    let pausedForUser = false;
    for await (const ev of core.runTurnStream(text)) {
      if (ev.type === "status") {
        updateStatusOnly(ev.label);
        updateChatChrome();
        if (ev.running === false) syncLiveChrome({ refreshSecondary: true });
        if (state.mobileTab === "play") renderHudFeedOnly();
      }
      else if (ev.type === "stream_clear") { clearStreamPreview(); if (state.mobileTab === "play") renderHudFeedOnly(); }
      else if (ev.type === "done" && ev.reason === "awaiting_user") { pausedForUser = true; renderAll(); }
      else if (ev.type === "node") {
        if (ev.runCtx.sessionId === store.activeSessionId && !upsertChatNodeIncremental(ev.node)) renderAll();
        updateChatChrome();
        syncLiveChrome({ refreshSecondary: true });
        if (state.mobileTab === "play") renderHudFeedOnly();
      }
    }
    clearStreamPreview();
    updateStatusOnly();
    syncLiveChrome({ refreshSecondary: true });
    if (state.mobileTab === "play") renderHudFeedOnly();
    if (!pausedForUser && state.followupQueue.length) { const nextF = state.followupQueue.shift(); if (nextF) setTimeout(() => runTurn(nextF), 30); }
  }

  async function submitAskAnswers(answers = null) {
    const askObj = state.pendingAsk;
    if (!askObj) return false;
    const finalAnswers = answers || state.askDraft || {};
    const replyText = formatAskAnswers(askObj, finalAnswers);
    clearPendingAsk(askObj.sessionId || store.activeSessionId);
    renderAll();
    if (replyText) await runTurn(replyText);
    return true;
  }

  function abortCurrentRun() {
    if (!state.running) return;
    state.abortCtrl?.abort();
    const restored = [...state.steeringQueue, ...state.followupQueue];
    state.steeringQueue.length = state.followupQueue.length = 0;
    if (restored.length) state.inputDraft = [state.inputDraft.trim(), ...restored].filter(Boolean).join("\n");
    renderAll(); refs.container?.querySelector("#pi-input")?.focus();
  }

  // 100% Host CSS Token Inheritance + Depth-1 Bottom Sheets & Full-Width Edge-to-Edge Chat
  const styleEl = document.createElement("style");
  styleEl.id = "pi-workspace-style";
  styleEl.textContent = `.cw-ws-pill.active{background:var(--accent)!important;color:var(--accent-fg)!important;border-color:var(--accent)!important}
    .pi2-shell{--seg-sys:var(--accent);--seg-card:#6D9773;--seg-chat:#6B8CAE;--seg-tool:#C89F68;display:flex;flex-direction:column;height:100%;width:100%;min-height:0;background:var(--bg);color:var(--tx);position:relative;overflow:hidden}
    .pi2-body{flex:1;min-height:0;display:flex;overflow:hidden}.pi2-primary,.pi2-secondary{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}.pi2-secondary{display:none;border-left:1px solid var(--bd);background:var(--bg)}
    @media(min-width:860px){.pi2-primary{flex:1.25}.pi2-secondary{display:flex;flex:1}}
    .pi2-play-stage{flex:1;min-height:0;display:flex;flex-direction:column;position:relative;overflow:hidden;background:var(--bg)}
    [data-theme="dark"] .pi2-rph-iframe{filter:brightness(0.92)}
    .pi2-hud-anchor{position:absolute;top:5px;right:10px;z-index:34;pointer-events:none;max-width:calc(100% - 20px);max-height:calc(100% - 10px);display:flex;flex-direction:column;align-items:flex-end}
    .pi2-hud-pill{pointer-events:auto;display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;background:var(--bg-card);color:var(--tx);border:1px solid var(--accent);box-shadow:0 6px 20px rgba(0,0,0,.22);font-size:12px;font-weight:650;cursor:pointer}
    .pi2-hud-box{pointer-events:auto;width:min(366px,calc(100vw - 20px));max-height:min(340px,calc(100% - 10px));background:var(--bg-card);border:1px solid var(--bd2);border-radius:14px;box-shadow:0 12px 34px rgba(0,0,0,.28);display:flex;flex-direction:column;overflow:hidden}
    @media(min-width:860px){.pi2-hud-box{width:380px;max-height:min(520px,calc(100% - 16px))}}
    .pi2-clean-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-bottom:1px solid var(--bd);background:var(--bg-card);flex-shrink:0;position:relative;z-index:20}
    .pi2-icon-btn{width:34px;height:34px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0}
    .pi2-center-stack{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;gap:3px}
    .pi2-mode-switch{display:inline-flex;padding:2px;border-radius:999px;background:var(--bg-inset);border:1px solid var(--bd);gap:2px}
    .pi2-mode-btn{padding:3px 14px;border-radius:999px;font-size:12.5px;font-weight:600;color:var(--tx2);cursor:pointer}.pi2-mode-btn.active{background:var(--bg-card);color:var(--tx);box-shadow:var(--sh1)}
    .pi2-session-sub{font-size:11px;color:var(--tx3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;cursor:pointer}
    .pi2-head{padding:10px 14px 9px;background:var(--bg-card);border-bottom:1px solid var(--bd);display:flex;flex-direction:column;gap:8px;flex-shrink:0}.pi2-head-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .pi2-desk-tabs{display:flex;gap:4px;padding:6px 12px 0;background:var(--bg-card);border-bottom:1px solid var(--bd);flex-shrink:0}.pi2-desk-tab{padding:8px 12px;font-size:12.5px;font-weight:600;color:var(--tx2);border-bottom:2px solid transparent}.pi2-desk-tab.active{color:var(--accent);border-bottom-color:var(--accent)}
    .pi2-subtabs{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:3px;border-radius:var(--r-sm);background:var(--bg-inset);border:1px solid var(--bd)}.pi2-subtabs.three{grid-template-columns:repeat(3,1fr)}.pi2-subtab{padding:5px 4px;border-radius:7px;font-size:12px;font-weight:550;color:var(--tx2);text-align:center}.pi2-subtab.active{background:var(--bg-card);color:var(--tx);font-weight:700;box-shadow:var(--sh1)}
    .pi2-scroll{flex:1;min-height:0;overflow-y:auto;padding:12px 12px;display:flex;flex-direction:column;gap:10px}.pi2-scroll>*{flex-shrink:0}
    .pi2-user{align-self:flex-end;max-width:88%;padding:9px 13px;border-radius:16px 16px 4px 16px;background:var(--accent);color:var(--accent-fg);font-size:13.5px;line-height:1.55;white-space:normal}
    .pi2-pre{white-space:pre-wrap;word-break:break-word}
    .pi2-card{width:100%;background:var(--bg-card);border:1px solid var(--bd);border-radius:var(--r-md);padding:10px 12px;box-shadow:var(--sh1);display:flex;flex-direction:column;gap:7px}.pi2-card.sys{background:var(--bg-inset);font-size:12px;color:var(--tx2);white-space:normal}.pi2-card.coedit{background:var(--ok-s);border-color:transparent;padding:8px 12px;font-size:12px}.pi2-card.compact{background:var(--warn-s);border-color:transparent;font-size:12px;white-space:normal}
    .pi2-play-subbar{display:flex;align-items:center;gap:6px;padding:6px 12px;padding-right:138px;background:var(--bg-inset);border-bottom:1px solid var(--bd);flex-shrink:0;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}.pi2-play-subbar::-webkit-scrollbar{display:none}
    .pi2-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--tx3)}.pi2-tag{display:inline-flex;padding:1px 6px;border-radius:5px;background:var(--accent-soft);color:var(--accent);font-weight:700;font-size:10.5px;margin-right:6px}
    .pi2-pill{display:inline-flex;align-items:center;gap:4px;padding:2.5px 9px;border-radius:999px;font-size:11px;font-weight:550;background:var(--bg-inset);color:var(--tx2);border:1px solid var(--bd)}.pi2-pill.ok{background:var(--ok-s);color:var(--ok);border-color:transparent}.pi2-pill.warn{background:var(--warn-s);color:var(--warn);border-color:transparent}.pi2-pill.accent{background:var(--accent-soft);color:var(--accent);border-color:var(--accent-mid)}
    .pi2-dot{width:6px;height:6px;border-radius:50%;background:var(--ok)}.pi2-dot.busy{background:var(--warn)}
    .pi2-chip{padding:4px 10px;border-radius:999px;font-size:11.5px;font-weight:550;background:var(--bg-inset);color:var(--accent);border:1px solid var(--bd)}
    .pi2-composer-wrap{padding:6px 10px 10px;background:var(--bg);border-top:1px solid var(--bd);flex-shrink:0;position:relative}
    .pi2-status-pills{display:flex;align-items:center;gap:6px;padding:0 2px 6px;overflow-x:auto;white-space:nowrap}
    .pi2-skill-capsules{display:flex;align-items:center;gap:5px;padding:0 2px 6px;overflow-x:auto;white-space:nowrap;scrollbar-width:none}.pi2-skill-capsules::-webkit-scrollbar{display:none}
    .pi2-cap{display:inline-flex;align-items:center;gap:4px;padding:2.5px 9px;border-radius:999px;font-size:11px;font-weight:550;background:var(--bg-card);color:var(--tx2);border:1px solid var(--bd);cursor:pointer;flex-shrink:0;transition:all .15s}.pi2-cap:hover{border-color:var(--accent-mid);color:var(--tx)}.pi2-cap.active{background:var(--accent-soft);color:var(--accent);border-color:var(--accent);font-weight:650}
    .pi2-starter-wrap{margin:auto 0;padding:12px 4px;display:flex;flex-direction:column;gap:12px}
    .pi2-starter-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}@media(max-width:460px){.pi2-starter-grid{grid-template-columns:1fr}}
    .pi2-starter-card{text-align:left;padding:12px 13px;border-radius:var(--r-md);border:1px solid var(--bd);background:var(--bg-card);cursor:pointer;display:flex;flex-direction:column;gap:5px;box-shadow:var(--sh1);transition:border-color .15s,transform .12s}.pi2-starter-card:hover{border-color:var(--accent);transform:translateY(-1px)}
    .pi2-starter-title{font-size:13px;font-weight:700;color:var(--tx)}.pi2-starter-desc{font-size:11.5px;color:var(--tx2);line-height:1.48}
    .pi2-sample-bar{margin-top:6px;padding:7px 10px;border-radius:10px;background:var(--accent-soft);border:1px solid var(--accent-mid);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
    .pi2-cache-badge{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:650;background:var(--ok-s);color:var(--ok);margin-left:6px;vertical-align:middle}
    .pi2-clinic-card{border-color:var(--accent);background:var(--bg-card)}
    .pi2-composer{background:var(--bg-card);border:1px solid var(--bd2);border-radius:16px;padding:8px 10px;display:flex;flex-direction:column;gap:6px;box-shadow:var(--sh1)}.pi2-composer textarea{width:100%;resize:none;min-height:36px;max-height:110px;font-size:13.5px;color:var(--tx);outline:none;line-height:1.45}
    .pi2-mini{padding:4px 8px;border-radius:var(--r-xs);font-size:11.5px;color:var(--tx2);background:var(--bg-inset);cursor:pointer}.pi2-send{padding:5px 14px;border-radius:999px;font-size:12px;font-weight:600;background:var(--accent);color:var(--accent-fg);cursor:pointer}
    .pi2-content-card{background:var(--bg-card);border:1px solid var(--bd);border-radius:var(--r-md);overflow:hidden;box-shadow:var(--sh1)}.pi2-content-head{padding:11px 13px;display:flex;flex-direction:column;gap:5px;cursor:pointer}.pi2-excerpt{font-size:12.5px;color:var(--tx2);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .pi2-editor{padding:10px 13px 12px;border-top:1px solid var(--bd);background:var(--bg-inset);display:flex;flex-direction:column;gap:8px}.pi2-editor textarea,.pi2-editor input,.pi2-editor select{width:100%;padding:8px 10px;border-radius:var(--r-sm);background:var(--bg-card);border:1px solid var(--bd2);font-size:12.5px;line-height:1.5}
    .pi2-search,.pi2-inp{width:100%;padding:7px 10px;border-radius:10px;background:var(--bg);border:1px solid var(--bd2);color:var(--tx);font-size:12.5px}.pi2-ta{width:100%;min-height:72px;padding:8px 10px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font-size:12px;font-family:ui-monospace,monospace;resize:vertical}
    .pi2-bar{height:9px;width:100%;border-radius:999px;overflow:hidden;display:flex;background:var(--bg-inset);gap:2px}
    .pi2-sheet-mask{position:fixed;inset:0;background:rgba(15,23,42,0.48);display:none;align-items:center;justify-content:center;padding:12px 8px;z-index:90}.pi2-sheet-mask.open{display:flex}
    .pi2-sheet{width:min(96vw,580px);max-height:86dvh;background:var(--bg-card);border-radius:16px;border:1px solid var(--bd2);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 16px 40px rgba(0,0,0,.28)}
    .pi2-sidebar-mask{position:fixed;inset:0;background:rgba(15,23,42,.42);z-index:90;display:none;align-items:stretch;justify-content:flex-start}.pi2-sidebar-mask.open{display:flex}
    .pi2-sidebar{width:min(84vw,340px);height:100dvh;background:var(--bg);border-right:1px solid var(--bd);display:flex;flex-direction:column;overflow:hidden;box-shadow:8px 0 28px rgba(0,0,0,.2)}
    .pi2-page-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 14px;border-bottom:1px solid var(--bd);background:var(--bg-card);font-weight:700;font-size:14px;flex-shrink:0}
    .pi2-page-body{flex:1;padding:12px 14px 20px;overflow-y:auto;display:flex;flex-direction:column;gap:10px}
    .pi2-scard{background:var(--bg-card);border:1px solid var(--bd);border-radius:12px;padding:11px;display:flex;flex-direction:column;gap:8px}.pi2-scard-title{font-size:12px;font-weight:700;color:var(--tx2)}
    .pi2-row{display:flex;align-items:center;gap:8px}.pi2-seg{display:flex;gap:6px;flex-wrap:wrap}.pi2-seg-btn{flex:1;min-width:68px;padding:6px 8px;border-radius:9px;border:1px solid var(--bd);background:var(--bg);color:var(--tx2);font-size:12px;font-weight:600;cursor:pointer;text-align:center}.pi2-seg-btn.active{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}
    .pi2-list-item{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:var(--bg);border:1px solid var(--bd)}.pi2-list-main{flex:1;min-width:0}.pi2-list-name{font-size:13px;font-weight:600;color:var(--tx);word-break:break-word}.pi2-list-sub{font-size:11px;color:var(--tx3);margin-top:2px}
    .pi2-diff{border:1px solid var(--bd);border-radius:var(--r-xs);overflow:hidden;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
    .pi2-md{font-size:13.5px;line-height:1.62;word-break:break-word;color:var(--tx)}.pi2-md-p{margin:0 0 8px}.pi2-md-p:last-child{margin-bottom:0}.pi2-md-h{margin:10px 0 6px;font-weight:700}.pi2-md-ul,.pi2-md-ol{margin:4px 0 8px;padding-left:20px}.pi2-md-code{font-family:ui-monospace,Menlo,monospace;font-size:11.5px;padding:1px 5px;border-radius:5px;background:var(--bg-inset);border:1px solid var(--bd)}.pi2-md-pre{margin:6px 0 8px;padding:8px 10px;border-radius:8px;background:var(--bg-inset);border:1px solid var(--bd);overflow-x:auto;font-family:ui-monospace,Menlo,monospace;font-size:11.5px}.pi2-md-bq{margin:6px 0 8px;padding:4px 10px;border-left:3px solid var(--accent);background:var(--bg-inset);color:var(--tx2)}
    body.pi2-immersive .header{display:none!important}body.pi2-immersive .app{padding-top:0!important}body.pi2-immersive .pi2-shell{height:100dvh;max-height:100dvh}`;
  document.head.appendChild(styleEl);
  ctx.registerDisposable(() => styleEl.remove());

  const modeLabelOf = (m) => (m === "auto-edit" ? "直接改卡" : m === "suggest" ? "先看修改" : "只聊思路");

  const wsCtrl = ctx.ui.mountWorkspace({
    id: "pi-workspace", label: "Pi 工作台", title: "切换 Pi 融合工作台",
    mount(container) {
      refs.container = container;
      container.innerHTML = `<div class="pi2-shell" id="pi-ws-root">
        <div class="pi2-body"><div class="pi2-primary" id="pi2-primary"></div><div class="pi2-secondary" id="pi2-secondary"></div></div>
        <div class="pi2-sheet-mask" id="pi2-patch-sheet" role="dialog" aria-label="待确认修改对比"><div class="pi2-sheet"><div class="pi2-page-head"><span>待确认修改对比</span><button type="button" class="pi2-mini" data-pi-act="close-sheet">关闭</button></div><div class="pi2-page-body" id="pi2-sheet-body"></div><div style="padding:10px 14px;border-top:1px solid var(--bd);display:flex;gap:8px;justify-content:flex-end;background:var(--bg-card);"><button type="button" class="pi2-mini" data-pi-act="discard-staged">放弃修改</button><button type="button" class="pi2-send" data-pi-act="apply-staged">确认写入角色卡</button></div></div></div>
        <div class="pi2-sheet-mask" id="pi2-context-sheet" role="dialog" aria-label="字数与创作偏好"><div class="pi2-sheet"><div class="pi2-page-head"><span>字数占用 · 写卡偏好 · 发送内容透视</span><button type="button" class="pi2-mini" data-pi-act="close-context-sheet">关闭</button></div><div class="pi2-page-body" id="pi2-context-body"></div></div></div>
        <div class="pi2-sheet-mask" id="pi2-settings-sheet" role="dialog" aria-label="工作台设置"><div class="pi2-sheet"><div class="pi2-page-head"><span>工作台设置</span><button type="button" class="pi2-mini" data-pi-act="close-pi-settings">关闭</button></div><div style="padding:8px 14px 0;background:var(--bg-card);"><div class="pi2-subtabs three">${[["policy", "改卡方式与模型"], ["project", "参考资料与系列"], ["ext", "写卡指南与规范库"]].map(([k, l]) => `<button type="button" class="pi2-subtab" data-pi-set-tab="${k}">${l}</button>`).join("")}</div></div><div class="pi2-page-body" id="pi2-settings-body"></div></div></div>
        <div class="pi2-sidebar-mask" id="pi2-sessions-drawer" role="dialog" aria-label="角色卡与对话"><div class="pi2-sidebar"><div class="pi2-page-head"><span>角色卡与对话</span><button type="button" class="pi2-mini" data-pi-act="close-sessions">收起</button></div><div class="pi2-page-body" id="pi2-sessions-body"></div></div></div>
        <div class="pi2-sheet-mask" id="pi2-confirm-sheet" role="alertdialog" aria-modal="true" style="z-index:115;"><div class="pi2-sheet" style="max-width:380px;"><div class="pi2-page-head"><span id="pi2-confirm-title">确认操作</span></div><div style="padding:14px;font-size:13px;line-height:1.6;color:var(--tx2);" id="pi2-confirm-msg"></div><div style="padding:10px 14px;border-top:1px solid var(--bd);display:flex;gap:8px;justify-content:flex-end;background:var(--bg-card);"><button type="button" class="pi2-mini" data-pi-act="confirm-cancel">取消</button><button type="button" class="pi2-send" id="pi2-confirm-ok" data-pi-act="confirm-ok">确认</button></div></div></div>
        <input id="pi2-f-ref" type="file" accept=".txt,.md,.json,.html,.js" style="display:none" /><input id="pi2-f-skill" type="file" accept=".md,.txt" style="display:none" /><input id="pi2-f-rphub" type="file" accept=".html,.js,.txt,.md" style="display:none" /><input id="pi2-f-sess-import" type="file" accept=".json" style="display:none" />
      </div>`;
      for (const [k, sel] of [["root", "#pi-ws-root"], ["primary", "#pi2-primary"], ["secondary", "#pi2-secondary"], ["sheet", "#pi2-patch-sheet"], ["sheetBody", "#pi2-sheet-body"], ["contextSheet", "#pi2-context-sheet"], ["contextBody", "#pi2-context-body"], ["settingsSheet", "#pi2-settings-sheet"], ["settingsBody", "#pi2-settings-body"], ["sessionsDrawer", "#pi2-sessions-drawer"], ["sessionsBody", "#pi2-sessions-body"], ["confirmSheet", "#pi2-confirm-sheet"], ["confirmTitle", "#pi2-confirm-title"], ["confirmMsg", "#pi2-confirm-msg"], ["confirmOk", "#pi2-confirm-ok"]]) refs[k] = container.querySelector(sel);
    },
    onActivate() { document.body.classList.add("pi2-immersive"); syncFromKernel(true).catch(() => {}); },
    onDeactivate() { document.body.classList.remove("pi2-immersive"); },
  });
  ctx.registerDisposable(() => document.body.classList.remove("pi2-immersive"));

  const isDesktop = () => typeof window !== "undefined" && window.innerWidth >= 860;
  const switchView = (tab) => {
    if (tab === "play") {
      state.mobileTab = "play";
      if (!playtest.state.floors.length || playtest.state.cardId !== state.cardId) {
        playtest.ensureCardLoaded(state.card).catch(() => {});
      }
      return renderAll();
    }
    if (isDesktop()) {
      state.mobileTab = "chat";
      if (tab !== "chat") state.deskRightTab = tab;
    } else {
      state.mobileTab = tab;
    }
    renderAll();
  };

  function updateStatusOnly(labelOverride) {
    const q = (s) => refs.container?.querySelector(s);
    q("#pi2-status-dot")?.classList.toggle("busy", state.running);
    if (q("#pi2-status-txt")) q("#pi2-status-txt").textContent = state.running ? (labelOverride || state.runningLabel) : "";
    if (q("#pi2-send-btn")) q("#pi2-send-btn").textContent = state.running ? "纠偏" : "发送";
    if (q("#pi2-abort-btn")) q("#pi2-abort-btn").style.display = state.running ? "" : "none";
  }

  function clearStreamPreview() {
    if (rafStreamHandle) { (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(rafStreamHandle); rafStreamHandle = null; }
    pendingStreamData = null; mdStream.reset();
    refs.container?.querySelector("#pi2-stream-card")?.remove();
  }

  let pendingConfirmCb = null;
  function closePiConfirm() {
    pendingConfirmCb = null;
    refs.confirmSheet?.classList?.remove("open");
  }
  function askPiConfirm({ title = "确认操作", message = "", confirmLabel = "确认", danger = false } = {}, onOk) {
    if (!refs.confirmSheet) { return typeof onOk === "function" ? onOk() : undefined; }
    pendingConfirmCb = typeof onOk === "function" ? onOk : null;
    if (refs.confirmTitle) refs.confirmTitle.textContent = title;
    if (refs.confirmMsg) refs.confirmMsg.textContent = message;
    if (refs.confirmOk) {
      refs.confirmOk.textContent = confirmLabel;
      refs.confirmOk.style.background = danger ? "var(--err)" : "";
    }
    refs.confirmSheet.classList.add("open");
  }

  function updateChatChrome() {
    const q = (s) => refs.container?.querySelector(s);
    const tk = computeContextBreakdown();
    if (q("#pi2-pill-ctx")) q("#pi2-pill-ctx").textContent = `上下文 ${tk.pct}%`;
    if (q("#pi2-pill-mode")) q("#pi2-pill-mode").textContent = `${modeLabelOf(state.approvalMode)} ▾`;
  }

  function hasUnappliedStagedPatch(n) {
    return Boolean(n?.isStagePatch && n?.batchId && getCardStaged(state.cardId).some((p) => p.batchId === n.batchId));
  }

  function stripCompactInternalBlocks(raw) {
    const s = String(raw || "");
    const cutMarkers = ["\n\n[结构化领域不变量", "\n\n[跨压缩持续生效技能]"];
    let cutIdx = s.length;
    for (const mk of cutMarkers) {
      const i = s.indexOf(mk);
      if (i >= 0 && i < cutIdx) cutIdx = i;
    }
    return s.slice(0, cutIdx).trim();
  }

  function summarizeProcessGroup(procBuf) {
    const list = Array.isArray(procBuf) ? procBuf : [];
    const toolNodes = list.filter((x) => x && x.role === "tool");
    const stepCount = toolNodes.length || list.length;
    const labels = [];
    const pushUnique = (lbl) => { if (lbl && !labels.includes(lbl)) labels.push(lbl); };
    let hasShot = false;
    for (const x of toolNodes) {
      const tn = String(x.toolName || "").toLowerCase();
      const txt = String(x.text || "");
      if (x.shotId && state.renderScreenshots.some((s) => s.id === x.shotId)) hasShot = true;
      if (tn === "card.stage_patch" || tn === "stage_patch") {
        const cntMatch = txt.match(/(\d+)\s*项/);
        const cnt = cntMatch ? `${cntMatch[1]} 项` : "";
        if (x.statusText === "待确认") pushUnique(cnt ? `暂存 ${cnt}待审` : "暂存待审");
        else pushUnique(cnt ? `写入 ${cnt}修改` : "写入修改");
      } else if (/^verify/.test(tn)) {
        pushUnique(x.statusCls === "ok" ? "校验通过" : "校验提示");
      } else if (/^(batch_read|inspect_|read_|search_|simulate_|load_skill|regex\.test)/.test(tn)) {
        pushUnique("读取/检索");
      } else if (/^(workspace_act|update_plan|ask_user|playtest_probe|agent\.)/.test(tn)) {
        pushUnique("更新步骤/试聊重演");
      } else if (tn === "loop.guard") {
        pushUnique("自动纠偏");
      } else {
        pushUnique("工具处理");
      }
    }
    if (hasShot) pushUnique("含渲染截图");
    const digest = labels.length ? `（${labels.slice(0, 4).join(" · ")}）` : "";
    return `过程 · ${stepCount} 步${digest}`;
  }

  function renderChatNodeHtml(n, pendingCount = getCardStaged(state.cardId).length) {
    if (!n || n.silentToolCall) return "";
    const nid = esc(n.id || "");
    if (n.role === "user") {
      const mHtml = Array.isArray(n.mentions) && n.mentions.length
        ? `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:4px;">${n.mentions.map((m) => `<span class="pi2-pill" style="font-size:10px;padding:1px 6px;background:rgba(255,255,255,0.18);color:inherit;border-color:rgba(255,255,255,0.28);">${esc(m.label)}</span>`).join("")}</div>`
        : "";
      return `<div class="pi2-user" data-node-id="${nid}">${mHtml}<div class="pi2-pre">${esc(n.text)}</div></div>`;
    }
    if (n.role === "coedit") return `<div class="pi2-card coedit" data-node-id="${nid}">[同步] ${esc(n.text)}</div>`;
    if (n.role === "compact") {
      const displaySummary = n.uiSummary ? String(n.uiSummary) : stripCompactInternalBlocks(n.text);
      return `<details class="pi2-card compact" data-node-id="${nid}" style="padding:7px 11px;"><summary style="cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--tx2);font-weight:600;"><span>已浓缩早期对话（关键设定与进度已保留）</span><span style="font-size:11px;color:var(--tx3);">查看摘要 ▾</span></summary><div class="pi2-md" style="margin-top:8px;font-size:12px;">${renderMarkdown(displaySummary)}</div></details>`;
    }
    if (n.role === "system") return `<div class="pi2-card sys" data-node-id="${nid}"><div class="pi2-pre">${esc(n.text)}</div><div style="display:flex;gap:6px;flex-wrap:wrap;">${n.snapshotId ? `<button type="button" class="pi2-chip" data-pi-rollback="${esc(n.snapshotId)}">回滚此步</button>` : ""}${n.needsSettings ? `<button type="button" class="pi2-chip" data-pi-act="open-settings">去配置 API</button>` : ""}</div></div>`;
    if (n.role === "tool") {
      const sm = n.uiDetails?.screenshot?.ok ? n.uiDetails.screenshot : null;
      const so = (n.shotId || sm?.id) ? state.renderScreenshots.find((s) => s.id === (n.shotId || sm?.id)) : null;
      const expShot = so && state.expandedShotId === so.id;
      const diffs = Array.isArray(n.inlineDiffs) && n.inlineDiffs.length ? n.inlineDiffs : (Array.isArray(n.uiDetails?.stagedItems) ? n.uiDetails.stagedItems : []);
      const pc = n.preApplyCheck || n.uiDetails?.preApplyCheck || null;
      const preCheckHtml = pc ? (() => {
        const deltaStr = `${pc.alwaysActiveTokensDelta >= 0 ? "+" : ""}${pc.alwaysActiveTokensDelta} tok`;
        const bad = (pc.newCoreErrors?.length || 0) > 0 || pc.wipedOut || (pc.unclosedTags?.length || 0) > 0;
        const details = [
          `常驻 ${deltaStr}`,
          pc.newCoreErrors?.length ? `新增 ${pc.newCoreErrors.length} 硬错：${pc.newCoreErrors.map((e) => e.message).slice(0, 2).join("；")}` : "0 新增硬错",
          pc.wipedOut ? "开场白被清空" : "",
          pc.unclosedTags?.length ? `未闭合 ${pc.unclosedTags.map((t) => `<${t}>`).join("")}` : "",
          pc.newProfileIssues?.length ? `+${pc.newProfileIssues.length} 生态提醒` : "",
        ].filter(Boolean).join(" · ");
        return `<div style="padding:5px 8px;border-radius:7px;font-size:11px;border:1px solid ${bad ? "var(--err)" : "var(--bd)"};background:${bad ? "var(--err-s)" : "var(--bg-inset)"};color:${bad ? "var(--err)" : "var(--tx2)"};">写前体检(${esc(pc.profile || "rphub")})：${esc(details)}</div>`;
      })() : "";
      const diffHtml = diffs.length ? `<div class="pi2-inline-diffs" style="margin-top:6px;display:flex;flex-direction:column;gap:6px;">${diffs.map((p) => {
        const lines = (p.diff?.length ? p.diff : [{ type: "del", text: ellipsize(p.before || "", 120) }, { type: "add", text: ellipsize(p.after || "", 120) }]).slice(0, 14);
        return `<div style="border:1px solid var(--bd);border-radius:8px;overflow:hidden;background:var(--bg);"><div style="padding:4px 8px;font-size:11px;font-weight:650;background:var(--bg-inset);border-bottom:1px solid var(--bd);">${esc(p.label)}</div><div class="pi2-diff" style="border:none;max-height:160px;overflow-y:auto;">${lines.map((d) => `<div style="padding:1px 8px;white-space:pre-wrap;word-break:break-word;${d.type === "del" ? "background:rgba(239,68,68,0.12);color:#b91c1c;" : "background:rgba(16,185,129,0.12);color:#047857;"}">${d.type === "del" ? "- " : "+ "}${esc(d.text)}</div>`).join("")}</div></div>`;
      }).join("")}${preCheckHtml}${n.isStagePatch && n.batchId ? `<div class="pi2-row" style="justify-content:flex-end;gap:6px;"><button type="button" class="pi2-mini" data-pi-act="open-sheet">全部审阅</button><button type="button" class="pi2-mini" data-pi-discard-batch="${esc(n.batchId)}" style="color:var(--err);">丢弃</button><button type="button" class="pi2-send" data-pi-apply-batch="${esc(n.batchId)}" style="padding:3px 10px;font-size:11.5px;">确认写入</button></div>` : ""}</div>` : "";
      let rawOut = "";
      if (n.uiDetails !== undefined) { try { rawOut = typeof n.uiDetails === "string" ? n.uiDetails : JSON.stringify(n.uiDetails, null, 2); } catch { rawOut = String(n.uiDetails); } }
      else if (n.llmContent) rawOut = String(n.llmContent);
      const isLongOut = rawOut.length > 600, isOutExpanded = state.expandedOutputs.has(n.id);
      const shownOut = (!isLongOut || isOutExpanded) ? rawOut : `${rawOut.slice(0, 600)}\n...[还有 ${rawOut.length - 600} 字]`;
      const autoOpen = hasUnappliedStagedPatch(n) ? " open" : "";
      const rawOutHtml = shownOut ? `<details style="margin-top:4px;"><summary style="cursor:pointer;font-size:11px;color:var(--tx3);">查看原始返回 (${rawOut.length} 字)</summary><pre class="mono" style="margin:6px 0 0;padding:8px;border-radius:8px;background:var(--bg-inset);border:1px solid var(--bd);font-size:11px;line-height:1.45;${isOutExpanded ? "" : "max-height:200px;"}overflow:auto;white-space:pre-wrap;word-break:break-word;color:var(--tx2);">${esc(shownOut)}</pre>${isLongOut ? `<div style="display:flex;justify-content:flex-end;margin-top:4px;"><button type="button" class="pi2-mini" data-pi-expand-out="${nid}">${isOutExpanded ? "收起输出" : `展开全文 (${rawOut.length} 字)`}</button></div>` : ""}</details>` : "";
      return `<details class="pi2-card tool" data-node-id="${nid}" style="padding:7px 10px;gap:4px;"${autoOpen}><summary style="list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><span class="mono" style="font-weight:650;">${esc(n.toolName || "tool")}</span> <span style="color:var(--tx2);font-size:11.5px;">· ${esc(n.text)}</span></span><span class="pi2-pill ${esc(n.statusCls || "ok")}" style="flex-shrink:0;">${esc(n.statusText || "完成")}</span></summary>${diffHtml}${so ? `<div style="margin-top:6px;"><div class="pi2-head-row" style="margin-bottom:4px;"><span style="font-size:10.5px;color:var(--tx3);">390px 渲染截图</span><button type="button" class="pi2-mini" data-pi-toggle-shot="${esc(so.id)}">${expShot ? "收起" : "放大"}</button></div><img src="${so.dataUrl}" alt="390px render preview" data-pi-toggle-shot="${esc(so.id)}" style="display:block;width:${expShot ? "100%" : "180px"};max-width:100%;border-radius:8px;border:1px solid var(--bd);cursor:pointer;background:#141418;" /></div>` : ""}${rawOutHtml}</details>`;
    }
    const openThink = state.showThinking ? " open" : "";
    if (n.isIntermediate) return `<details class="pi2-card" data-node-id="${nid}" style="padding:6px 10px;background:var(--bg-inset);"><summary style="cursor:pointer;font-size:11.5px;color:var(--tx2);"><span class="pi2-tag">过程</span>${esc(ellipsize(n.text || n.think || "中间思考", 64))}</summary>${n.think ? `<div style="margin-top:4px;font-size:11.5px;color:var(--tx3);white-space:pre-wrap;">${esc(n.think)}</div>` : ""}<div class="pi2-md" style="margin-top:4px;font-size:12px;color:var(--tx2);">${renderMarkdown(n.text)}</div></details>`;
    const sampleBarHtml = n.sampleReview
      ? `<div class="pi2-sample-bar"><span style="font-size:11.5px;font-weight:650;color:var(--accent);">打样验收</span><div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="pi2-send" data-pi-act="approve-sample-continue" style="padding:3px 10px;font-size:11.5px;">样稿满意，继续扩写</button><button type="button" class="pi2-mini" data-pi-act="tweak-sample-style">调整文风细节</button></div></div>`
      : "";
    return `<div class="pi2-card" data-node-id="${nid}"><div class="pi2-meta"><span><span class="pi2-tag">PI</span>${fmtTime(n.createdAt)}</span><button type="button" class="pi2-mini" style="padding:1px 6px;font-size:10.5px;" data-pi-fork="${nid}">从此分叉</button></div>${n.think ? `<details class="pi2-think"${openThink}><summary>思考过程 (${n.think.length} 字)</summary><div style="margin-top:4px;white-space:pre-wrap;">${esc(n.think)}</div></details>` : ""}<div class="pi2-md">${renderMarkdown(n.text)}</div>${sampleBarHtml}${n.showActions ? `<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="pi2-chip" data-pi-jump="card">查看角色卡</button><button type="button" class="pi2-chip" data-pi-act="open-context-sheet">上下文</button>${pendingCount > 0 ? `<button type="button" class="pi2-chip" data-pi-act="open-sheet">审阅暂存 (${pendingCount})</button>` : ""}</div>` : ""}</div>`;
  }

  function renderGroupedNodesHtml(list, pendingCount) {
    const out = [];
    let procBuf = [];
    const flushProc = () => {
      if (!procBuf.length) return;
      const toolNodes = procBuf.filter((x) => x.role === "tool");
      const stepCount = toolNodes.length || procBuf.length;
      const hasPendingAction = procBuf.some(hasUnappliedStagedPatch);
      const digestTitle = summarizeProcessGroup(procBuf);
      const innerHtml = procBuf.map((x) => renderChatNodeHtml(x, pendingCount)).join("");
      out.push(`<details class="pi2-turn-process" data-proc-count="${stepCount}" style="border:1px solid var(--bd);border-radius:10px;background:var(--bg-inset);padding:6px 10px;"${hasPendingAction ? " open" : ""}><summary style="cursor:pointer;font-size:12px;color:var(--tx2);font-weight:600;list-style:none;display:flex;align-items:center;justify-content:space-between;"><span class="pi2-proc-title">${esc(digestTitle)}</span><span style="font-size:11px;color:var(--tx3);">展开详情 ▾</span></summary><div class="pi2-proc-body" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">${innerHtml}</div></details>`);
      procBuf = [];
    };
    for (const n of list) {
      if (n.silentToolCall) continue;
      if (n.role === "tool" || n.isIntermediate) { procBuf.push(n); continue; }
      flushProc();
      out.push(renderChatNodeHtml(n, pendingCount));
    }
    flushProc();
    return out.join("");
  }

  // B1: Keyed & group-aware upsert — collapses consecutive tool/process steps into one <details> and patches existing nodes IN PLACE
  function upsertChatNodeIncremental(node) {
    const scroll = refs.container?.querySelector("#pi2-chat-scroll");
    if (!scroll || !node || node.silentToolCall) return !!scroll;
    scroll.querySelector("#pi2-starter-grid")?.remove();
    const html = renderChatNodeHtml(node);
    if (!html) return true;
    const existing = scroll.querySelector(`[data-node-id="${node.id}"]`);
    if (existing) { existing.outerHTML = html; return true; }
    const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
    const isProc = node.role === "tool" || node.isIntermediate;
    if (isProc) {
      let lastEl = scroll.lastElementChild;
      if (lastEl && lastEl.id === "pi2-stream-card") lastEl = lastEl.previousElementSibling;
      if (lastEl && lastEl.classList?.contains("pi2-turn-process")) {
        const body = lastEl.querySelector(".pi2-proc-body");
        if (body) body.insertAdjacentHTML("beforeend", html);
        const buf = Array.isArray(lastEl._procNodes) ? lastEl._procNodes : [];
        buf.push(node);
        lastEl._procNodes = buf;
        const nextCount = Math.max(buf.filter((x) => x.role === "tool").length, Number(lastEl.dataset.procCount || 0) + (node.role === "tool" ? 1 : 0));
        lastEl.dataset.procCount = String(Math.max(1, nextCount));
        const titleEl = lastEl.querySelector(".pi2-proc-title");
        if (titleEl) titleEl.textContent = summarizeProcessGroup(buf);
        if (hasUnappliedStagedPatch(node)) lastEl.open = true;
      } else {
        scroll.insertAdjacentHTML("beforeend", renderGroupedNodesHtml([node], getCardStaged(state.cardId).length));
        let created = scroll.lastElementChild;
        if (created && created.id === "pi2-stream-card") created = created.previousElementSibling;
        if (created && created.classList?.contains("pi2-turn-process")) created._procNodes = [node];
      }
    } else {
      scroll.insertAdjacentHTML("beforeend", html);
    }
    if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
    return true;
  }

  function renderBranchPopoverHtml() {
    if (!state.branchPopOpen) return "";
    const tree = store.getTree(), leaves = [], children = store.getTreeChildrenMap();
    for (const n of Object.values(tree?.nodes || {})) if (!(children.get(n.id) || []).length) leaves.push(n);
    return `<div id="pi-branch-pop" style="position:absolute;top:54px;left:12px;right:12px;max-width:420px;margin:0 auto;background:var(--bg-card);border:1px solid var(--bd2);border-radius:12px;box-shadow:0 10px 28px rgba(0,0,0,.22);z-index:35;padding:10px;display:flex;flex-direction:column;gap:6px;"><div class="pi2-head-row" style="font-size:12px;font-weight:700;"><span>会话分支 (${leaves.length})</span><button type="button" class="pi2-mini" data-pi-act="close-branch-pop">关闭</button></div>${leaves.map((lf) => `<div class="pi2-head-row" style="padding:6px 8px;border-radius:8px;border:1px solid ${lf.id === tree?.activeId ? "var(--accent)" : "var(--bd)"};font-size:12px;"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(lf.label || lf.role)} · ${esc(ellipsize(lf.text || "", 34))}</span><div style="display:flex;gap:4px;flex-shrink:0;">${lf.id !== tree?.activeId ? `<button type="button" class="pi2-mini" data-pi-checkout="${esc(lf.id)}">切换</button>` : '<span class="pi2-pill ok">当前</span>'}<button type="button" class="pi2-mini" data-pi-fork="${esc(lf.id)}">分叉</button></div></div>`).join("")}</div>`;
  }

  function renderTopBarHtml() {
    const path = store.getActivePath(), branchName = getCurrentBranchLabel(path);
    const branchCount = store.getBranchCount();
    const cardName = state.card?.data?.name || "未绑定角色卡", rev = state.card?.rev ?? 1, pendingCount = getCardStaged(state.cardId).length;
    const nsPrefix = (state.activeNsId && state.activeNsId !== "default") ? `${esc(state.activeNsName)} · ` : "";
    const branchSuffix = (branchCount > 1 || branchName !== "main") ? ` · 分支:${esc(branchName)}` : "";
    const cacheStats = computeBranchCacheStats(store.activeSessionId);
    const cacheBadgeHtml = (cacheStats.cacheRead > 0 || cacheStats.hitPct > 0)
      ? `<span class="pi2-cache-badge" title="Prompt KV-Cache 命中省流统计">省流 ${cacheStats.hitPct}% · 省 ${(cacheStats.cacheRead / 1000).toFixed(1)}k</span>`
      : "";
    return `<div class="pi2-clean-bar"><button type="button" class="pi2-icon-btn" data-pi-act="open-sessions" title="角色卡与对话" aria-label="角色卡与对话"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg></button><div class="pi2-center-stack"><div class="pi2-mode-switch" role="tablist"><button type="button" class="pi2-mode-btn ${state.mobileTab === "chat" ? "active" : ""}" data-pi-nav="chat">对话</button><button type="button" class="pi2-mode-btn ${state.mobileTab === "play" ? "active" : ""}" data-pi-nav="play">试聊</button><button type="button" class="pi2-mode-btn ${state.mobileTab === "card" ? "active" : ""}" data-pi-nav="card">角色卡</button></div><div class="pi2-session-sub" data-pi-act="toggle-branch-pop"><span class="pi2-dot ${state.running ? "busy" : ""}" id="pi2-status-dot" style="display:inline-block;margin-right:4px;"></span>${nsPrefix}${esc(cardName)} v${rev}${branchSuffix} <span style="opacity:.65;">▾</span> <span id="pi2-status-txt">${state.running ? esc(state.runningLabel) : ""}</span>${pendingCount > 0 ? ` · <strong style="color:var(--warn);">待审 ${pendingCount}</strong>` : ""}${cacheBadgeHtml}</div></div><button type="button" class="pi2-icon-btn" data-pi-act="open-pi-settings" title="Pi 设置" aria-label="Pi 设置"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>${renderBranchPopoverHtml()}</div>`;
  }

  function renderPendingAskHtml() {
    const ask = state.pendingAsk;
    if (!ask?.questions?.length) return "";
    const qsHtml = ask.questions.map((q, qi) => {
      const cur = state.askDraft[q.id] || { selected: [], custom: "" };
      const sel = Array.isArray(cur.selected) ? cur.selected : [];
      return `<div style="display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:8px;background:var(--bg-inset);border:1px solid var(--bd);"><div style="font-size:12px;font-weight:650;">${qi + 1}. ${esc(q.question)}${q.allowMultiple ? ' <span style="font-size:10.5px;color:var(--tx3);">（可多选）</span>' : ""}</div>${q.options.length ? `<div style="display:flex;flex-wrap:wrap;gap:5px;">${q.options.map((o, oi) => `<button type="button" class="pi2-mini" data-pi-ask-opt="${esc(q.id)}::${oi}" style="${sel.includes(o.label) ? "background:var(--accent);color:var(--accent-fg);border-color:var(--accent);" : ""}" title="${esc(o.description || "")}">${esc(o.label)}</button>`).join("")}</div>` : ""}<input type="text" class="pi2-inp" data-pi-ask-custom="${esc(q.id)}" value="${esc(cur.custom || "")}" placeholder="自由补充或自定义想法（可选）..." style="font-size:11.5px;padding:4px 8px;" /></div>`;
    }).join("");
    return `<div id="pi2-ask-card" class="pi2-card" style="margin-bottom:6px;padding:10px 12px;border-color:var(--accent);gap:8px;"><div class="pi2-head-row"><strong style="font-size:12.5px;">需要你的拍板 (${ask.questions.length} 题)</strong><button type="button" class="pi2-mini" data-pi-act="ask-skip">跳过，由助手自行拿主意</button></div>${qsHtml}<div class="pi2-row" style="justify-content:flex-end;"><button type="button" class="pi2-send" data-pi-act="ask-submit">提交回答并继续</button></div></div>`;
  }

  function renderQueueStripHtml() {
    if (!state.steeringQueue.length && !state.followupQueue.length) return "";
    const rows = [
      ...state.steeringQueue.map((q, i) => `<div class="pi2-head-row" style="font-size:11.5px;padding:3px 6px;border-radius:6px;background:var(--bg-inset);"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>[纠偏]</strong> ${esc(ellipsize(q, 54))}</span><div style="display:flex;gap:4px;flex-shrink:0;"><button type="button" class="pi2-mini" data-pi-q-pull="steer:${i}">撤回</button><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-q-drop="steer:${i}">删</button></div></div>`),
      ...state.followupQueue.map((q, i) => `<div class="pi2-head-row" style="font-size:11.5px;padding:3px 6px;border-radius:6px;background:var(--bg-inset);"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>[排队]</strong> ${esc(ellipsize(q, 54))}</span><div style="display:flex;gap:4px;flex-shrink:0;"><button type="button" class="pi2-mini" data-pi-q-pull="follow:${i}">撤回</button><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-q-drop="follow:${i}">删</button></div></div>`),
    ];
    return `<div id="pi2-queue-strip" style="display:flex;flex-direction:column;gap:4px;margin-bottom:6px;padding:6px 8px;border:1px solid var(--bd);border-radius:10px;background:var(--bg-card);">${rows.join("")}</div>`;
  }

  function renderHudFeedInnerHtml() {
    const path = store.getActivePath().filter((n) => !n.silentToolCall && n.role !== "sys_delta");
    const tail = path.slice(-8);
    const pendingCount = getCardStaged(state.cardId).length;
    if (!tail.length) return '<div style="font-size:11.5px;color:var(--tx3);padding:8px 2px;">边试聊边说出哪里不自然（如「@play:2 底牌漏得太快」「语气别太客气」），助手会按需读取该楼正文与思考链，改完自动重演对比。</div>';
    return tail.map((n) => {
      if (n.role === "user") return `<div style="align-self:flex-end;max-width:90%;padding:5px 9px;border-radius:11px 11px 3px 11px;background:var(--accent);color:var(--accent-fg);font-size:12px;line-height:1.45;white-space:pre-wrap;">${esc(n.text)}</div>`;
      if (n.role === "tool") return `<div style="font-size:11px;color:var(--tx2);padding:3px 7px;border-radius:6px;background:var(--bg-inset);display:flex;justify-content:space-between;gap:6px;"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(n.toolName || "tool")} · ${esc(n.text)}</span><span class="pi2-pill ${esc(n.statusCls || "ok")}" style="font-size:10px;padding:0 5px;">${esc(n.statusText || "完成")}</span></div>`;
      if (n.role === "system" || n.role === "coedit") return `<div style="font-size:11px;color:var(--tx2);padding:4px 8px;border-radius:7px;background:var(--bg-inset);">${esc(n.text)}</div>`;
      if (n.isIntermediate) return "";
      return `<div style="padding:6px 9px;border-radius:9px;border:1px solid var(--bd);background:var(--bg);font-size:12px;line-height:1.5;">${renderMarkdown(n.text)}</div>`;
    }).join("") + (pendingCount > 0 ? `<div style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;border-radius:8px;background:var(--warn-s);font-size:11.5px;"><span>有 ${pendingCount} 项暂存改动待审</span><button type="button" class="pi2-send" data-pi-act="open-sheet" style="padding:2px 8px;font-size:11px;">审阅写入</button></div>` : "") + renderPendingAskHtml();
  }

  function renderHudFeedOnly() {
    const feed = refs.container?.querySelector("#pi2-hud-feed");
    const pill = refs.container?.querySelector("#pi2-hud-pill-txt");
    const statusEl = refs.container?.querySelector("#pi2-hud-status");
    const sendBtn = refs.container?.querySelector("#pi2-hud-send");
    if (pill) pill.textContent = state.running ? `Agent · ${ellipsize(state.runningLabel, 12)}` : `Agent 联调 · v${state.card?.rev ?? 1}`;
    if (statusEl) statusEl.textContent = state.running ? state.runningLabel : `v${state.card?.rev ?? 1} 就绪`;
    if (sendBtn) sendBtn.textContent = state.running ? "纠偏" : "发给Agent";
    if (feed) {
      feed.innerHTML = renderHudFeedInnerHtml();
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function renderAgentHudHtml() {
    const rev = state.card?.rev ?? 1;
    if (!state.agentHudOpen) {
      return `<div class="pi2-hud-anchor"><button type="button" class="pi2-hud-pill" data-pi-act="toggle-agent-hud" title="展开右上角非模态 Agent 联调小窗"><span class="pi2-dot ${state.running ? "busy" : ""}"></span><span id="pi2-hud-pill-txt">${state.running ? `Agent · ${esc(ellipsize(state.runningLabel, 12))}` : `Agent 联调 · v${rev}`}</span></button></div>`;
    }
    return `<div class="pi2-hud-anchor"><div class="pi2-hud-box" role="region" aria-label="右上角非模态 Agent 联调小窗">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;background:var(--bg-inset);border-bottom:1px solid var(--bd);flex-shrink:0;">
        <span style="font-size:12px;font-weight:700;display:inline-flex;align-items:center;gap:5px;"><span class="pi2-dot ${state.running ? "busy" : ""}"></span><span>Agent 联调</span><span id="pi2-hud-status" class="mono" style="font-size:10.5px;color:var(--tx3);font-weight:500;">${state.running ? esc(state.runningLabel) : `v${rev} 就绪`}</span></span>
        <div style="display:flex;gap:4px;">
          <button type="button" class="pi2-mini" data-pi-nav="chat" style="padding:2px 7px;font-size:11px;">全屏</button>
          <button type="button" class="pi2-mini" data-pi-act="toggle-agent-hud" style="padding:2px 7px;font-size:11px;">收起</button>
        </div>
      </div>
      <div id="pi2-hud-feed" style="flex:1;min-height:0;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:6px;">${renderHudFeedInnerHtml()}</div>
      <div style="padding:6px 8px;border-top:1px solid var(--bd);background:var(--bg-card);display:flex;gap:6px;align-items:flex-end;flex-shrink:0;">
        <textarea id="pi-hud-input" rows="2" placeholder="直接说哪一楼不对劲，助手会按需读取正文与思考链并改卡重演..." style="flex:1;resize:none;padding:5px 8px;border-radius:9px;border:1px solid var(--bd2);background:var(--bg);color:var(--tx);font-size:12px;line-height:1.4;outline:none;">${esc(state.inputDraft)}</textarea>
        <div style="display:flex;flex-direction:column;gap:4px;">
          ${state.running ? '<button type="button" class="pi2-mini" data-pi-act="abort" style="padding:3px 8px;font-size:11px;color:var(--err);">停</button>' : ""}
          <button type="button" class="pi2-send" id="pi2-hud-send" data-pi-act="hud-send" style="padding:5px 10px;font-size:11.5px;white-space:nowrap;">${state.running ? "纠偏" : "发给Agent"}</button>
        </div>
      </div>
    </div></div>`;
  }

  function renderPlaytestFloorsInnerHtml() {
    const ps = playtest.state, d = state.card?.data || {}, charName = d.name || "角色";
    const openings = playtest.getOpeningTexts(d);
    const floorsHtml = ps.floors.map((fl, fIdx) => {
      const isEditing = state.playEditingFloor === fIdx;
      if (fl.role === "user") {
        const metaRow = `<div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--tx3);padding:0 2px;"><span>#${fl.floor} · ${esc(ps.config.userName || "旅行者")}</span><button type="button" data-pi-play-edit="${fIdx}" style="background:none;border:none;padding:0;font-size:11px;color:var(--tx3);cursor:pointer;">编辑</button><button type="button" data-pi-play-del="${fIdx}" style="background:none;border:none;padding:0;font-size:11px;color:var(--tx3);cursor:pointer;">删除</button></div>`;
        const bodyBlock = isEditing
          ? `<div class="pi2-card" style="width:min(320px,84vw);padding:8px 10px;gap:6px;"><textarea id="pi2-play-edit-ta" class="pi2-ta" rows="3" style="color:var(--tx);background:var(--bg);">${esc(state.playEditingText)}</textarea><div style="display:flex;gap:5px;justify-content:flex-end;"><button type="button" class="pi2-mini" data-pi-act="play-edit-cancel">取消</button><button type="button" class="pi2-send" data-pi-play-edit-save="${fIdx}" style="padding:2px 10px;font-size:11.5px;">保存</button></div></div>`
          : `<div class="pi2-user" style="padding:7px 12px;max-width:100%;width:fit-content;"><div class="pi2-pre">${esc(fl.text)}</div></div>`;
        return `<div class="pi2-play-user-row" data-play-floor="${fl.floor}" style="align-self:flex-end;max-width:84%;display:flex;flex-direction:column;align-items:flex-end;gap:3px;">${metaRow}${bodyBlock}</div>`;
      }
      const vIdx = fl.activeIdx || 0, ver = fl.versions?.[vIdx] || fl.versions?.[0] || {};
      const verTotal = fl.versions?.length || 1;
      const nonConstHits = (ver.hitEntries || []).filter((h) => !h.constant);
      const constHits = (ver.hitEntries || []).filter((h) => h.constant);
      const thinkKey = `${fl.id}:${ver.id}`, showTh = state.playExpandedThink.has(thinkKey), showHi = state.playExpandedHits.has(thinkKey);
      const greetSwitchHtml = (fl.isOpening && openings.length > 1)
        ? `<span style="display:inline-flex;align-items:center;gap:3px;"><button type="button" class="pi2-mini" data-pi-play-greet="-1" style="padding:1px 5px;">‹</button><span class="mono" style="font-size:10.5px;">开场 ${ps.greetingIdx + 1}/${openings.length}</span><button type="button" class="pi2-mini" data-pi-play-greet="1" style="padding:1px 5px;">›</button></span>`
        : "";
      const verSwitchHtml = verTotal > 1
        ? `<span class="pi2-pill accent" style="padding:1px 6px;gap:5px;"><button type="button" data-pi-play-ver="${fIdx}:-1" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;font-weight:700;">‹</button><span>${vIdx + 1}/${verTotal} ${esc(ver.label || "")}</span><button type="button" data-pi-play-ver="${fIdx}:1" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;font-weight:700;">›</button></span>`
        : `<span class="mono" style="font-size:10.5px;color:var(--tx3);">v${ver.cardRev || state.card?.rev || 1}</span>`;
      const topTplHtml = Array.isArray(ver.uiTemplateBlocks?.top) && ver.uiTemplateBlocks.top.length ? ver.uiTemplateBlocks.top.join("") : "";
      const botTplHtml = Array.isArray(ver.uiTemplateBlocks?.bottom) && ver.uiTemplateBlocks.bottom.length ? ver.uiTemplateBlocks.bottom.join("") : "";
      return `<div class="pi2-card" data-play-floor="${fl.floor}" style="gap:8px;">
        <div class="pi2-meta" style="flex-wrap:wrap;">
          <span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="pi2-tag">#${fl.floor}</span><strong>${esc(charName)}</strong>${verSwitchHtml}${greetSwitchHtml}</span>
          <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;">
            ${!fl.isOpening ? `<button type="button" class="pi2-mini" data-pi-play-replay="${fIdx}" style="padding:2px 6px;font-size:11px;" title="用最新卡片重演此楼">重演</button>` : ""}
            <button type="button" class="pi2-mini" data-pi-play-edit="${fIdx}" style="padding:2px 6px;font-size:11px;">编辑</button>
            ${fIdx > 0 ? `<button type="button" class="pi2-mini" data-pi-play-del="${fIdx}" style="padding:2px 6px;font-size:11px;color:var(--err);">删除</button>` : ""}
            <button type="button" class="pi2-mini" data-pi-play-ask="${fl.floor}" style="padding:2px 7px;font-size:11px;color:var(--accent);font-weight:600;">@此楼找Agent改</button>
          </div>
        </div>
        ${topTplHtml}
        ${isEditing
          ? `<div style="display:flex;flex-direction:column;gap:6px;"><textarea id="pi2-play-edit-ta" class="pi2-ta" rows="5">${esc(state.playEditingText)}</textarea><div style="display:flex;gap:5px;justify-content:flex-end;"><button type="button" class="pi2-mini" data-pi-act="play-edit-cancel">取消</button><button type="button" class="pi2-send" data-pi-play-edit-save="${fIdx}" style="padding:3px 12px;font-size:12px;">保存修改</button></div></div>`
          : `<div class="pi2-play-rendered" style="font-size:14px;line-height:1.72;word-break:break-word;">${ver.renderedHtml || esc(ver.text || "")}</div>`}
        ${botTplHtml}
        ${(ver.think || (ver.hitEntries && ver.hitEntries.length) || ver.uiDiff) ? `<div style="display:flex;gap:6px;flex-wrap:wrap;padding-top:4px;border-top:1px dashed var(--bd);">
          ${ver.think ? `<button type="button" class="pi2-pill ${showTh ? "accent" : ""}" data-pi-play-think="${esc(thinkKey)}" style="cursor:pointer;">思考链 ${ver.think.length}字 ${showTh ? "▴" : "▾"}</button>` : ""}
          ${(ver.hitEntries && ver.hitEntries.length) ? `<button type="button" class="pi2-pill ${nonConstHits.length ? "ok" : ""}" data-pi-play-hits="${esc(thinkKey)}" style="cursor:pointer;">触发 ${nonConstHits.length}条动态${constHits.length ? `+${constHits.length}常驻` : ""} ${showHi ? "▴" : "▾"}</button>` : ""}
          ${ver.uiDiff ? `<span class="pi2-pill accent">已更新UI变量</span>` : ""}
        </div>` : ""}
        ${showTh && ver.think ? `<pre class="mono" style="margin:0;padding:8px 10px;border-radius:8px;background:var(--bg-inset);border:1px solid var(--bd);font-size:11.5px;line-height:1.5;max-height:220px;overflow:auto;white-space:pre-wrap;color:var(--tx2);">${esc(ver.think)}</pre>` : ""}
        ${showHi && ver.hitEntries?.length ? `<div style="padding:6px 9px;border-radius:8px;background:var(--bg-inset);font-size:11.5px;color:var(--tx2);display:flex;flex-direction:column;gap:3px;">${ver.hitEntries.map((h) => `<div>• <strong>${esc(h.comment)}</strong> (${esc(h.position)}) ${h.constant ? '<span style="color:var(--tx3);">[常驻]</span>' : `命中词：<code>${esc((h.matchedKeys || []).join("、"))}</code>`}</div>`).join("")}</div>` : ""}
      </div>`;
    }).join("");

    const streamHtml = ps.running ? `<div class="pi2-card" style="border-color:var(--accent);"><div class="pi2-meta"><span><span class="pi2-tag">RP-Hub</span>试聊生成中${ps.streamingThink ? ` · 思考 ${ps.streamingThink.length}字` : ""}…</span><button type="button" class="pi2-mini" data-pi-act="play-abort" style="color:var(--err);">中止</button></div>${ps.streamingThink ? `<div class="mono" style="padding:6px 8px;border-radius:7px;background:var(--bg-inset);font-size:11px;max-height:100px;overflow:auto;white-space:pre-wrap;color:var(--tx3);">${esc(ps.streamingThink.slice(-1200))}</div>` : ""}<div style="font-size:13.5px;line-height:1.65;white-space:pre-wrap;">${esc(ps.streamingText || "…")}</div></div>` : "";
    const cr = ps.lastClinicReport;
    const clinicHtml = cr ? `<details class="pi2-card pi2-clinic-card" id="pi2-clinic-report" style="padding:8px 11px;">
      <summary style="cursor:pointer;list-style:none;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">体检 · ${cr.turnsCompleted} 轮 · 触发 ${cr.triggeredEntryCount}/${cr.totalDynamicEntryCount} 动态世界书</span>
        <span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;">
          <span class="pi2-pill ${(cr.formatIssues?.length || cr.slopHits?.count) ? "warn" : "ok"}">${(cr.formatIssues?.length || cr.slopHits?.count) ? `${(cr.formatIssues?.length || 0) + (cr.slopHits?.count || 0)} 处待优化` : "状态良好"}</span>
          <button type="button" class="pi2-send" data-pi-act="play-clinic-to-agent" style="padding:2px 8px;font-size:11px;">发给 Agent 修卡</button>
        </span>
      </summary>
      <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--tx2);">
        <div>${esc(cr.summary || "")}</div>
        ${cr.untriggeredEntries?.length ? `<div><strong>未触发动态世界书 (${cr.untriggeredEntries.length})：</strong>${esc(cr.untriggeredEntries.slice(0, 8).join("、"))}${cr.untriggeredEntries.length > 8 ? "…" : ""}</div>` : ""}
        ${cr.formatIssues?.length ? `<div style="color:var(--err);"><strong>格式问题：</strong>${esc(cr.formatIssues.slice(0, 5).join("；"))}</div>` : ""}
        ${cr.slopHits?.count ? `<div style="color:var(--warn);"><strong>AI 套话命中 (${cr.slopHits.count})：</strong>${esc((cr.slopHits.examples || []).join("、"))}</div>` : ""}
      </div>
    </details>` : "";
    const uiVarKeys = Object.keys(ps.uiVars || {});
    const uiVarHtml = uiVarKeys.length ? `<details class="pi2-card" style="padding:7px 10px;"><summary style="cursor:pointer;font-size:12px;font-weight:650;">当前 UI 模板变量快照 (${uiVarKeys.length})</summary><pre class="mono" style="margin:6px 0 0;font-size:11px;white-space:pre-wrap;color:var(--tx2);">${esc(JSON.stringify(ps.uiVars, null, 2))}</pre></details>` : "";
    return clinicHtml + uiVarHtml + floorsHtml + streamHtml;
  }

  function renderPendingInteractionHtml() {
    const p = String(state.playPendingInteraction || "").trim();
    if (!p) return "";
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;margin-bottom:6px;border-radius:10px;background:var(--accent-soft);border:1px solid var(--accent);font-size:12px;">
      <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>待发送交互：</strong>${esc(p)}</span>
      <span style="display:inline-flex;gap:5px;flex-shrink:0;">
        <button type="button" class="pi2-send" data-pi-act="play-send-pending" style="padding:2px 8px;font-size:11px;">立即发送</button>
        <button type="button" class="pi2-mini" data-pi-act="play-dismiss-pending" style="padding:2px 6px;font-size:11px;">×</button>
      </span>
    </div>`;
  }

  function renderPlaytestAreaOnly() {
    const flBox = refs.container?.querySelector("#pi2-play-scroll");
    const noticeBox = refs.container?.querySelector("#pi2-play-hotbar");
    const pendingBox = refs.container?.querySelector("#pi2-play-pending-bar");
    const sendBtn = refs.container?.querySelector("#pi2-play-send");
    if (noticeBox) {
      const hn = playtest.state.hotReloadNotice;
      noticeBox.style.display = hn ? "flex" : "none";
      if (hn) noticeBox.innerHTML = `<span>已热重载卡片 <strong>v${hn.rev}</strong>（正则已即时刷新，新设定已在上下文就绪）</span><button type="button" class="pi2-mini" data-pi-act="play-dismiss-notice" style="padding:1px 6px;">知道了</button>`;
    }
    if (pendingBox) pendingBox.innerHTML = renderPendingInteractionHtml();
    if (sendBtn) sendBtn.textContent = playtest.state.running ? "生成中…" : "发送试聊";
    if (flBox) {
      const nearBottom = flBox.scrollHeight - flBox.scrollTop - flBox.clientHeight < 120;
      flBox.innerHTML = renderPlaytestFloorsInnerHtml();
      if (nearBottom || playtest.state.running) flBox.scrollTop = flBox.scrollHeight;
    }
  }

  function renderPlaytestStageHtml() {
    if ((!playtest.state.floors.length || playtest.state.cardId !== state.cardId) && state.card) {
      playtest.ensureCardLoaded(state.card).catch(() => {});
    }
    const cfg = playtest.state.config, onCnt = RPHUB_PLAYTEST_PRESET_META.filter((m) => cfg.presets?.[m.key]).length;
    const povLabel = cfg.pov === "second" ? "二人称(你)" : cfg.pov === "third" ? "三人称" : "随原卡";
    const hn = playtest.state.hotReloadNotice;
    const presetDrawerHtml = state.playPresetBarOpen ? `<div style="padding:8px 12px;background:var(--bg-card);border-bottom:1px solid var(--bd);display:flex;flex-direction:column;gap:7px;flex-shrink:0;">
      <div class="pi2-head-row" style="flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-size:11.5px;color:var(--tx2);">玩家名</span>
          <input id="pi2-play-username" class="pi2-inp" value="${esc(cfg.userName)}" style="width:96px;padding:3px 7px;font-size:12px;" />
          <button type="button" class="pi2-mini" data-pi-act="play-cycle-pov">视角：${povLabel}</button>
          <button type="button" class="pi2-mini ${cfg.autoReplayOnPatch ? "accent" : ""}" data-pi-act="play-toggle-autoreplay" style="${cfg.autoReplayOnPatch ? "color:var(--accent);font-weight:650;" : ""}">改卡自动对比：${cfg.autoReplayOnPatch ? "开" : "关"}</button>
        </div>
        <div style="display:flex;gap:4px;">
          <button type="button" class="pi2-mini" data-pi-act="play-preset-all">RP-Hub全开</button>
          <button type="button" class="pi2-mini" data-pi-act="play-preset-bare">仅裸卡</button>
        </div>
      </div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;">${RPHUB_PLAYTEST_PRESET_META.map((m) => { const on = !!cfg.presets?.[m.key]; return `<button type="button" class="pi2-pill ${on ? "accent" : ""}" data-pi-play-preset="${m.key}" style="cursor:pointer;">${on ? "✓ " : ""}${esc(m.label)}</button>`; }).join("")}</div>
    </div>` : "";
    const personaDrawerHtml = state.playPersonaOpen ? `<div style="padding:8px 12px;background:var(--bg-card);border-bottom:1px solid var(--bd);display:flex;flex-direction:column;gap:6px;flex-shrink:0;">
      <div class="pi2-head-row" style="gap:8px;">
        <span style="font-size:12px;font-weight:650;">User 人设配置</span>
        <button type="button" class="pi2-mini" data-pi-act="play-toggle-persona">收起</button>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:11.5px;color:var(--tx2);">称呼</span>
        <input id="pi2-play-username" class="pi2-inp" value="${esc(cfg.userName)}" placeholder="旅行者" style="width:120px;padding:3px 7px;font-size:12px;" />
      </div>
      <textarea id="pi2-play-userdesc" class="pi2-ta" rows="2" placeholder="填写玩家身份、外貌、性格或与角色的关系（将注入 [User Info] Description）...">${esc(cfg.userDesc || "")}</textarea>
    </div>` : "";

    return `<div id="pi2-topbar-slot">${renderTopBarHtml()}</div><div class="pi2-play-stage">
      <div class="pi2-play-subbar">
        <button type="button" class="pi2-mini" data-pi-act="play-toggle-presets" style="flex-shrink:0;white-space:nowrap;">预设 ${onCnt}/${RPHUB_PLAYTEST_PRESET_META.length} ${state.playPresetBarOpen ? "▴" : "▾"}</button>
        <button type="button" class="pi2-mini ${state.playPersonaOpen ? "accent" : ""}" data-pi-act="play-toggle-persona" style="flex-shrink:0;white-space:nowrap;">人设 (${esc(cfg.userName || "旅行者")}) ${state.playPersonaOpen ? "▴" : "▾"}</button>
        <button type="button" class="pi2-mini" data-pi-act="play-auto-clinic" style="flex-shrink:0;white-space:nowrap;" ${playtest.state.clinicRunning ? "disabled" : ""}>${playtest.state.clinicRunning ? "体检中…" : "试玩体检"}</button>
        <button type="button" class="pi2-mini" data-pi-act="play-reset" style="flex-shrink:0;white-space:nowrap;">重开</button>
      </div>
      ${presetDrawerHtml}
      ${personaDrawerHtml}
      <div id="pi2-play-hotbar" style="display:${hn ? "flex" : "none"};align-items:center;justify-content:space-between;gap:8px;padding:5px 12px;background:var(--ok-s);color:var(--ok);font-size:11.5px;flex-shrink:0;">${hn ? `<span>已热重载卡片 <strong>v${hn.rev}</strong>（正则已即时刷新，新设定已在上下文就绪）</span><button type="button" class="pi2-mini" data-pi-act="play-dismiss-notice" style="padding:1px 6px;">知道了</button>` : ""}</div>
      ${renderAgentHudHtml()}
      <div class="pi2-scroll" id="pi2-play-scroll" style="padding-top:14px;">${renderPlaytestFloorsInnerHtml()}</div>
      <div class="pi2-composer-wrap"><div id="pi2-play-pending-bar">${renderPendingInteractionHtml()}</div><div class="pi2-composer" style="flex-direction:row;align-items:flex-end;gap:8px;">
        <textarea id="pi2-play-input" rows="2" placeholder="以「${esc(cfg.userName || "旅行者")}」身份输入行动或台词进行真实 RP-Hub 试聊..." style="flex:1;">${esc(state.playInputDraft)}</textarea>
        <button type="button" class="pi2-send" id="pi2-play-send" data-pi-act="play-send" style="white-space:nowrap;padding:7px 14px;">${playtest.state.running ? "生成中…" : "发送试聊"}</button>
      </div></div>
    </div>`;
  }

  function renderBranchSyncBannerHtml() {
    const b = state.pendingBranchSync;
    if (!b || !b.snapId) return "";
    return `<div style="padding:7px 12px;border-bottom:1px solid var(--bd);background:var(--accent-soft);font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;"><span>分支「${esc(b.label)}」绑定了历史卡片快照${b.cardRev ? ` (v${b.cardRev})` : ""}，是否同步？</span><div style="display:flex;gap:6px;"><button type="button" class="pi2-send" data-pi-act="branch-sync-apply" style="padding:2px 10px;font-size:11.5px;">同步卡片状态</button><button type="button" class="pi2-mini" data-pi-act="branch-sync-dismiss">保持当前卡片</button></div></div>`;
  }

  const PINNED_SKILL_CAPSULES = [
    { id: "card-persona-voice", label: "去八股轻小说" },
    { id: "worldbook-architecture", label: "多幕钥匙主线" },
    { id: "scifi-system-terminal", label: "科幻/系统面板" },
    { id: "rphub-ecosystem", label: "NSFW反差张力" },
    { id: "card-audit-clinic", label: "灯塔过审体检" },
  ];

  function renderSkillCapsulesHtml() {
    const pinned = new Set(Array.isArray(state.pinnedSkills) ? state.pinnedSkills : []);
    const pacingBtn = `<button type="button" class="pi2-cap ${state.pacingMode === "sample" ? "active" : ""}" data-pi-act="toggle-pacing" title="切换创作节奏：先打样确认 / 一路做完">节奏: ${state.pacingMode === "sample" ? "先打样确认" : "一路做完"}</button>`;
    return `<div class="pi2-skill-capsules" id="pi2-skill-capsules">${pacingBtn}${PINNED_SKILL_CAPSULES.map((c) => `<button type="button" class="pi2-cap ${pinned.has(c.id) ? "active" : ""}" data-pi-pin-skill="${esc(c.id)}" title="挂载/取消技能胶囊：${esc(c.id)}">${pinned.has(c.id) ? "✓ " : ""}${esc(c.label)}</button>`).join("")}</div>`;
  }

  function renderEmptyStarterCardsHtml() {
    const cards = [
      { id: "new_card", title: "从零构思新角色", desc: "自动开启「先打样确认」节奏，填入角色题材与核心反差模板，边确认文风边扩写。" },
      { id: "audit_refresh", title: "旧卡体检与去八股焕新", desc: "自动挂载灯塔过审体检胶囊，一次排查 RP-Hub 协议、四色死词条与 AI 套话。" },
      { id: "novel_split", title: "挂载长篇小说/设定集拆卡", desc: "结合参考资料库 TXT/MD，利用 BM25 + 向量混合检索零幻觉提取人物与世界书。" },
      { id: "status_ui", title: "定制交互状态栏与正则美化", desc: "挂载科幻/系统面板胶囊，定制 uiTemplates 交互变量并支持 390px 沙盒预览。" },
    ];
    return `<div class="pi2-starter-wrap" id="pi2-starter-grid"><div style="text-align:center;font-size:12.5px;color:var(--tx2);font-weight:600;">选择一个起手场景，或直接在下方输入想法</div><div class="pi2-starter-grid">${cards.map((c) => `<button type="button" class="pi2-starter-card" data-pi-starter="${c.id}"><span class="pi2-starter-title">${esc(c.title)}</span><span class="pi2-starter-desc">${esc(c.desc)}</span></button>`).join("")}</div></div>`;
  }

  function renderPlanBarHtml() {
    if (!state.planSteps.length) return "";
    const doneCnt = state.planSteps.filter((s) => s.status === "completed").length;
    return `<div style="padding:7px 12px;border-bottom:1px solid var(--bd);background:var(--bg-card);font-size:12px;"><div class="pi2-head-row" style="margin-bottom:${state.planCollapsed ? "0" : "4px"};"><button type="button" data-pi-act="toggle-plan-collapse" style="background:none;border:none;padding:0;color:var(--tx);font-weight:700;font-size:12px;cursor:pointer;">改卡步骤 (${doneCnt}/${state.planSteps.length}) ${state.planCollapsed ? "▸" : "▾"}</button><button type="button" class="pi2-mini" data-pi-cmd="/plan clear">清空</button></div>${state.planCollapsed ? "" : state.planSteps.map((s, idx) => `<div data-pi-plan-toggle="${idx}" style="padding:2px 0;cursor:pointer;color:${s.status === "completed" ? "var(--tx3)" : "var(--tx)"};${s.status === "completed" ? "text-decoration:line-through;" : ""}">${s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]"} ${esc(s.step)}</div>`).join("")}</div>`;
  }

  function renderStatusPillsAndCapsulesHtml() {
    const tk = computeContextBreakdown(), pendingCount = getCardStaged(state.cardId).length;
    const pinnedCount = Array.isArray(state.pinnedSkills) ? state.pinnedSkills.length : 0;
    const activeCapsCount = pinnedCount + (state.pacingMode === "sample" ? 1 : 0);
    const capPill = `<button type="button" class="pi2-pill ${state.capsulesOpen || activeCapsCount ? "accent" : ""}" data-pi-act="toggle-capsules">风格胶囊${activeCapsCount ? ` (${activeCapsCount})` : ""} ${state.capsulesOpen ? "▴" : "▾"}</button>`;
    return `<div class="pi2-status-pills"><button type="button" class="pi2-pill" data-pi-act="cycle-model">${esc(state.activeModel || "默认模型")} ▾</button><button type="button" class="pi2-pill ${state.approvalMode === "auto-edit" ? "accent" : ""}" id="pi2-pill-mode" data-pi-cycle-mode="1">${esc(modeLabelOf(state.approvalMode))} ▾</button><button type="button" class="pi2-pill" id="pi2-pill-ctx" data-pi-act="open-context-sheet">上下文 ${tk.pct}%</button>${capPill}<button type="button" class="pi2-pill" data-pi-act="quick-lighthouse-audit">过审体检</button>${pendingCount ? `<button type="button" class="pi2-pill warn" data-pi-act="open-sheet">待审 ${pendingCount}</button>` : ""}</div>${state.capsulesOpen ? renderSkillCapsulesHtml() : ""}`;
  }

  function renderGlobalGrantHtml() {
    return state.pendingGlobalGrant ? `<div class="pi2-card" style="margin-top:6px;padding:8px 10px;border-color:var(--accent);"><div style="font-size:12px;font-weight:600;">需要允许${state.pendingGlobalGrant.scope === "write" ? "修改全局通用配置" : "参考其他系列的角色卡"}</div><div style="font-size:11.5px;color:var(--tx2);">${esc(state.pendingGlobalGrant.reason)}</div><div class="pi2-row" style="margin-top:4px;"><button type="button" class="pi2-send" data-pi-act="approve-global-grant">允许</button><button type="button" class="pi2-mini" data-pi-act="deny-global-grant">暂不允许</button></div></div>` : "";
  }

  function renderDesktopSecondaryHtml() {
    return `<div class="pi2-desk-tabs">${[["card", "角色卡"], ["context", "上下文"]].map(([k, l]) => `<button type="button" class="pi2-desk-tab ${state.deskRightTab === k ? "active" : ""}" data-pi-desk="${k}">${l}</button>`).join("")}</div><div style="flex:1;min-height:0;display:flex;flex-direction:column;">${state.deskRightTab === "context" ? `<div class="pi2-scroll">${renderContextBodyHtml()}</div>` : renderCardHtml()}</div>`;
  }

  function syncLiveChrome({ refreshSecondary = false } = {}) {
    if (!refs.container) return;
    const setSlot = (sel, html) => {
      const el = refs.container.querySelector(sel);
      if (el) el.innerHTML = html;
    };
    setSlot("#pi2-topbar-slot", renderTopBarHtml());
    setSlot("#pi2-branch-banner-slot", renderBranchSyncBannerHtml());
    setSlot("#pi2-plan-slot", renderPlanBarHtml());
    setSlot("#pi2-queue-slot", renderQueueStripHtml());
    setSlot("#pi2-ask-slot", renderPendingAskHtml());
    setSlot("#pi2-pills-slot", renderStatusPillsAndCapsulesHtml());
    setSlot("#pi2-grant-slot", renderGlobalGrantHtml());
    if (refreshSecondary && isDesktop() && refs.secondary) {
      const ae = typeof document !== "undefined" ? document.activeElement : null;
      const editingSecondary = Boolean(ae && refs.secondary.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName));
      if (!editingSecondary) {
        const prevScroll = refs.secondary.querySelector(".pi2-scroll")?.scrollTop ?? 0;
        refs.secondary.innerHTML = renderDesktopSecondaryHtml();
        const nextScroll = refs.secondary.querySelector(".pi2-scroll");
        if (nextScroll) nextScroll.scrollTop = prevScroll;
      }
    }
  }

  function renderChatHtml() {
    const path = store.getActivePath(), pendingCount = getCardStaged(state.cardId).length;
    const visibleTurns = path.filter((n) => !n.silentToolCall && n.role !== "sys_delta");
    const nodesHtml = visibleTurns.length === 0 ? renderEmptyStarterCardsHtml() : renderGroupedNodesHtml(path, pendingCount);
    return `<div id="pi2-topbar-slot">${renderTopBarHtml()}</div><div id="pi2-branch-banner-slot">${renderBranchSyncBannerHtml()}</div><div id="pi2-plan-slot">${renderPlanBarHtml()}</div><div class="pi2-scroll" id="pi2-chat-scroll">${nodesHtml}</div>
      ${state.chatAgentsOpen ? (() => { const curDraft = state.agentsScope === "global" ? state.agentsDraftGlobal : state.agentsScope === "ns" ? state.agentsDraftNs : state.agentsDraftCard; const warnColor = curDraft.length > AGENTS_MAX_CHARS ? "var(--err)" : curDraft.length >= AGENTS_WARN_CHARS ? "var(--warn)" : "var(--tx3)"; return `<div style="padding:8px 12px;border-top:1px solid var(--bd);background:var(--bg-card);display:flex;flex-direction:column;gap:6px;"><div class="pi2-head-row" style="font-size:12px;"><strong>写卡偏好与铁律</strong><div style="display:flex;gap:4px;"><button type="button" class="pi2-mini" data-pi-agents-scope="card">当前卡</button><button type="button" class="pi2-mini" data-pi-agents-scope="ns">同系列</button><button type="button" class="pi2-mini" data-pi-agents-scope="global">全局通用</button><button type="button" class="pi2-mini" data-pi-act="toggle-chat-agents">收起</button></div></div><textarea id="pi2-chat-agents-md" class="pi2-ta" rows="3" placeholder="写下你对文风、禁词、人设底线或格式的要求...">${esc(curDraft)}</textarea><div class="pi2-head-row"><span style="font-size:11px;color:${warnColor};">${curDraft.length}/${AGENTS_MAX_CHARS} 字</span><button type="button" class="pi2-send" data-pi-act="save-chat-agents" style="padding:3px 12px;">保存</button></div></div>`; })() : ""}
      <div class="pi2-composer-wrap"><div id="pi2-queue-slot">${renderQueueStripHtml()}</div><div id="pi2-ask-slot">${renderPendingAskHtml()}</div><div id="pi-slash-menu" style="display:none;position:absolute;left:10px;right:10px;bottom:100%;margin-bottom:4px;background:var(--bg-card);border:1px solid var(--bd2);border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.18);max-height:240px;overflow-y:auto;z-index:30;padding:4px;"></div><div id="pi-at-menu" style="display:none;position:absolute;left:10px;right:10px;bottom:100%;margin-bottom:4px;background:var(--bg-card);border:1px solid var(--bd2);border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.18);max-height:240px;overflow-y:auto;z-index:31;padding:4px;"></div>
      <div id="pi2-pills-slot">${renderStatusPillsAndCapsulesHtml()}</div>
      <div class="pi2-composer"><textarea id="pi-input" rows="2" placeholder="直接输入创作想法或修改要求；输入 / 用命令，输入 @ 引用字段、世界书或试聊楼层...">${esc(state.inputDraft)}</textarea><div class="pi2-head-row"><div style="display:flex;gap:5px;"><button type="button" class="pi2-mini mono" data-pi-slash-toggle="1">/ 命令</button><button type="button" class="pi2-mini mono" data-pi-at-toggle="1">@ 引用</button><button type="button" class="pi2-mini" data-pi-act="toggle-chat-agents">创作偏好</button></div><div style="display:flex;gap:6px;"><button type="button" class="pi2-mini" id="pi2-abort-btn" data-pi-act="abort" style="${state.running ? "" : "display:none;"}">中止</button><button type="button" class="pi2-send" id="pi2-send-btn" data-pi-act="send">${state.running ? "纠偏" : "发送"}</button></div></div></div>
      <div id="pi2-grant-slot">${renderGlobalGrantHtml()}</div></div>`;
  }

  // A5: Worldbook UI Editor aligned to stable UID!
  function renderWorldbookListHtml(wi) {
    const q = state.wiQuery.trim().toLowerCase();
    const matched = wi.map((w, idx) => ({ w, idx, wUid: ensureStableUid(w, "wb") })).filter(({ w }) => (!state.wiOnlyEnabled || w.enabled !== false) && (!q || String(w.comment || w.name || "").toLowerCase().includes(q) || (w.keys || []).some((k) => String(k).toLowerCase().includes(q)) || String(w.content || "").toLowerCase().includes(q)));
    if (!matched.length) return '<div style="text-align:center;color:var(--tx3);padding:24px 0;font-size:12px;">暂无匹配的世界书条目</div>';
    const totalPages = Math.max(1, Math.ceil(matched.length / state.wiPageSize));
    state.wiPage = Math.max(1, Math.min(totalPages, state.wiPage));
    const dis = 'disabled style="opacity:0.4;pointer-events:none;"';
    return matched.slice((state.wiPage - 1) * state.wiPageSize, state.wiPage * state.wiPageSize).map(({ w, idx, wUid }) => state.editingWiUid === wUid
      ? `<div class="pi2-card"><div class="pi2-editor" style="border-top:none;padding:0;background:transparent;"><input type="text" id="pi2-wi-comment" value="${esc(w.comment || w.name || "")}" placeholder="条目标题" /><input type="text" id="pi2-wi-keys" value="${esc((w.keys || []).join(", "))}" placeholder="关键词（逗号分隔）" /><textarea id="pi2-wi-content" rows="4">${esc(w.content || "")}</textarea><div style="display:flex;justify-content:flex-end;gap:6px;"><button type="button" class="pi2-mini" data-pi-act="wi-cancel">取消</button><button type="button" class="pi2-send" data-pi-wi-save-uid="${esc(wUid)}">保存并同步 Pi</button></div></div></div>`
      : `<div class="pi2-card" style="gap:5px;padding:10px 12px;"><div class="pi2-head-row"><strong style="font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(w.comment || w.name || `条目 #${idx + 1}`)}</strong><div style="display:flex;gap:4px;flex-shrink:0;"><button type="button" class="pi2-mini mono" data-pi-mention="@wi:${esc(wUid)}" title="带入对话引用">@</button><button type="button" class="pi2-mini" data-pi-wi-edit-uid="${esc(wUid)}">编辑</button><button type="button" class="pi2-pill ${w.enabled !== false ? "ok" : ""}" data-pi-wi-toggle-uid="${esc(wUid)}">${w.enabled !== false ? "已启用" : "已禁用"}</button></div></div><div style="font-size:11px;color:var(--tx3);">${esc(posLabel(w.position, w.depth))} · 优先级 ${w.order ?? 100} · ${esc(ellipsize((w.keys || []).join("、") || "无关键词", 42))}</div><div style="font-size:12px;color:var(--tx2);line-height:1.45;">${esc(ellipsize(w.content || "（空内容）", 110))}</div></div>`
    ).join("") + (totalPages > 1 ? `<div class="pi2-head-row" style="padding:4px 2px;font-size:12px;color:var(--tx2);"><button type="button" class="pi2-mini" data-pi-wi-page="${state.wiPage - 1}" ${state.wiPage <= 1 ? dis : ""}>上一页</button><span>第 ${state.wiPage} / ${totalPages} 页</span><button type="button" class="pi2-mini" data-pi-wi-page="${state.wiPage + 1}" ${state.wiPage >= totalPages ? dis : ""}>下一页</button></div>` : "");
  }

  function renderCardHtml() {
    const d = state.card?.data || {}, wi = Array.isArray(d.worldInfo) ? d.worldInfo : [], rx = Array.isArray(d.regexScripts) ? d.regexScripts : [], ui = Array.isArray(d.uiTemplates) ? d.uiTemplates : [];
    let bodyHtml = "";
    if (state.cardSubTab === "profile" || state.cardSubTab === "prompts") {
      const dp = d.depth_prompt || { depth: 4, role: "system", prompt: "" }, dpOpen = state.expandedField === "depth_prompt";
      const dpHtml = state.cardSubTab === "prompts" ? `<div class="pi2-content-card"><div class="pi2-content-head" data-pi-toggle-field="depth_prompt"><div class="pi2-head-row"><span style="font-size:13px;font-weight:700;">深度提示词</span><span class="pi2-pill accent">深度 ${dp.depth ?? 4} · ${esc(dp.role || "system")}</span></div>${!dpOpen ? `<div class="pi2-excerpt">${esc(dp.prompt || "（未填写，点击编辑）")}</div>` : ""}</div>${dpOpen ? `<div class="pi2-editor"><div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;"><input type="number" id="pi2-dp-depth" value="${dp.depth ?? 4}" min="0" max="99" /><select id="pi2-dp-role">${["system", "user", "assistant"].map((r) => `<option value="${r}" ${(dp.role || "system") === r ? "selected" : ""}>${r}</option>`).join("")}</select></div><textarea id="pi2-dp-prompt" rows="3">${esc(dp.prompt || "")}</textarea><div style="display:flex;justify-content:flex-end;gap:6px;"><button type="button" class="pi2-mini" data-pi-toggle-field="depth_prompt">收起</button><button type="button" class="pi2-send" data-pi-act="save-dp">保存并同步 Pi</button></div></div>` : ""}</div>` : "";
      bodyHtml = dpHtml + (state.cardSubTab === "profile" ? PROFILE_FIELDS : PROMPT_FIELDS).map((f) => {
        const val = String(d[f.key] || ""), open = state.expandedField === f.key;
        return `<div class="pi2-content-card"><div class="pi2-content-head" data-pi-toggle-field="${f.key}"><div class="pi2-head-row"><span style="font-size:13px;font-weight:700;">${esc(f.label)}</span><div style="display:flex;align-items:center;gap:6px;"><button type="button" class="pi2-mini mono" data-pi-mention="@field:${esc(f.key)}" title="带入对话引用">@</button><span style="font-size:11px;color:var(--tx3);">${val.length} 字</span></div></div>${!open ? `<div class="pi2-excerpt">${esc(val || "（未填写，点击编辑）")}</div>` : ""}</div>${open ? `<div class="pi2-editor">${f.multiline ? `<textarea id="pi2-edit-${f.key}" rows="${f.rows || 4}">${esc(val)}</textarea>` : `<input type="text" id="pi2-edit-${f.key}" value="${esc(val)}" />`}<div style="display:flex;justify-content:flex-end;gap:6px;"><button type="button" class="pi2-mini" data-pi-toggle-field="${f.key}">收起</button><button type="button" class="pi2-send" data-pi-save-field="${f.key}">保存并同步 Pi</button></div></div>` : ""}</div>`;
      }).join("");
    } else if (state.cardSubTab === "worldbook") {
      bodyHtml = `<div style="display:flex;gap:6px;align-items:center;"><input type="search" class="pi2-search" id="pi2-wi-search" value="${esc(state.wiQuery)}" placeholder="搜索标题、关键词或正文..." style="flex:1;" /><button type="button" class="pi2-pill ${state.wiOnlyEnabled ? "accent" : ""}" data-pi-act="wi-filter-enabled">仅启用</button><button type="button" class="pi2-send" data-pi-act="wi-add">+ 新增</button></div><div id="pi2-wi-list" style="display:flex;flex-direction:column;gap:8px;">${renderWorldbookListHtml(wi)}</div>`;
    } else {
      bodyHtml = `<div class="pi2-scard-title">UI 模板 (${ui.length})</div>${ui.map((u, i) => `<div class="pi2-card"><div class="pi2-head-row"><strong style="font-size:13px;">${esc(u.name || `模板 #${i + 1}`)}</strong><button type="button" class="pi2-pill ${u.enabled !== false ? "ok" : ""}" data-pi-ui-toggle="${i}">${u.enabled !== false ? "已启用" : "已禁用"}</button></div></div>`).join("")}<div class="pi2-scard-title" style="margin-top:6px;">正则脚本 (${rx.length})</div>${rx.map((r, i) => { const rUid = ensureStableUid(r, "rx"); return `<div class="pi2-card"><div class="pi2-head-row"><strong style="font-size:13px;">${esc(r.scriptName || `脚本 #${i + 1}`)}</strong><div style="display:flex;gap:4px;"><button type="button" class="pi2-mini mono" data-pi-mention="@rx:${esc(rUid)}" title="带入对话引用">@</button><button type="button" class="pi2-pill ${!r.disabled ? "ok" : ""}" data-pi-rx-toggle="${i}">${!r.disabled ? "已启用" : "已禁用"}</button></div></div><div class="mono" style="font-size:11px;color:var(--tx2);word-break:break-all;">${esc(r.findRegex || "")}</div></div>`; }).join("")}`;
    }
    const topBar = !isDesktop() ? renderTopBarHtml() : "";
    return `${topBar}<div class="pi2-head"><div class="pi2-head-row"><strong style="font-size:14px;">${esc(d.name || "未命名角色")} v${state.card?.rev ?? 1}</strong><div style="display:flex;gap:6px;">${state.lastManualSnapId ? '<button type="button" class="pi2-mini" data-pi-cmd="/undo">撤销</button>' : ""}<button type="button" class="pi2-mini" data-pi-cmd="/form">完整表单</button></div></div><div class="pi2-subtabs">${[["profile", "设定"], ["prompts", "提示词"], ["worldbook", `世界书 ${wi.length}`], ["scripts", "UI/正则"]].map(([k, l]) => `<button type="button" class="pi2-subtab ${state.cardSubTab === k ? "active" : ""}" data-pi-card-sub="${k}">${l}</button>`).join("")}</div></div><div class="pi2-scroll">${bodyHtml}</div>`;
  }

  function renderContextBodyHtml() {
    const tk = computeContextBreakdown(), curDraft = state.agentsScope === "global" ? state.agentsDraftGlobal : state.agentsScope === "ns" ? state.agentsDraftNs : state.agentsDraftCard;
    const warnColor = curDraft.length > AGENTS_MAX_CHARS ? "var(--err)" : curDraft.length >= AGENTS_WARN_CHARS ? "var(--warn)" : "var(--tx3)";
    const ps = state.promptStackResult;
    const rows = [["系统规则", tk.sysPct, "var(--seg-sys)"], ["角色卡", tk.cardPct, "var(--seg-card)"], ["对话", tk.chatPct, "var(--seg-chat)"], ["工具", tk.toolPct, "var(--seg-tool)"]];
    return `<div class="pi2-scard"><div class="pi2-head-row"><div><strong style="font-size:20px;">${tk.used.toLocaleString()}</strong> <span style="font-size:11px;color:var(--tx3);">${tk.anchored ? "接口实测" : "自动估算"} / ${(tk.window / 1000).toFixed(0)}K (${tk.pct}%)</span></div><button type="button" class="pi2-mini" data-pi-cmd="/compact">浓缩长对话</button></div><div class="pi2-bar">${rows.map(([, pct, color]) => `<div style="width:${pct}%;background:${color};"></div>`).join("")}</div><div class="pi2-row" style="justify-content:space-between;"><span style="font-size:11.5px;color:var(--tx2);">对话接近上限时自动浓缩（75%）</span><button type="button" class="pi2-mini" data-pi-act="toggle-compact">${state.autoCompact ? "已开启" : "已关闭"}</button></div></div>
      <div class="pi2-scard"><div class="pi2-head-row"><span class="pi2-scard-title">写卡偏好与铁律</span><span id="pi2-agents-meta" style="font-size:11px;color:${warnColor};">${curDraft.length}/${AGENTS_MAX_CHARS} 字${curDraft.length > AGENTS_MAX_CHARS ? "（超出截断）" : curDraft.length >= AGENTS_WARN_CHARS ? "（接近上限）" : ""}</span></div><div class="pi2-subtabs three"><button type="button" class="pi2-subtab ${state.agentsScope === "card" ? "active" : ""}" data-pi-agents-scope="card">当前卡</button><button type="button" class="pi2-subtab ${state.agentsScope === "ns" ? "active" : ""}" data-pi-agents-scope="ns">同系列</button><button type="button" class="pi2-subtab ${state.agentsScope === "global" ? "active" : ""}" data-pi-agents-scope="global">全局通用</button></div><textarea id="pi2-agents-md" class="pi2-ta" rows="4" placeholder="写下你希望助手始终遵守的文风、人设底线或排版要求...">${esc(curDraft)}</textarea><button type="button" class="pi2-send" data-pi-act="save-agents">保存当前偏好</button></div>
      <div class="pi2-scard"><div class="pi2-scard-title">发送内容与字数透视</div><div class="pi2-row"><input class="pi2-inp" id="pi2-pstack-sample" value="${esc(state.promptStackSample)}" placeholder="输入一句玩家台词测试世界书触发..." /><button type="button" class="pi2-mini" data-pi-act="run-prompt-stack">查看构成</button></div>${ps ? `<div class="pi2-list-sub">共 ${ps.blockCount} 段内容 · 约 ${ps.totalApproxTokens} 词元 · 固定可复用部分 ${Math.round((ps.staticPrefixRatio || 0) * 100)}%</div>` : ""}</div>`;
  }

  function renderContextSheet() {
    if (!refs.contextSheet || !refs.contextBody) return;
    refs.contextSheet.classList.toggle("open", !!state.contextSheetOpen);
    if (state.contextSheetOpen) refs.contextBody.innerHTML = renderContextBodyHtml();
  }

  function renderPatchSheet() {
    if (!refs.sheet || !refs.sheetBody) return;
    refs.sheet.classList.toggle("open", state.stagedSheetOpen);
    if (!state.stagedSheetOpen) return;
    const list = getCardStaged(state.cardId);
    refs.sheetBody.innerHTML = !list.length ? '<div style="text-align:center;color:var(--tx3);padding:24px 0;font-size:12.5px;">暂无待确认的暂存修改。</div>'
      : list.map((p) => `<div class="pi2-card"><label style="display:flex;align-items:center;gap:8px;font-weight:650;font-size:12.5px;"><input type="checkbox" data-pi-patch-check="${esc(p.id)}" ${p.selected ? "checked" : ""} /><span>${esc(p.label)}</span></label><div class="pi2-diff">${(p.diff?.length ? p.diff : [{ type: "del", text: p.before }, { type: "add", text: p.after }]).map((d) => `<div style="padding:1px 8px;${d.type === "del" ? "background:rgba(239,68,68,0.12);color:#b91c1c;" : "background:rgba(16,185,129,0.12);color:#047857;"}">${d.type === "del" ? "- " : "+ "}${esc(d.text)}</div>`).join("")}</div></div>`).join("");
  }

  function renderDrawerCardsHtml(q) {
    const visibleCards = state.cardList.filter((m) => !q || String(m.name || "").toLowerCase().includes(q));
    if (!visibleCards.length) return '<div class="pi2-list-sub" style="text-align:center;padding:12px 0;">暂无匹配的角色卡</div>';
    return visibleCards.map((m) => {
      const isCur = m.id === state.cardId;
      const cnt = store.sessions.filter((s) => s.cardId === m.id).length;
      return `<div class="pi2-list-item" data-pi-select-card="${esc(m.id)}" style="cursor:pointer;${isCur ? "border-color:var(--accent);background:var(--accent-soft);" : ""}"><div class="pi2-list-main"><div class="pi2-list-name">${isCur ? "● " : ""}${esc(m.name || "未命名")}</div><div class="pi2-list-sub">v${m.rev ?? 1} · ${cnt} 个对话</div></div>${isCur ? '<span class="pi2-pill accent" style="flex-shrink:0;">当前</span>' : ""}</div>`;
    }).join("");
  }

  function renderDrawerCardSessionsHtml(q) {
    const cardSessions = store.sessions
      .filter((s) => state.cardId && s.cardId === state.cardId)
      .filter((s) => !q || String(s.title || "").toLowerCase().includes(q))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!cardSessions.length) return '<div class="pi2-list-sub" style="text-align:center;padding:12px 0;">当前角色卡暂无匹配对话，点右上角「+ 新开对话」开始</div>';
    return cardSessions.map((s) => {
      const isCur = s.id === store.activeSessionId;
      return `<div class="pi2-list-item" style="${isCur ? "border-color:var(--accent);" : ""}"><div class="pi2-list-main" data-pi-switch-sess="${esc(s.id)}" style="cursor:pointer;"><div class="pi2-list-name">${s.pinned ? "[顶] " : ""}${esc(s.title || "新对话")}</div><div class="pi2-list-sub">${s.messageCount || 1} 节点</div></div><div style="display:flex;gap:4px;flex-shrink:0;"><button type="button" class="pi2-mini" data-pi-pin-sess="${esc(s.id)}">${s.pinned ? "取消顶" : "置顶"}</button><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-del-sess="${esc(s.id)}">删</button></div></div>`;
    }).join("");
  }

  async function renderSessionsListOnly() {
    const listEl = refs.sessionsBody?.querySelector("#pi2-sess-list");
    if (!listEl) return renderSessionsDrawer();
    const q = state.sessionQuery.trim().toLowerCase();
    const cardListEl = refs.sessionsBody?.querySelector("#pi2-drawer-card-list");
    if (cardListEl) cardListEl.innerHTML = renderDrawerCardsHtml(q);
    listEl.innerHTML = renderDrawerCardSessionsHtml(q);
    const cardCntEl = refs.sessionsBody?.querySelector("#pi2-drawer-card-count");
    if (cardCntEl) cardCntEl.textContent = String(state.cardList.filter((m) => !q || String(m.name || "").toLowerCase().includes(q)).length);
    const sessCntEl = refs.sessionsBody?.querySelector("#pi2-drawer-sess-count");
    if (sessCntEl) sessCntEl.textContent = String(store.sessions.filter((s) => state.cardId && s.cardId === state.cardId && (!q || String(s.title || "").toLowerCase().includes(q))).length);
  }

  async function renderSessionsDrawer() {
    if (!refs.sessionsDrawer || !refs.sessionsBody) return;
    refs.sessionsDrawer.classList.toggle("open", !!state.piSessionsOpen);
    if (!state.piSessionsOpen) return;
    const [nsList, activeNs] = await Promise.all([
      ctx.workspaces?.list ? ctx.workspaces.list().catch(() => []) : [],
      ctx.workspaces?.getActive ? ctx.workspaces.getActive().catch(() => null) : null,
    ]);
    const q = state.sessionQuery.trim().toLowerCase();
    const visibleCardsCount = state.cardList.filter((m) => !q || String(m.name || "").toLowerCase().includes(q)).length;
    const cardSessionsCount = store.sessions.filter((s) => state.cardId && s.cardId === state.cardId && (!q || String(s.title || "").toLowerCase().includes(q))).length;
    const knownCardIds = new Set(state.cardList.map((c) => c.id));
    const unassignedSessions = store.sessions
      .filter((s) => !s.cardId || !knownCardIds.has(s.cardId))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    const refsList = Array.isArray(activeNs?.refs) ? activeNs.refs : [];
    const showSearch = state.cardList.length > 4 || store.sessions.length > 4 || Boolean(state.sessionQuery);
    refs.sessionsBody.innerHTML = `<div class="pi2-scard"><div class="pi2-head-row"><span class="pi2-scard-title">我的角色卡 (<span id="pi2-drawer-card-count">${visibleCardsCount}</span>)</span><div style="display:flex;gap:4px;"><button type="button" class="pi2-mini" data-pi-act="card-new">+ 新建卡</button><button type="button" class="pi2-mini" data-pi-cmd="/form">完整表单</button></div></div>${showSearch ? `<input type="search" class="pi2-search" id="pi2-sess-search" value="${esc(state.sessionQuery)}" placeholder="搜索角色卡或对话标题..." />` : ""}<div id="pi2-drawer-card-list" style="max-height:210px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">${renderDrawerCardsHtml(q)}</div></div>
      <div class="pi2-scard"><div class="pi2-head-row"><span class="pi2-scard-title">本卡对话 (<span id="pi2-drawer-sess-count">${cardSessionsCount}</span>)</span><button type="button" class="pi2-mini" data-pi-cmd="/new">+ 新开对话</button></div><div id="pi2-sess-list" style="display:flex;flex-direction:column;gap:6px;">${renderDrawerCardSessionsHtml(q)}</div></div>
      <div class="pi2-scard"><div class="pi2-head-row"><span class="pi2-scard-title">参考资料 (${refsList.length})</span><button type="button" class="pi2-mini" data-pi-act="ns-add-ref">+ 上传小说/设定稿</button></div>${refsList.length ? `<div style="display:flex;flex-direction:column;gap:5px;">${refsList.map((r) => `<div class="pi2-list-item"><div class="pi2-list-main"><div class="pi2-list-name">${esc(r.name)}</div><div class="pi2-list-sub">${esc(r.kind)} · ${r.chars} 字</div></div><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-rm-ref="${esc(r.id)}">移除</button></div>`).join("")}</div>` : '<div class="pi2-list-sub">可上传小说/世界观 TXT 或 MD，用于拆卡与设定检索</div>'}</div>
      <details class="pi2-scard" id="pi2-drawer-more"><summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--tx2);user-select:none;">更多：自由草稿 (${unassignedSessions.length}) · 系列共享分组${nsList.length > 1 ? ` (${nsList.length})` : ""}</summary><div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">${unassignedSessions.length ? `<div style="display:flex;flex-direction:column;gap:5px;"><div class="pi2-scard-title">自由草稿 / 未归属对话</div>${unassignedSessions.map((s) => `<div class="pi2-list-item"><div class="pi2-list-main"><div class="pi2-list-name">${esc(s.title || "自由草稿")}</div><div class="pi2-list-sub">${s.messageCount || 1} 节点</div></div><div style="display:flex;gap:4px;flex-shrink:0;"><button type="button" class="pi2-mini" data-pi-switch-sess="${esc(s.id)}">打开</button>${state.cardId ? `<button type="button" class="pi2-mini" data-pi-bind-sess-card="${esc(s.id)}">归入当前卡</button>` : ""}</div></div>`).join("")}</div>` : '<div class="pi2-list-sub">暂无未归属的自由草稿</div>'}<div style="display:flex;flex-direction:column;gap:4px;"><div class="pi2-scard-title">系列分组</div><select class="pi2-inp" id="pi2-drawer-ns-select">${nsList.map((ns) => `<option value="${esc(ns.id)}" ${ns.id === state.activeNsId ? "selected" : ""}>${esc(ns.name)}</option>`).join("")}</select><div class="pi2-list-sub">同系列角色卡可共用上方参考资料与系列偏好</div></div></div></details>`;
  }

  // Flat Depth-1 3-Tab Settings Bottom Sheet (Zero nested sub-pages, zero host API endpoint duplication)
  async function renderPiSettingsSheet() {
    if (!refs.settingsSheet || !refs.settingsBody) return;
    refs.settingsSheet.classList.toggle("open", !!state.piSettingsOpen);
    if (!state.piSettingsOpen) return;
    refs.settingsSheet.querySelectorAll("[data-pi-set-tab]").forEach((b) => b.classList.toggle("active", b.dataset.piSetTab === state.settingsTab));
    const [nsList, activeNs, skills, rphStatus] = await Promise.all([
      ctx.workspaces?.list ? ctx.workspaces.list() : [], ctx.workspaces?.getActive ? ctx.workspaces.getActive() : null,
      ctx.skills?.list ? ctx.skills.list() : [], ctx.rphubSource?.status ? ctx.rphubSource.status() : null,
    ]);
    const grants = activeNs?.globalGrants || state.activeProjectGrants || { read: false, write: false }, mm = state.modelMeta || {};
    if (state.settingsTab === "policy") {
      refs.settingsBody.innerHTML = `<div class="pi2-scard"><div class="pi2-scard-title">当前使用模型</div><div class="pi2-row"><select class="pi2-inp" id="pi2-model-select">${state.modelList.length ? state.modelList.map((m) => `<option value="${esc(m.id)}" ${m.id === state.activeModel ? "selected" : ""}>${esc(m.id)} (${Math.round((m.contextWindow || 128000) / 1000)}K)</option>`).join("") : `<option value="${esc(state.activeModel)}">${esc(state.activeModel || "未配置")}</option>`}</select><button type="button" class="pi2-mini" data-pi-act="enrich-models-pi">识别参数</button><button type="button" class="pi2-mini" data-pi-act="open-settings">接口设置</button></div><div class="pi2-list-sub">容量 ${Math.round((mm.contextWindow || 128000) / 1000)}K · 输出 ${mm.maxTokens ? `${Math.round(mm.maxTokens / 1000)}K` : "默认"} · 识图 ${mm.vision ? "支持" : "不支持"}</div></div>
        <div class="pi2-scard"><div class="pi2-scard-title">改卡方式、兼容标准与跨系列权限</div><div class="pi2-seg">${[["auto-edit", "直接改卡"], ["suggest", "先看修改"], ["plan", "只聊思路"]].map(([m, l]) => `<button type="button" class="pi2-seg-btn ${state.approvalMode === m ? "active" : ""}" data-pi-set-mode="${m}">${l}</button>`).join("")}</div><div class="pi2-seg">${[["rphub", "RP-Hub 标准"], ["st", "酒馆通用"], ["core", "仅查硬伤"]].map(([p, l]) => `<button type="button" class="pi2-seg-btn ${(state.verifyProfile || "rphub") === p ? "active" : ""}" data-pi-set-vprofile="${p}">${l}</button>`).join("")}</div><div class="pi2-row" style="justify-content:space-between;"><span class="pi2-list-sub">允许参考其他系列的角色卡</span><button type="button" class="pi2-mini" data-pi-toggle-grant="read">${grants.read ? "已允许" : "未允许"}</button></div><div class="pi2-row" style="justify-content:space-between;"><span class="pi2-list-sub">允许修改全局通用配置</span><button type="button" class="pi2-mini" data-pi-toggle-grant="write">${grants.write ? "已允许" : "未允许"}</button></div><div class="pi2-row" style="justify-content:space-between;"><span class="pi2-list-sub">把排版截图发给模型看</span><button type="button" class="pi2-mini" data-pi-act="toggle-vision">${isVisionActive() ? "已开启" : "已关闭"}</button></div><div class="pi2-row" style="justify-content:space-between;"><span class="pi2-list-sub">默认展开模型思考过程</span><button type="button" class="pi2-mini" data-pi-act="toggle-think-live">${state.showThinking ? "已开启" : "已关闭"}</button></div></div>`;
    } else if (state.settingsTab === "project") {
      const refsList = activeNs?.refs || [];
      refs.settingsBody.innerHTML = `<div class="pi2-scard"><div class="pi2-scard-title">参考资料库与系列分组</div><div class="pi2-list-sub">默认所有卡片共用资料库；做同世界观多角色卡时可新建系列分组隔离资料</div><div class="pi2-row"><select class="pi2-inp" id="pi2-ns-select">${nsList.map((ns) => `<option value="${esc(ns.id)}" ${ns.id === activeNs?.id ? "selected" : ""}>${esc(ns.name)} (${ns.refCount || 0} 份资料)</option>`).join("")}</select>${activeNs && activeNs.id !== "default" ? '<button type="button" class="pi2-mini" style="color:var(--err);" data-pi-act="ns-del">删除</button>' : ""}</div><div class="pi2-row"><input class="pi2-inp" id="pi2-ns-new" placeholder="新系列名称（如：北境群像）..." /><button type="button" class="pi2-mini" data-pi-act="ns-create">新建</button><button type="button" class="pi2-mini" data-pi-act="ns-add-ref">添加资料</button></div>${refsList.map((r) => `<div class="pi2-list-item"><div class="pi2-list-main"><div class="pi2-list-name">${esc(r.name)}</div><div class="pi2-list-sub">${esc(r.kind)} · ${r.chars} 字</div></div><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-rm-ref="${esc(r.id)}">移除</button></div>`).join("")}</div>
        <div class="pi2-scard"><div class="pi2-scard-title">当前对话备份（导出 / 导入）</div><div class="pi2-row"><button type="button" class="pi2-seg-btn" data-pi-act="sess-export">导出当前对话</button><button type="button" class="pi2-seg-btn" data-pi-act="sess-import">导入对话备份</button></div></div>`;
    } else {
      refs.settingsBody.innerHTML = `<div class="pi2-scard"><div class="pi2-head-row"><span class="pi2-scard-title">写卡指南库 (${skills.length})</span><div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="pi2-mini" data-pi-act="skill-restore-builtins">恢复预制</button><button type="button" class="pi2-mini" data-pi-act="skill-import">导入 .md</button><button type="button" class="pi2-mini" data-pi-act="skill-toggle-composer">${state.skillComposerOpen ? "收起" : "+ 新建"}</button></div></div>${state.skillComposerOpen ? '<input class="pi2-inp" id="pi2-skill-name" placeholder="指南代号（英文短横线）" /><input class="pi2-inp" id="pi2-skill-desc" placeholder="什么时候参考这份指南" /><textarea class="pi2-ta" id="pi2-skill-body" placeholder="写卡方法与避坑细则..."></textarea><button type="button" class="pi2-send" data-pi-act="skill-save">保存并启用</button>' : ""}${skills.map((sk) => `<div class="pi2-list-item"><div class="pi2-list-main"><div class="pi2-list-name">/${esc(sk.name)}</div><div class="pi2-list-sub">${esc(sk.description || "无说明")}</div></div><div style="display:flex;gap:4px;"><button type="button" class="pi2-mini" data-pi-tog-skill="${esc(sk.id)}">${sk.enabled ? "停用" : "启用"}</button><button type="button" class="pi2-mini" style="color:var(--err);" data-pi-rm-skill="${esc(sk.id)}">删</button></div></div>`).join("")}</div>
        <div class="pi2-scard"><div class="pi2-scard-title">RP-Hub 官方规范库</div><div class="pi2-list-sub">${rphStatus?.cached ? `已缓存：${esc(rphStatus.repo)}@${esc(rphStatus.branch)} (${rphStatus.chunkCount} 段)` : "尚未下载"}</div><div class="pi2-seg"><button type="button" class="pi2-seg-btn" data-pi-act="rph-probe">检查更新</button><button type="button" class="pi2-seg-btn active" data-pi-act="rph-sync">下载/更新</button><button type="button" class="pi2-seg-btn" data-pi-act="rph-import">本地导入</button></div></div>`;
    }
  }

  function renderAll() {
    if (!refs.primary || !refs.secondary) return;
    const desk = (state.lastIsDesktop = isDesktop());
    if (state.mobileTab === "play") {
      refs.primary.innerHTML = renderPlaytestStageHtml();
      refs.secondary.innerHTML = desk ? renderDesktopSecondaryHtml() : "";
    } else if (desk) {
      refs.primary.innerHTML = renderChatHtml();
      refs.secondary.innerHTML = renderDesktopSecondaryHtml();
    } else {
      refs.primary.innerHTML = state.mobileTab === "card" ? renderCardHtml() : renderChatHtml();
      refs.secondary.innerHTML = "";
    }
    const cs = refs.container?.querySelector("#pi2-chat-scroll");
    if (cs) cs.scrollTop = cs.scrollHeight;
    const hs = refs.container?.querySelector("#pi2-hud-feed");
    if (hs) hs.scrollTop = hs.scrollHeight;
    renderPatchSheet(); renderContextSheet(); renderSessionsDrawer().catch(() => {});
    if (state.piSettingsOpen) renderPiSettingsSheet().catch(() => {});
  }

  async function syncFromKernel(reloadTree = false) {
    state.cardList = await ctx.cards.listMeta();
    await syncModelFromHost();
    const targetId = ctx.ui?.getActiveCard?.()?.id || state.cardId || state.cardList[0]?.id || null, switched = targetId !== state.cardId;
    state.cardId = targetId; state.card = targetId ? await ctx.cards.read(targetId) : null;
    const activeNs = ctx.workspaces?.getActive ? await ctx.workspaces.getActive().catch(() => null) : null;
    const nextNsId = activeNs?.id || "default", nsChanged = nextNsId !== state.activeNsId;
    state.activeNsId = nextNsId; state.activeNsName = activeNs?.name || "默认资料库";
    state.activeProjectGrants = activeNs?.globalGrants ? { ...activeNs.globalGrants } : { read: false, write: false };
    if (nsChanged || reloadTree) { const nsAgents = await ctx.kv.get(`agents_md:ns:${state.activeNsId}`); state.agentsNs = state.agentsDraftNs = typeof nsAgents === "string" ? nsAgents : ""; }
    if (state.card) {
      const cardAgents = await ctx.kv.get(`agents_md:card:${state.card.id}`);
      state.agentsCard = state.agentsDraftCard = typeof cardAgents === "string" ? cardAgents : "";
      await playtest.ensureCardLoaded(state.card).catch(() => {});
    }
    else state.agentsCard = state.agentsDraftCard = "";
    if (reloadTree || !store.getTree()) {
      const savedIdx = await ctx.kv.get(SESS_IDX_KEY);
      if (Array.isArray(savedIdx)) store.sessions = savedIdx;
      await store.migrateLegacyTreesIfNeeded(state.cardList);
      const savedAct = await ctx.kv.get(SESS_ACT_KEY);
      const preferred = (switched && state.cardId ? store.sessions.find((x) => x.cardId === state.cardId)?.id : null)
        || (store.activeSessionId && store.sessions.some((x) => x.id === store.activeSessionId) ? store.activeSessionId : null)
        || (savedAct && store.sessions.some((x) => x.id === savedAct) ? savedAct : null) || store.sessions[0]?.id || null;
      if (preferred) await loadSession(preferred); else await createSession({ cardId: state.cardId, activate: true });
      state.editingWiUid = state.expandedField = state.promptStackResult = null; state.wiPage = 1; state.stagedSheetOpen = false;
    }
    renderAll();
  }

  ctx.on("card:selected", ({ id }) => { if (id && id !== state.cardId) { state.cardId = id; syncFromKernel(true).catch(() => {}); } });
  ctx.on("card:created", () => { syncFromKernel(false).catch(() => {}); });
  ctx.on("ai:config-changed", () => { syncModelFromHost().then(() => renderAll()).catch(() => {}); });
  ctx.on("card:deleted", ({ id }) => { if (id) { delete state.stagedByCard[id]; delete state.humanDeltasByCard[id]; } if (id === state.cardId) state.cardId = null; syncFromKernel(true).catch(() => {}); });
  ctx.on("card:committed", async ({ id, reason, actor, changedFields }) => {
    if (id !== state.cardId) { state.cardList = await ctx.cards.listMeta(); return; }
    const prevFallback = (!Array.isArray(changedFields) && state.card) ? state.card.data : null;
    const fresh = await ctx.cards.read(id);
    if (!fresh) return;
    state.card = fresh; state.cardList = await ctx.cards.listMeta(); tokenTracker.invalidate();
    if (actor !== "plugin:pi-harness" && !(state.aiMutating || /^harness-agent|^rollback:/.test(String(reason || "")))) {
      const deltas = Array.isArray(changedFields) ? changedFields : (prevFallback ? summarizeDiffFields(prevFallback, fresh.data) : []);
      const bucket = getCardDeltas(id);
      for (const d of deltas) { const idx = bucket.findIndex((x) => x.field === d.field); if (idx >= 0) bucket[idx] = d; else bucket.push(d); }
      await playtest.onCardCommitted(fresh, deltas).catch(() => {});
    } else {
      await playtest.onCardCommitted(fresh, changedFields || []).catch(() => {});
    }
    if (disposed || typeof document === "undefined") return;
    const ae = document.activeElement;
    if (ae && refs.root?.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) {
      syncLiveChrome({ refreshSecondary: true });
      if (state.mobileTab === "play") renderPlaytestAreaOnly();
    } else {
      renderAll();
    }
  });

  function getFilteredAtSuggestions(rawVal) {
    const m = String(rawVal || "").match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) return null;
    const q = m[1].toLowerCase(), items = [];
    const d = state.card?.data || {};
    for (const f of ALL_TEXT_FIELDS) items.push({ insert: `@field:${f.key}`, tag: "字段", title: f.label, desc: `${String(d[f.key] || "").length} 字` });
    for (const w of (Array.isArray(d.worldInfo) ? d.worldInfo : []).slice(0, 20)) {
      const wUid = ensureStableUid(w, "wb");
      items.push({ insert: `@wi:${wUid}`, tag: "世界书", title: w.comment || w.name || wUid, desc: (w.keys || []).slice(0, 3).join("/") || "常驻" });
    }
    for (const r of (Array.isArray(d.regexScripts) ? d.regexScripts : []).slice(0, 12)) {
      const rUid = ensureStableUid(r, "rx");
      items.push({ insert: `@rx:${rUid}`, tag: "正则", title: r.scriptName || r.name || rUid, desc: ellipsize(r.findRegex || "", 26) });
    }
    for (const s of store.sessions.slice(0, 16)) {
      items.push({ insert: `@session:${s.id}`, tag: "会话正文", title: s.title || s.id, desc: `${s.messageCount || 1} 节点 · 仅提纯正文` });
    }
    if (playtest.state.floors.length) {
      items.push({ insert: "@play", tag: "试聊", title: "最新试聊楼层指针", desc: "按需由 Agent 读取，不预塞全文" });
      for (const fl of playtest.state.floors.slice(-6).reverse()) {
        items.push({ insert: `@play:${fl.floor}`, tag: "试聊", title: `试聊 #${fl.floor} 楼 (${fl.role})`, desc: "轻量指针 · 按需取正文/思考链" });
      }
    }
    const filtered = q ? items.filter((it) => it.insert.toLowerCase().includes(q) || it.title.toLowerCase().includes(q) || it.tag.includes(q)) : items;
    return { token: m[0], list: filtered.slice(0, 12) };
  }

  function renderAtMenu() {
    const menu = refs.container?.querySelector("#pi-at-menu"), inp = refs.container?.querySelector("#pi-input");
    if (!menu || !inp) return;
    const res = getFilteredAtSuggestions(inp.value || "");
    if (!res || !res.list.length) { state.atMenuOpen = false; menu.style.display = "none"; menu.innerHTML = ""; return; }
    state.atMenuOpen = true; state.atMenuIdx = (state.atMenuIdx + res.list.length) % res.list.length; menu.style.display = "block";
    menu.innerHTML = res.list.map((item, i) => `<div data-pi-at-pick="${i}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;cursor:pointer;font-size:12px;background:${i === state.atMenuIdx ? "var(--accent-soft)" : "transparent"};color:${i === state.atMenuIdx ? "var(--accent)" : "var(--tx)"};"><span class="pi2-pill" style="font-size:10px;">${esc(item.tag)}</span><span style="font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">${esc(item.title)}</span><span class="mono" style="color:var(--tx3);font-size:10.5px;">${esc(item.desc)}</span></div>`).join("");
  }

  function pickAtSuggestion(idx) {
    const inp = refs.container?.querySelector("#pi-input"), res = inp && getFilteredAtSuggestions(inp.value || "");
    const item = res?.list?.[idx];
    if (!item || !inp) return;
    state.atMenuOpen = false; const menu = refs.container?.querySelector("#pi-at-menu"); if (menu) menu.style.display = "none";
    const prefix = inp.value.slice(0, inp.value.length - res.token.length);
    const sep = prefix && !/\s$/.test(prefix) ? " " : "";
    inp.value = state.inputDraft = `${prefix}${sep}${item.insert} `;
    inp.focus();
  }

  function renderSlashMenu() {
    const menu = refs.container?.querySelector("#pi-slash-menu"), inp = refs.container?.querySelector("#pi-input");
    if (!menu || !inp) return;
    const val = inp.value || "", list = getFilteredSlashCommands(val);
    if (!val.startsWith("/") || !list.length || val.includes(" ")) { state.slashMenuOpen = false; menu.style.display = "none"; menu.innerHTML = ""; return; }
    state.slashMenuOpen = true; state.slashMenuIdx = (state.slashMenuIdx + list.length) % list.length; menu.style.display = "block";
    menu.innerHTML = list.map((item, i) => `<div data-pi-slash-pick="${i}" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border-radius:8px;cursor:pointer;font-size:12px;background:${i === state.slashMenuIdx ? "var(--accent-soft)" : "transparent"};color:${i === state.slashMenuIdx ? "var(--accent)" : "var(--tx)"};"><span class="mono" style="font-weight:700;min-width:84px;">${esc(item.cmd)}</span><span style="flex:1;color:var(--tx2);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.desc)}</span></div>`).join("");
  }

  async function pickSlashCommand(idx) {
    const inp = refs.container?.querySelector("#pi-input"), item = inp && getFilteredSlashCommands(inp.value)[idx];
    if (!item) return;
    state.slashMenuOpen = false; const menu = refs.container?.querySelector("#pi-slash-menu"); if (menu) menu.style.display = "none";
    if (item.view) { inp.value = state.inputDraft = ""; switchView(item.view); }
    else if (item.run) { inp.value = state.inputDraft = ""; await handleSlashCommand(item.run, { fromUi: true }); }
    else if (item.insert) { inp.value = state.inputDraft = item.insert; inp.focus(); }
  }

  const saveAgentsAct = async () => {
    const val = (refs.container?.querySelector("#pi2-chat-agents-md")?.value ?? refs.contextBody?.querySelector("#pi2-agents-md")?.value ?? refs.container?.querySelector("#pi2-agents-md")?.value) ?? "";
    if (state.agentsScope === "global") { state.agentsGlobal = state.agentsDraftGlobal = val; await ctx.kv.set("agents_md:global", val); }
    else if (state.agentsScope === "ns") { state.agentsNs = state.agentsDraftNs = val; await ctx.kv.set(`agents_md:ns:${state.activeNsId}`, val); }
    else if (state.cardId) { state.agentsCard = state.agentsDraftCard = val; await ctx.kv.set(`agents_md:card:${state.cardId}`, val); }
    ctx.ui?.toast?.("已保存写卡偏好与铁律"); renderContextSheet(); renderAll();
  };

  const ACT = {
    "open-sessions": () => { state.piSessionsOpen = true; renderSessionsDrawer(); },
    "close-sessions": () => { state.piSessionsOpen = false; renderSessionsDrawer(); },
    "open-context-sheet": () => { state.piSettingsOpen = state.stagedSheetOpen = state.piSessionsOpen = false; state.contextSheetOpen = true; renderPatchSheet(); renderSessionsDrawer(); refs.settingsSheet?.classList.remove("open"); renderContextSheet(); },
    "close-context-sheet": () => { state.contextSheetOpen = false; renderContextSheet(); },
    "open-pi-settings": async () => { state.contextSheetOpen = state.stagedSheetOpen = state.piSessionsOpen = false; state.piSettingsOpen = true; renderContextSheet(); renderPatchSheet(); renderSessionsDrawer(); await renderPiSettingsSheet(); },
    "close-pi-settings": () => { state.piSettingsOpen = false; refs.settingsSheet?.classList.remove("open"); },
    "open-sheet": () => { state.piSettingsOpen = state.contextSheetOpen = state.piSessionsOpen = false; state.stagedSheetOpen = true; renderContextSheet(); renderSessionsDrawer(); refs.settingsSheet?.classList.remove("open"); renderPatchSheet(); },
    "close-sheet": () => { state.stagedSheetOpen = false; renderPatchSheet(); },
    "confirm-cancel": () => closePiConfirm(),
    "confirm-ok": async () => { const fn = pendingConfirmCb; closePiConfirm(); if (fn) await fn(); },
    "toggle-capsules": () => { state.capsulesOpen = !state.capsulesOpen; syncLiveChrome({ refreshSecondary: false }); },
    "open-settings": () => { state.piSettingsOpen = state.contextSheetOpen = state.stagedSheetOpen = false; renderContextSheet(); renderPatchSheet(); refs.settingsSheet?.classList.remove("open"); ctx.ui?.openModal?.("modal-settings"); },
    "discard-staged": () => {
      const cnt = getCardStaged(state.cardId).length;
      if (!cnt) { state.stagedSheetOpen = false; return renderAll(); }
      askPiConfirm({
        title: "放弃暂存修改",
        message: `确定放弃当前 ${cnt} 项待确认的暂存修改？放弃后无法恢复。`,
        confirmLabel: "确认放弃",
        danger: true,
      }, () => { setCardStaged([], state.cardId); state.stagedSheetOpen = false; renderAll(); });
    },
    "apply-staged": async () => {
      const res = await tools.apply_staged_patches({ triggerAutoReplay: true });
      state.stagedSheetOpen = false;
      ctx.ui?.toast?.(res.ok ? `已写入 ${res.appliedCount} 项修改${res.autoReplay?.ok ? `（已自动生成试聊 #${res.autoReplay.floor} 楼对比版）` : ""}` : `写入失败：${res.error}`);
      renderPatchSheet();
      renderAll();
    },
    send: async () => { const inp = refs.container?.querySelector("#pi-input"), val = (inp?.value ?? state.inputDraft).trim(); if (val) { state.inputDraft = ""; if (inp) inp.value = ""; await runTurn(val, { fromUi: true }); } },
    abort: abortCurrentRun,
    "toggle-compact": async () => { state.autoCompact = !state.autoCompact; await ctx.kv.set("auto_compact", state.autoCompact); renderContextSheet(); },
    "save-dp": () => commitCardEdit("depth_prompt", (next) => { next.depth_prompt = { depth: Number(refs.container.querySelector("#pi2-dp-depth")?.value || 4), role: refs.container.querySelector("#pi2-dp-role")?.value || "system", prompt: refs.container.querySelector("#pi2-dp-prompt")?.value || "" }; state.expandedField = null; }, "已保存深度提示词"),
    "wi-add": () => commitCardEdit("worldbook-add", (next) => { if (!Array.isArray(next.worldInfo)) next.worldInfo = []; const nu = uid("wb"); next.worldInfo.push({ id: Date.now(), uid: nu, comment: "新世界书条目", keys: ["关键词"], content: "", enabled: true, order: 100, position: "before_char" }); state.editingWiUid = nu; }),
    "wi-filter-enabled": () => { state.wiOnlyEnabled = !state.wiOnlyEnabled; state.wiPage = 1; renderAll(); },
    "wi-cancel": () => { state.editingWiUid = null; renderAll(); },
    "toggle-vision": async () => { const next = !isVisionActive(); state.visionEnabled = next; state.visionUserOverride = next; await ctx.kv.set("vision_enabled", next); await renderPiSettingsSheet(); },
    "toggle-think-live": async () => { state.showThinking = !state.showThinking; await renderPiSettingsSheet(); renderAll(); },
    "approve-global-grant": async () => { const g = state.pendingGlobalGrant; if (!g || !ctx.workspaces?.setGrant) return; const targetProj = g.projectId || state.activeNsId; const nextGrants = await ctx.workspaces.setGrant(targetProj, g.scope, true); if (targetProj === state.activeNsId) state.activeProjectGrants = nextGrants; state.pendingGlobalGrant = null; store.appendNode(store.activeSessionId, { role: "system", text: `已永久授权全局${g.scope === "write" ? "写入" : "读取"}权限。` }); renderAll(); },
    "deny-global-grant": () => { state.pendingGlobalGrant = null; renderAll(); },
    "enrich-models-pi": async () => { if (ctx.ai?.enrichModels) { await ctx.ai.enrichModels(); await syncModelFromHost(); await renderPiSettingsSheet(); renderAll(); } },
    "card-new": async () => { const created = await ctx.cards.create({ name: "新角色" }, { reason: "pi-create" }); if (state.activeNsId !== "default" && ctx.workspaces?.bindCard) await ctx.workspaces.bindCard(state.activeNsId, created.id); await switchActiveCardInPi(created.id); await renderSessionsDrawer(); },
    "ns-create": async () => { const name = String(refs.settingsBody?.querySelector("#pi2-ns-new")?.value || "").trim(); if (ctx.workspaces && name) { await ctx.workspaces.create(name); await syncFromKernel(true); await renderPiSettingsSheet(); } },
    "ns-del": () => {
      const sel = refs.settingsBody?.querySelector("#pi2-ns-select");
      if (!ctx.workspaces || !sel?.value || sel.value === "default") return;
      const targetId = sel.value;
      askPiConfirm({
        title: "删除系列分组",
        message: "确定删除该系列分组及其下属参考资料？此操作不可撤销。",
        confirmLabel: "确认删除",
        danger: true,
      }, async () => { await ctx.workspaces.remove(targetId); await syncFromKernel(true); await renderPiSettingsSheet(); });
    },
    "ns-add-ref": () => refs.container?.querySelector("#pi2-f-ref")?.click(),
    "skill-toggle-composer": async () => { state.skillComposerOpen = !state.skillComposerOpen; await renderPiSettingsSheet(); },
    "skill-restore-builtins": () => {
      askPiConfirm({
        title: "恢复预制写卡指南",
        message: "将重新写入并覆盖所有内置预制写卡指南（已修改的同名预制指南将被重置为默认内容），确定继续？",
        confirmLabel: "确认恢复",
        danger: true,
      }, async () => { const n = await ensureBuiltinSkillsSeeded({ forceReset: true }); ctx.ui?.toast?.(`已恢复 ${n} 份内置写卡指南`, "success"); await renderPiSettingsSheet(); });
    },
    "skill-save": async () => { const q = (s) => String(refs.settingsBody?.querySelector(s)?.value || "").trim(); const name = q("#pi2-skill-name"), description = q("#pi2-skill-desc"), body = q("#pi2-skill-body"); if (ctx.skills && name && body) { await ctx.skills.upsert({ name, description, enabled: true, content: body }); state.skillComposerOpen = false; await renderPiSettingsSheet(); } },
    "skill-import": () => refs.container?.querySelector("#pi2-f-skill")?.click(),
    "rph-probe": async () => { if (ctx.rphubSource) { const r = await ctx.rphubSource.probeUpdate(); ctx.ui?.toast?.(r.hasUpdate ? `检测到更新 #${r.remoteShortSha}` : "已是最新"); } },
    "rph-sync": async () => { if (ctx.rphubSource) { await ctx.rphubSource.sync(); await renderPiSettingsSheet(); } },
    "rph-import": () => refs.container?.querySelector("#pi2-f-rphub")?.click(),
    "sess-export": async () => { const json = await store.exportSessionJson(); const blob = new Blob([json], { type: "application/json" }); const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `pi-session-${store.activeSessionId || "export"}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); },
    "sess-import": () => refs.container?.querySelector("#pi2-f-sess-import")?.click(),
    "run-prompt-stack": async () => { const sample = refs.contextBody?.querySelector("#pi2-pstack-sample")?.value ?? state.promptStackSample ?? ""; state.promptStackSample = sample; if (state.cardId && ctx.verify?.promptStack) { state.promptStackResult = await ctx.verify.promptStack(state.cardId, sample); renderContextSheet(); } },
    "save-agents": saveAgentsAct, "save-chat-agents": saveAgentsAct,
    "toggle-plan-collapse": () => { state.planCollapsed = !state.planCollapsed; renderAll(); },
    "ask-submit": () => submitAskAnswers(state.askDraft),
    "ask-skip": () => submitAskAnswers({}),
    "branch-sync-apply": () => {
      const b = state.pendingBranchSync;
      if (!b?.snapId) return;
      askPiConfirm({
        title: "同步分支卡片状态",
        message: `将当前角色卡覆盖回滚至分支「${b.label}」绑定的历史快照${b.cardRev ? ` (v${b.cardRev})` : ""}，确定同步？`,
        confirmLabel: "确认同步",
        danger: true,
      }, async () => {
        const res = await tools.rollback_snapshot({ snapId: b.snapId });
        state.pendingBranchSync = null;
        ctx.ui?.toast?.(res.ok ? `已同步恢复分支「${b.label}」对应的卡片状态 (v${res.rev})` : `卡片同步失败：${res.error}`);
        renderAll();
      });
    },
    "branch-sync-dismiss": () => { state.pendingBranchSync = null; renderAll(); },
    "toggle-branch-pop": () => { state.branchPopOpen = !state.branchPopOpen; renderAll(); },
    "close-branch-pop": () => { state.branchPopOpen = false; renderAll(); },
    "toggle-chat-agents": () => { state.chatAgentsOpen = !state.chatAgentsOpen; renderAll(); },
    "quick-lighthouse-audit": async () => {
      if (!state.pinnedSkills.includes("card-audit-clinic")) state.pinnedSkills.push("card-audit-clinic");
      await runTurn("请对当前角色卡执行灯塔过审体检（调用 batch_read verify 检查有效设定字数、常驻字数、安全外传风险与四色关键词生产者溯源），并输出分级修复清单。");
    },
    "cycle-model": async () => { if (!state.modelList.length || !ctx.ai?.setModel) return; const idx = state.modelList.findIndex((m) => m.id === state.activeModel); await ctx.ai.setModel(state.modelList[(idx + 1) % state.modelList.length].id); await syncModelFromHost(); renderAll(); },
    "toggle-agent-hud": () => { state.agentHudOpen = !state.agentHudOpen; renderAll(); if (state.agentHudOpen) refs.container?.querySelector("#pi-hud-input")?.focus(); },
    "hud-send": async () => {
      const inp = refs.container?.querySelector("#pi-hud-input"), val = (inp?.value ?? state.inputDraft).trim();
      if (!val) return;
      state.inputDraft = ""; if (inp) inp.value = "";
      renderHudFeedOnly();
      await runTurn(val);
    },
    "play-send": async () => {
      const inp = refs.container?.querySelector("#pi2-play-input"), draft = (inp?.value ?? state.playInputDraft).trim();
      const pending = String(state.playPendingInteraction || "").trim();
      const val = [pending, draft].filter(Boolean).join("\n");
      if (!val || playtest.state.running) return;
      state.playInputDraft = ""; state.playPendingInteraction = ""; if (inp) inp.value = "";
      renderPlaytestAreaOnly();
      await playtest.sendUserMessage(val);
    },
    "play-send-pending": async () => {
      const pending = String(state.playPendingInteraction || "").trim();
      if (!pending || playtest.state.running) return;
      state.playPendingInteraction = "";
      renderPlaytestAreaOnly();
      await playtest.sendUserMessage(pending);
    },
    "play-dismiss-pending": () => { state.playPendingInteraction = ""; renderPlaytestAreaOnly(); },
    "play-toggle-persona": () => { state.playPersonaOpen = !state.playPersonaOpen; renderAll(); },
    "play-edit-cancel": () => { state.playEditingFloor = null; state.playEditingText = ""; renderPlaytestAreaOnly(); },
    "play-abort": () => playtest.abort(),
    "play-reset": async () => {
      const doReset = async () => { await playtest.resetSession(state.card, { greetingIdx: playtest.state.greetingIdx }); renderAll(); };
      if (playtest.state.floors.length > 1) {
        return askPiConfirm({
          title: "重开试聊第 0 楼",
          message: `当前已有 ${playtest.state.floors.length - 1} 层试聊对话记录，重开将清空所有后续楼层并回到开场白，确定重开？`,
          confirmLabel: "确认重开",
          danger: true,
        }, doReset);
      }
      await doReset();
    },
    "play-dismiss-notice": () => { playtest.state.hotReloadNotice = null; renderPlaytestAreaOnly(); },
    "play-toggle-presets": () => { state.playPresetBarOpen = !state.playPresetBarOpen; renderAll(); },
    "play-toggle-autoreplay": async () => { playtest.state.config.autoReplayOnPatch = !playtest.state.config.autoReplayOnPatch; await ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); renderAll(); },
    "play-cycle-pov": async () => { const order = ["third", "second", "card"]; playtest.state.config.pov = order[(order.indexOf(playtest.state.config.pov) + 1) % 3]; await ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); renderAll(); },
    "play-preset-all": async () => { for (const m of RPHUB_PLAYTEST_PRESET_META) playtest.state.config.presets[m.key] = true; await ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); renderAll(); },
    "play-preset-bare": async () => { for (const m of RPHUB_PLAYTEST_PRESET_META) playtest.state.config.presets[m.key] = false; await ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); renderAll(); },
    "toggle-pacing": () => {
      state.pacingMode = state.pacingMode === "sample" ? "direct" : "sample";
      renderAll();
    },
    "approve-sample-continue": async () => {
      await runTurn("样稿风格满意，请按此文风与结构继续全量扩写剩余条目。");
    },
    "tweak-sample-style": () => {
      state.inputDraft = "样稿整体方向不错，但希望调整以下文风细节：";
      renderAll();
      refs.container?.querySelector("#pi-input")?.focus();
    },
    "play-auto-clinic": () => {
      askPiConfirm({
        title: "启动自动试玩体检",
        message: "将自动执行 3 轮玩家与角色的模拟试聊（约消耗 6 次模型 API 调用），用于检测动态世界书触发、格式规范与 AI 套话。确定开始？",
        confirmLabel: "开始体检",
      }, async () => {
        const res = await playtest.runAutoPlaytestClinic({ turns: 3 });
        if (!res?.ok && res?.error && res.error !== "PLAYTEST_BUSY") {
          ctx.ui?.toast?.(`自动试玩体检未完成：${res.error}`, "error");
        }
        renderAll();
      });
    },
    "play-clinic-to-agent": () => {
      const cr = playtest.state.lastClinicReport;
      if (!cr) return;
      const lines = [
        `请根据刚才 ${cr.turnsCompleted} 轮自动试玩体检报告帮我修卡：`,
        `- 诊断摘要：${cr.summary}`,
        cr.untriggeredEntries?.length ? `- 未触发动态世界书：${cr.untriggeredEntries.join("、")}` : "",
        cr.formatIssues?.length ? `- 格式问题：${cr.formatIssues.join("；")}` : "",
        cr.slopHits?.count ? `- AI 套话命中(${cr.slopHits.count})：${(cr.slopHits.examples || []).join("、")}` : "",
        "请先用 batch_read 核对相关字段与世界书，再通过 stage_patch 修复。",
      ].filter(Boolean).join("\n");
      state.inputDraft = lines;
      if (state.mobileTab === "play") state.agentHudOpen = true;
      renderAll();
      (refs.container?.querySelector("#pi-hud-input") || refs.container?.querySelector("#pi-input"))?.focus();
    },
  };

  const onClickInner = async (e) => {
    const t = e.target;
    if (!t) return;
    const cl = (sel) => t.closest?.(sel);
    let el;
    if (cl("[data-pi-slash-pick]")) return pickSlashCommand(Number(cl("[data-pi-slash-pick]").dataset.piSlashPick));
    if (cl("[data-pi-at-pick]")) return pickAtSuggestion(Number(cl("[data-pi-at-pick]").dataset.piAtPick));
    if (cl("[data-pi-slash-toggle]")) { const inp = refs.container?.querySelector("#pi-input"); if (inp) { inp.value = state.inputDraft = (state.slashMenuOpen && inp.value === "/") ? "" : "/"; state.slashMenuIdx = 0; inp.focus(); renderSlashMenu(); } return; }
    if (cl("[data-pi-at-toggle]")) { const inp = refs.container?.querySelector("#pi-input"); if (inp) { const cur = inp.value || ""; inp.value = state.inputDraft = cur.endsWith("@") ? cur.slice(0, -1) : `${cur}${cur && !/\s$/.test(cur) ? " " : ""}@`; state.atMenuIdx = 0; inp.focus(); renderAtMenu(); } return; }
    if ((el = cl("[data-pi-mention]"))) {
      e.stopPropagation();
      const token = el.getAttribute("data-pi-mention") || "";
      if (token) {
        state.inputDraft = `${state.inputDraft ? state.inputDraft.trimEnd() + " " : ""}${token} `;
        if (!isDesktop()) state.mobileTab = "chat";
        renderAll();
        refs.container?.querySelector("#pi-input")?.focus();
      }
      return;
    }
    if ((el = cl("[data-pi-pin-skill]"))) {
      const sk = el.getAttribute("data-pi-pin-skill") || "";
      if (sk) { core.togglePinnedSkill(sk); renderAll(); }
      return;
    }
    if ((el = cl("[data-pi-starter]"))) {
      const kind = el.getAttribute("data-pi-starter") || "";
      const ensurePinned = (sk) => { if (sk && !state.pinnedSkills.includes(sk)) state.pinnedSkills.push(sk); };
      state.capsulesOpen = true;
      if (kind === "new_card") {
        state.pacingMode = "sample";
        state.inputDraft = "我想做一张【题材/关系】角色卡，核心反差是……";
      } else if (kind === "audit_refresh") {
        ensurePinned("card-audit-clinic");
        state.inputDraft = "请对当前角色卡执行全面体检（RP-Hub 协议 + 万象灯塔过审 + 四色死词条溯源 + 去八股焕新建议），列出具体修改方案。";
      } else if (kind === "novel_split") {
        state.inputDraft = "请先检索当前参考资料库（batch_read scope:\"refs\"），提取核心人物关系、关键器物与世界书条目，帮我拆解成 RP-Hub 角色卡。";
        ctx.ui?.toast?.("可在左侧「角色卡与对话」抽屉或设置 → 参考资料与系列 中上传小说 TXT/MD 参考资料", "info");
      } else if (kind === "status_ui") {
        ensurePinned("scifi-system-terminal");
        state.inputDraft = "请帮我为当前角色卡定制一套带交互变量的 uiTemplates 状态栏（含初始变量表与 390px 移动端适配），并配置对应正则美化与实时沙盒预览。";
      }
      renderAll();
      refs.container?.querySelector("#pi-input")?.focus();
      return;
    }
    if ((el = cl("[data-pi-plan-toggle]"))) { if (togglePlanStep(Number(el.getAttribute("data-pi-plan-toggle")))) renderAll(); return; }
    if ((el = cl("[data-pi-q-pull]"))) {
      const [kind, idxStr] = String(el.getAttribute("data-pi-q-pull") || "").split(":");
      const arr = kind === "steer" ? state.steeringQueue : state.followupQueue;
      const [pulled] = arr.splice(Number(idxStr), 1);
      if (pulled) { state.inputDraft = [state.inputDraft.trim(), pulled].filter(Boolean).join("\n"); renderAll(); refs.container?.querySelector("#pi-input")?.focus(); }
      return;
    }
    if ((el = cl("[data-pi-q-drop]"))) {
      const [kind, idxStr] = String(el.getAttribute("data-pi-q-drop") || "").split(":");
      const arr = kind === "steer" ? state.steeringQueue : state.followupQueue;
      arr.splice(Number(idxStr), 1);
      return renderAll();
    }
    if ((el = cl("[data-pi-ask-opt]"))) {
      const [qid, oiStr] = String(el.getAttribute("data-pi-ask-opt") || "").split("::");
      const q = state.pendingAsk?.questions?.find((x) => x.id === qid);
      const opt = q?.options?.[Number(oiStr)];
      if (q && opt) {
        const cur = (state.askDraft[qid] ||= { selected: [], custom: "" });
        if (q.allowMultiple) {
          cur.selected = cur.selected.includes(opt.label) ? cur.selected.filter((x) => x !== opt.label) : [...cur.selected, opt.label];
        } else {
          cur.selected = cur.selected[0] === opt.label ? [] : [opt.label];
        }
        renderAll();
      }
      return;
    }
    if (cl("[data-pi-cycle-mode]")) { const order = ["suggest", "auto-edit", "plan"]; state.approvalMode = order[(order.indexOf(state.approvalMode) + 1) % 3]; updateChatChrome(); return renderAll(); }
    if (!refs.root?.contains(t)) return;
    // Depth-1 backdrop clicks close overlays cleanly
    if (t === refs.confirmSheet) { closePiConfirm(); return; }
    if (t === refs.sessionsDrawer) { state.piSessionsOpen = false; return renderSessionsDrawer(); }
    if (t === refs.sheet) { state.stagedSheetOpen = false; return renderPatchSheet(); }
    if (t === refs.contextSheet) { state.contextSheetOpen = false; return renderContextSheet(); }
    if (t === refs.settingsSheet) { state.piSettingsOpen = false; return refs.settingsSheet.classList.remove("open"); }
    if ((el = cl("[data-pi-play-preset]"))) {
      const k = el.getAttribute("data-pi-play-preset");
      if (k && playtest.state.config.presets) {
        playtest.state.config.presets[k] = !playtest.state.config.presets[k];
        await ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {});
        renderAll();
      }
      return;
    }
    if ((el = cl("[data-pi-play-ver]"))) {
      const [fStr, dStr] = String(el.getAttribute("data-pi-play-ver") || "").split(":");
      if (playtest.switchFloorVersion(Number(fStr), Number(dStr))) renderPlaytestAreaOnly();
      return;
    }
    if ((el = cl("[data-pi-play-greet]"))) {
      const openings = playtest.getOpeningTexts(state.card?.data || {});
      if (openings.length > 1) {
        const nextIdx = (playtest.state.greetingIdx + Number(el.getAttribute("data-pi-play-greet")) + openings.length) % openings.length;
        const doSwitch = async () => { await playtest.resetSession(state.card, { greetingIdx: nextIdx }); renderAll(); };
        if (playtest.state.floors.length > 1) {
          askPiConfirm({
            title: "切换开场白分支",
            message: `切换开场白将清空当前 ${playtest.state.floors.length - 1} 层后续试聊记录并从新开场白重新开始，确定切换？`,
            confirmLabel: "确认切换",
            danger: true,
          }, doSwitch);
        } else {
          await doSwitch();
        }
      }
      return;
    }
    if ((el = cl("[data-pi-play-replay]"))) {
      await playtest.replayFloor(Number(el.getAttribute("data-pi-play-replay")), { reasonLabel: "手动重演" });
      return;
    }
    if ((el = cl("[data-pi-play-edit]"))) {
      const fIdx = Number(el.getAttribute("data-pi-play-edit"));
      const fl = playtest.state.floors[fIdx];
      if (fl) {
        state.playEditingFloor = fIdx;
        state.playEditingText = fl.role === "user" ? (fl.text || "") : (fl.versions?.[fl.activeIdx || 0]?.text || "");
        renderPlaytestAreaOnly();
      }
      return;
    }
    if ((el = cl("[data-pi-play-edit-save]"))) {
      const fIdx = Number(el.getAttribute("data-pi-play-edit-save"));
      const ta = refs.container?.querySelector("#pi2-play-edit-ta");
      const nextText = ta ? ta.value : state.playEditingText;
      state.playEditingFloor = null; state.playEditingText = "";
      await playtest.editFloor(fIdx, nextText);
      renderPlaytestAreaOnly();
      return;
    }
    if ((el = cl("[data-pi-play-del]"))) {
      const fIdx = Number(el.getAttribute("data-pi-play-del"));
      const fl = playtest.state.floors[fIdx];
      askPiConfirm({
        title: "删除试聊楼层",
        message: `确定删除第 #${fl?.floor ?? fIdx} 楼试聊记录？此操作不可撤销。`,
        confirmLabel: "确认删除",
        danger: true,
      }, async () => {
        if (state.playEditingFloor === fIdx) { state.playEditingFloor = null; state.playEditingText = ""; }
        await playtest.deleteFloor(fIdx);
        renderPlaytestAreaOnly();
      });
      return;
    }
    if ((el = cl("[data-pi-play-ask]"))) {
      const flNum = el.getAttribute("data-pi-play-ask");
      playtest.setReferencedFloor(Number(flNum));
      const token = `@play:${flNum}`;
      if (!state.inputDraft.includes(token)) state.inputDraft = `${token} ${state.inputDraft}`.trim() + " ";
      state.agentHudOpen = true;
      renderAll();
      refs.container?.querySelector("#pi-hud-input")?.focus();
      return;
    }
    if ((el = cl("[data-pi-play-think]"))) {
      const tk = el.getAttribute("data-pi-play-think");
      if (state.playExpandedThink.has(tk)) state.playExpandedThink.delete(tk); else state.playExpandedThink.add(tk);
      renderPlaytestAreaOnly();
      return;
    }
    if ((el = cl("[data-pi-play-hits]"))) {
      const hk = el.getAttribute("data-pi-play-hits");
      if (state.playExpandedHits.has(hk)) state.playExpandedHits.delete(hk); else state.playExpandedHits.add(hk);
      renderPlaytestAreaOnly();
      return;
    }
    if ((el = cl("[data-pi-nav]"))) { return switchView(el.dataset.piNav); }
    if ((el = cl("[data-pi-desk]"))) { state.deskRightTab = el.dataset.piDesk; return renderAll(); }
    if ((el = cl("[data-pi-jump]"))) return switchView(el.dataset.piJump);
    if ((el = cl("[data-pi-set-tab]"))) { state.settingsTab = el.dataset.piSetTab; return renderPiSettingsSheet(); }
    if ((el = cl("[data-pi-card-sub]"))) { state.cardSubTab = el.dataset.piCardSub; state.expandedField = state.editingWiUid = null; return renderAll(); }
    if ((el = cl("[data-pi-agents-scope]"))) { state.agentsScope = el.dataset.piAgentsScope; renderContextSheet(); return renderAll(); }
    if ((el = cl("[data-pi-toggle-shot]"))) { const sid = el.getAttribute("data-pi-toggle-shot"); state.expandedShotId = state.expandedShotId === sid ? null : sid; return renderAll(); }
    if ((el = cl("[data-pi-expand-out]"))) { const nid = el.getAttribute("data-pi-expand-out"); if (state.expandedOutputs.has(nid)) state.expandedOutputs.delete(nid); else state.expandedOutputs.add(nid); const n = store.getTree()?.nodes?.[nid]; if (n) upsertChatNodeIncremental(n); return; }
    if ((el = cl("[data-pi-select-card]"))) {
      const cid = el.getAttribute("data-pi-select-card");
      if (cid) { await switchActiveCardInPi(cid); await renderSessionsDrawer(); }
      return;
    }
    if ((el = cl("[data-pi-bind-sess-card]"))) {
      const sid = el.getAttribute("data-pi-bind-sess-card");
      const s = store.sessions.find((x) => x.id === sid);
      if (s && state.cardId) {
        s.cardId = state.cardId;
        s.updatedAt = Date.now();
        await store.flushHeadsNow();
        ctx.ui?.toast?.(`已将「${s.title || "草稿"}」归入当前角色卡`);
        await renderSessionsDrawer();
        renderAll();
      }
      return;
    }
    if ((el = cl("[data-pi-sess-filter]"))) { state.sessionFilter = el.dataset.piSessFilter; return renderSessionsDrawer(); }
    if ((el = cl("[data-pi-pin-sess]"))) { const s = store.sessions.find((x) => x.id === el.getAttribute("data-pi-pin-sess")); if (s) { s.pinned = !s.pinned; await store.flushHeadsNow(); await renderSessionsDrawer(); } return; }
    if ((el = cl("[data-pi-switch-sess]"))) { await loadSession(el.getAttribute("data-pi-switch-sess")); state.piSessionsOpen = false; return renderAll(); }
    if ((el = cl("[data-pi-del-sess]"))) {
      const sid = el.getAttribute("data-pi-del-sess");
      const meta = store.sessions.find((x) => x.id === sid);
      askPiConfirm({
        title: "删除对话记录",
        message: `确定永久删除会话「${meta?.title || sid}」及其全部分支节点？此操作不可撤销。`,
        confirmLabel: "确认删除",
        danger: true,
      }, async () => { await deleteSession(sid); await renderSessionsDrawer(); renderAll(); });
      return;
    }
    if ((el = cl("[data-pi-toggle-grant]"))) { const scope = el.getAttribute("data-pi-toggle-grant"); if (ctx.workspaces?.setGrant) { state.activeProjectGrants = await ctx.workspaces.setGrant(state.activeNsId, scope, !state.activeProjectGrants?.[scope]); await renderPiSettingsSheet(); } return; }
    if ((el = cl("[data-pi-set-mode]"))) { state.approvalMode = el.getAttribute("data-pi-set-mode"); await renderPiSettingsSheet(); return renderAll(); }
    if ((el = cl("[data-pi-set-vprofile]"))) { state.verifyProfile = el.getAttribute("data-pi-set-vprofile"); await ctx.kv.set("verify_profile", state.verifyProfile); await renderPiSettingsSheet(); return renderAll(); }
    if ((el = cl("[data-pi-rm-ref]")) && ctx.workspaces) {
      const refId = el.getAttribute("data-pi-rm-ref");
      askPiConfirm({
        title: "移除参考资料",
        message: "确定从当前资料库中移除该参考资料？",
        confirmLabel: "确认移除",
        danger: true,
      }, async () => { await ctx.workspaces.removeRef(null, refId); await renderPiSettingsSheet(); await renderSessionsDrawer(); });
      return;
    }
    if ((el = cl("[data-pi-tog-skill]")) && ctx.skills) { await ctx.skills.toggle(el.getAttribute("data-pi-tog-skill")); return renderPiSettingsSheet(); }
    if ((el = cl("[data-pi-rm-skill]")) && ctx.skills) {
      const skId = el.getAttribute("data-pi-rm-skill");
      askPiConfirm({
        title: "删除写卡指南",
        message: "确定删除该写卡指南？删除后可通过“恢复预制”重新导入内置指南。",
        confirmLabel: "确认删除",
        danger: true,
      }, async () => { await ctx.skills.remove(skId); await renderPiSettingsSheet(); });
      return;
    }
    if ((el = cl("[data-pi-cmd]"))) return handleSlashCommand(el.dataset.piCmd, { fromUi: true });
    if ((el = cl("[data-pi-fork]"))) return handleSlashCommand(`/fork ${el.dataset.piFork}`, { fromUi: true });
    if ((el = cl("[data-pi-checkout]"))) return handleSlashCommand(`/tree ${el.dataset.piCheckout}`, { fromUi: true });
    if ((el = cl("[data-pi-rollback]"))) return handleSlashCommand(`/rollback ${el.dataset.piRollback}`, { fromUi: true });
    if ((el = cl("[data-pi-toggle-field]"))) { const k = el.dataset.piToggleField; state.expandedField = state.expandedField === k ? null : k; return renderAll(); }
    if ((el = cl("[data-pi-save-field]"))) { const k = el.dataset.piSaveField, val = refs.container?.querySelector(`#pi2-edit-${k}`)?.value ?? ""; return commitCardEdit(k, (next) => { next[k] = val; state.expandedField = null; }, `已保存「${fieldLabel(k)}」`); }
    // A5: UID-anchored worldbook UI actions
    if ((el = cl("[data-pi-wi-edit-uid]"))) { state.editingWiUid = el.getAttribute("data-pi-wi-edit-uid"); return renderAll(); }
    if ((el = cl("[data-pi-wi-save-uid]"))) {
      const wUid = el.getAttribute("data-pi-wi-save-uid");
      return commitCardEdit("worldbook", (next) => {
        const idx = findEntryIndex(next.worldInfo || [], { uid: wUid });
        if (idx < 0) return false;
        Object.assign(next.worldInfo[idx], { comment: refs.container.querySelector("#pi2-wi-comment")?.value ?? "", keys: String(refs.container.querySelector("#pi2-wi-keys")?.value ?? "").split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean), content: refs.container.querySelector("#pi2-wi-content")?.value ?? "" });
        state.editingWiUid = null;
      }, "已保存世界书");
    }
    if ((el = cl("[data-pi-wi-toggle-uid]"))) {
      const wUid = el.getAttribute("data-pi-wi-toggle-uid");
      return commitCardEdit("worldbook-toggle", (n) => { const idx = findEntryIndex(n.worldInfo || [], { uid: wUid }); if (idx < 0) return false; n.worldInfo[idx].enabled = n.worldInfo[idx].enabled === false; return true; });
    }
    if ((el = cl("[data-pi-ui-toggle]"))) { const i = Number(el.dataset.piUiToggle); return commitCardEdit("ui-toggle", (n) => n.uiTemplates?.[i] ? ((n.uiTemplates[i].enabled = n.uiTemplates[i].enabled === false), true) : false); }
    if ((el = cl("[data-pi-rx-toggle]"))) { const i = Number(el.dataset.piRxToggle); return commitCardEdit("rx-toggle", (n) => n.regexScripts?.[i] ? ((n.regexScripts[i].disabled = !n.regexScripts[i].disabled), true) : false); }
    if ((el = cl("[data-pi-apply-batch]"))) {
      await tools.apply_staged_patches({ batchId: el.getAttribute("data-pi-apply-batch"), triggerAutoReplay: true });
      renderAll();
      return;
    }
    if ((el = cl("[data-pi-discard-batch]"))) {
      const bid = el.getAttribute("data-pi-discard-batch");
      askPiConfirm({
        title: "丢弃此批暂存修改",
        message: "确定丢弃这批待确认的暂存修改？",
        confirmLabel: "确认丢弃",
        danger: true,
      }, () => { setCardStaged(getCardStaged(state.cardId).filter((p) => p.batchId !== bid), state.cardId); renderAll(); });
      return;
    }
    if ((el = cl("[data-pi-patch-check]"))) { const p = getCardStaged(state.cardId).find((x) => x.id === el.dataset.piPatchCheck); if (p) p.selected = el.checked; return; }
    if ((el = cl("[data-pi-wi-page]"))) { state.wiPage = Number(el.dataset.piWiPage) || 1; state.editingWiUid = null; const l = refs.container?.querySelector("#pi2-wi-list"); return l ? (l.innerHTML = renderWorldbookListHtml(state.card?.data?.worldInfo || [])) : renderAll(); }
    const act = cl("[data-pi-act]")?.dataset.piAct;
    if (act && ACT[act]) await ACT[act]();
  };

  const onInput = (e) => {
    const id = e.target?.id, val = e.target?.value;
    if (e.target?.dataset?.piAskCustom) {
      const qid = e.target.dataset.piAskCustom;
      const cur = (state.askDraft[qid] ||= { selected: [], custom: "" });
      cur.custom = val;
      return;
    }
    if (id === "pi-input") { state.inputDraft = val; state.slashMenuIdx = 0; state.atMenuIdx = 0; renderSlashMenu(); renderAtMenu(); }
    else if (id === "pi-hud-input") { state.inputDraft = val; }
    else if (id === "pi2-play-input") { state.playInputDraft = val; }
    else if (id === "pi2-play-edit-ta") { state.playEditingText = val; }
    else if (id === "pi2-play-username") { playtest.state.config.userName = val || "旅行者"; ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); }
    else if (id === "pi2-play-userdesc") { playtest.state.config.userDesc = val; ctx.kv.set("rphub_play_cfg", playtest.state.config).catch(() => {}); }
    else if (id === "pi2-sess-search") { state.sessionQuery = val; renderSessionsListOnly().catch(() => {}); }
    else if (id === "pi2-pstack-sample") state.promptStackSample = val;
    else if (id === "pi2-agents-md" || id === "pi2-chat-agents-md") {
      if (state.agentsScope === "global") state.agentsDraftGlobal = val; else if (state.agentsScope === "ns") state.agentsDraftNs = val; else state.agentsDraftCard = val;
      const meta = refs.contextBody?.querySelector("#pi2-agents-meta");
      if (meta) { meta.style.color = val.length > AGENTS_MAX_CHARS ? "var(--err)" : val.length >= AGENTS_WARN_CHARS ? "var(--warn)" : "var(--tx3)"; meta.textContent = `${val.length}/${AGENTS_MAX_CHARS} 字${val.length > AGENTS_MAX_CHARS ? "（超出截断）" : val.length >= AGENTS_WARN_CHARS ? "（接近上限）" : ""}`; }
    } else if (id === "pi2-wi-search") {
      state.wiQuery = val; state.wiPage = 1; clearTimeout(state.wiSearchTimer);
      state.wiSearchTimer = setTimeout(() => { const l = refs.container?.querySelector("#pi2-wi-list"); if (l) l.innerHTML = renderWorldbookListHtml(state.card?.data?.worldInfo || []); }, 160);
    }
  };

  const reportPiUiError = (err) => {
    if (err?.name === "AbortError") return;
    ctx.ui?.toast?.(String(err?.message || err || "操作失败").slice(0, 140), "error");
  };
  const onClick = (e) => onClickInner(e).catch(reportPiUiError);
  const onChange = (e) => onChangeInner(e).catch(reportPiUiError);
  const onKeyDown = (e) => onKeyDownInner(e).catch(reportPiUiError);

  async function onChangeInner(e) {
    const id = e.target?.id;
    if (id === "pi2-model-select" && ctx.ai?.setModel) {
      state.nativeToolsUnsupported = false;
      await ctx.ai.setModel(e.target.value); await syncModelFromHost(); await renderPiSettingsSheet(); renderAll();
    } else if ((id === "pi2-ns-select" || id === "pi2-drawer-ns-select") && ctx.workspaces) {
      await ctx.workspaces.setActive(e.target.value); await syncFromKernel(true); await renderSessionsDrawer(); await renderPiSettingsSheet();
    } else if (e.target?.files?.[0]) {
      const f = e.target.files[0], text = await f.text(); e.target.value = "";
      if (id === "pi2-f-ref" && ctx.workspaces) await ctx.workspaces.addRef(null, { name: f.name, kind: f.name.endsWith(".json") ? "card" : /\.(html|js)$/.test(f.name) ? "source" : "text", content: text });
      else if (id === "pi2-f-skill" && ctx.skills) await ctx.skills.importMarkdown(text, { fallbackName: f.name.replace(/\.(md|txt)$/i, "") });
      else if (id === "pi2-f-rphub" && ctx.rphubSource) await ctx.rphubSource.importLocal(f.name, text);
      else if (id === "pi2-f-sess-import") { const imported = await store.importSessionJson(text); await loadSession(imported.id); ctx.ui?.toast?.(`已导入会话「${imported.title}」`, "success"); renderAll(); }
      await renderPiSettingsSheet();
      await renderSessionsDrawer();
    }
  }

  async function onKeyDownInner(e) {
    if (e.target?.id === "pi-input" && state.atMenuOpen) {
      const res = getFilteredAtSuggestions(e.target.value);
      if (res?.list?.length) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); state.atMenuIdx = (state.atMenuIdx + (e.key === "ArrowDown" ? 1 : -1) + res.list.length) % res.list.length; return renderAtMenu(); }
        if (e.key === "Escape") { e.preventDefault(); state.atMenuOpen = false; const m = refs.container?.querySelector("#pi-at-menu"); if (m) m.style.display = "none"; return; }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) { e.preventDefault(); e.stopImmediatePropagation(); return pickAtSuggestion(state.atMenuIdx); }
      }
    }
    if (e.target?.id === "pi-input" && state.slashMenuOpen) {
      const list = getFilteredSlashCommands(e.target.value);
      if (list.length) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); state.slashMenuIdx = (state.slashMenuIdx + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length; return renderSlashMenu(); }
        if (e.key === "Escape") { e.preventDefault(); state.slashMenuOpen = false; const m = refs.container?.querySelector("#pi-slash-menu"); if (m) m.style.display = "none"; return; }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) { e.preventDefault(); e.stopImmediatePropagation(); return pickSlashCommand(state.slashMenuIdx); }
      }
    }
    if (!wsCtrl.isActive()) return;
    if (e.key === "Escape") {
      if (refs.confirmSheet?.classList?.contains("open")) { e.preventDefault(); closePiConfirm(); return; }
      if (state.running) { e.preventDefault(); return abortCurrentRun(); }
      if (state.piSettingsOpen || state.contextSheetOpen || state.stagedSheetOpen || state.piSessionsOpen) { e.preventDefault(); state.piSettingsOpen = state.contextSheetOpen = state.stagedSheetOpen = state.piSessionsOpen = false; renderContextSheet(); renderPatchSheet(); renderSessionsDrawer(); refs.settingsSheet?.classList.remove("open"); return; }
    }
    if (e.target?.id === "pi2-play-input" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      return ACT["play-send"]();
    }
    if (e.target?.id === "pi-hud-input" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      return ACT["hud-send"]();
    }
    if (e.target?.id !== "pi-input") return;
    if (e.altKey && e.key === "ArrowUp") { const pulled = state.followupQueue.pop() || state.steeringQueue.pop(); if (pulled) { e.preventDefault(); state.inputDraft = e.target.value = pulled; renderAll(); } }
    else if (e.key === "Enter" && e.altKey) { e.preventDefault(); const val = e.target.value.trim(); if (!val) return; state.inputDraft = e.target.value = ""; if (state.running) { state.followupQueue.push(val); syncLiveChrome({ refreshSecondary: false }); } else await runTurn(val, { fromUi: true }); }
    else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); const val = e.target.value.trim(); if (!val) return; state.inputDraft = e.target.value = ""; await runTurn(val, { fromUi: true }); }
  }

  const onResize = () => { if (wsCtrl.isActive() && isDesktop() !== state.lastIsDesktop) { state.lastIsDesktop = isDesktop(); renderAll(); } };
  const onPageHide = () => { store.flushHeadsNow().catch(() => {}); };
  const onFrameMessage = (ev) => {
    const d = ev?.data;
    if (!d || d.type !== "cw-rphub-frame" || typeof d.frameId !== "string") return;
    const frames = refs.container?.querySelectorAll?.("iframe.pi2-rph-iframe") || [];
    let matchedFrame = null;
    for (const f of frames) {
      if (f.getAttribute("data-rph-frame-id") === d.frameId && (!ev.source || f.contentWindow === ev.source)) {
        matchedFrame = f;
        break;
      }
    }
    if (!matchedFrame) return;
    if (Number.isFinite(d.height) && d.height > 0) {
      matchedFrame.style.height = `${Math.min(2400, Math.max(32, Math.ceil(d.height)))}px`;
    }
    if (typeof d.slash === "string" && d.slash.trim()) {
      state.playPendingInteraction = d.slash.trim();
      renderPlaytestAreaOnly();
    }
  };

  let disposed = false;
  document.addEventListener("click", onClick); document.addEventListener("input", onInput); document.addEventListener("change", onChange);
  document.addEventListener("keydown", onKeyDown, true); window.addEventListener("resize", onResize); window.addEventListener("pagehide", onPageHide); window.addEventListener("message", onFrameMessage);
  ctx.registerDisposable(() => {
    disposed = true;
    if (rafStreamHandle && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(rafStreamHandle); rafStreamHandle = null; }
    document.removeEventListener("click", onClick); document.removeEventListener("input", onInput); document.removeEventListener("change", onChange);
    document.removeEventListener("keydown", onKeyDown, true); window.removeEventListener("resize", onResize); window.removeEventListener("pagehide", onPageHide); window.removeEventListener("message", onFrameMessage);
    state.abortCtrl?.abort(); clearTimeout(state.wiSearchTimer); store.dispose();
  });

  Promise.all([ctx.kv.get("agents_md:global"), ctx.kv.get("agents_md"), ctx.kv.get("auto_compact"), ctx.kv.get("vision_enabled"), ctx.kv.get("verify_profile"), ctx.kv.get("rphub_play_cfg"), ensureBuiltinSkillsSeeded(), syncFromKernel(true)])
    .then(([g, leg, ac, vis, vp, playCfg]) => {
      if (disposed) return;
      state.agentsGlobal = state.agentsDraftGlobal = typeof g === "string" ? g : (typeof leg === "string" ? leg : "");
      if (typeof ac === "boolean") state.autoCompact = ac;
      if (typeof vis === "boolean") state.visionEnabled = vis;
      if (vp === "rphub" || vp === "st" || vp === "core") state.verifyProfile = vp;
      if (playCfg && typeof playCfg === "object") {
        playtest.state.config = { ...playtest.state.config, ...playCfg, presets: { ...playtest.state.config.presets, ...(playCfg.presets || {}) } };
      }
      renderAll();
    }).catch(() => {});

  return {
    workspace: wsCtrl, tools, playtest, runTurn, submitAskAnswers, handleSlashCommand, renderMarkdown,
    createSession, loadSession, switchActiveCard: switchActiveCardInPi, assignSessionProject, deleteSession, syncModelFromHost, buildSystemPrompt,
    restoreBuiltinSkills: () => ensureBuiltinSkillsSeeded({ forceReset: true }),
    BUILTIN_PI_SKILLS,
    steer: (m) => { state.steeringQueue.push(String(m)); updateChatChrome(); },
    followup: (m) => { state.followupQueue.push(String(m)); updateChatChrome(); },
    engine: core, store, myersLineDiff, IncrementalMarkdownStream,
    getState: () => ({
      cardId: state.cardId, activeSessionId: store.activeSessionId, sessionCount: store.sessions.length, sessions: store.sessions.slice(),
      activeNodeId: store.getTree()?.activeId || null, nodeCount: Object.keys(store.getTree()?.nodes || {}).length, branchCount: store.getBranchCount(),
      activeModel: state.activeModel, modelMeta: { ...state.modelMeta }, contextWindow: state.contextWindow,
      activeProjectGrants: { ...state.activeProjectGrants }, pendingGlobalGrant: state.pendingGlobalGrant ? { ...state.pendingGlobalGrant } : null,
      stagedCount: getCardStaged(state.cardId).length, steeringCount: state.steeringQueue.length, followupCount: state.followupQueue.length, pendingHumanDeltas: getCardDeltas(state.cardId).slice(),
      agentsGlobalLen: state.agentsGlobal.length, agentsNsLen: state.agentsNs.length, agentsCardLen: state.agentsCard.length, activeNsId: state.activeNsId, visionEnabled: state.visionEnabled, inputDraft: state.inputDraft,
    }),
  };
});
