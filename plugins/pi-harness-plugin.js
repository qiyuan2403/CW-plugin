(function () {
  if (!window.CWPluginHost) throw new Error("CWPluginHost not found");

  window.CWPluginHost.register("pi-harness", function activatePiAgentV2(ctx) {
    const PROFILE_FIELDS = [
      { key: "name", label: "角色名称", multiline: false },
      { key: "description", label: "简短描述", multiline: true, rows: 4 },
      { key: "personality", label: "人物设定", multiline: true, rows: 5 },
      { key: "scenario", label: "场景背景", multiline: true, rows: 4 },
      { key: "first_mes", label: "开场白", multiline: true, rows: 5 },
      { key: "mes_example", label: "对话范例", multiline: true, rows: 4 },
    ];
    const PROMPT_FIELDS = [
      { key: "system_prompt", label: "系统提示", multiline: true, rows: 4 },
      { key: "post_history_instructions", label: "后续指令", multiline: true, rows: 3 },
      { key: "creator_notes", label: "作者注释", multiline: true, rows: 3 },
      { key: "avatar_prompt", label: "立绘提示词", multiline: true, rows: 3 },
    ];
    const ALL_TEXT_FIELDS = [...PROFILE_FIELDS, ...PROMPT_FIELDS];
    const AGENTS_MAX_CHARS = 4000;

    const state = {
      cardId: null,
      card: null,
      cardList: [],
      tree: null,
      mobileTab: "chat", // chat | context | card | session
      deskRightTab: "card", // context | card | session
      cardSubTab: "profile", // profile | prompts | worldbook | scripts
      wiQuery: "",
      wiPage: 1,
      wiPageSize: 12,
      wiOnlyEnabled: false,
      wiSearchTimer: null,
      expandedField: null,
      editingWiIndex: null,
      running: false,
      runningLabel: "就绪",
      abortCtrl: null,
      renderScreenshots: [], // 10-slot FIFO ring buffer for automated regex render screenshots
      visionEnabled: false,
      expandedShotId: null,
      promptStackSample: "",
      promptStackResult: null,
      activeNsId: "default",
      activeNsName: "默认工作区",
      skillCatalogBlock: "",
      piSettingsOpen: false,
      piSessionsOpen: false,
      skillComposerOpen: false,
      agentsSettingsOpen: false,
      steeringQueue: [],
      followupQueue: [],
      // Scoped per cardId to prevent cross-card leakage
      humanDeltasByCard: {},
      stagedByCard: {},
      stagedSheetOpen: false,
      autoCompact: true,
      contextWindow: 128000,
      lastSnapId: null,
      // AGENTS.md: 3-layer global / namespace / per-card scopes + live unsaved drafts
      agentsScope: "card", // card | ns | global
      agentsGlobal: "",
      agentsNs: "",
      agentsCard: "",
      agentsDraftGlobal: "",
      agentsDraftNs: "",
      agentsDraftCard: "",
      agentsDirty: false,
      inputDraft: "",
      lastIsDesktop: typeof window !== "undefined" ? window.innerWidth >= 860 : true,
      aiMutating: false,
      lastKnownData: null,
      recentTools: [],
      approvalMode: "suggest", // plan | suggest | auto-edit
      toolExecutionMode: "parallel", // parallel | sequential
      queueMode: "all", // all | one-at-a-time
      planSteps: [],
      slashMenuOpen: false,
      slashMenuIdx: 0,
    };

    const SLASH_COMMANDS = [
      { cmd: "mode", insert: "/mode ", desc: "切换策略（plan 只读 / suggest 暂存 / auto-edit 自动）" },
      { cmd: "review", run: "/review", desc: "审阅并写入暂存修改" },
      { cmd: "tree", run: "/tree", desc: "浏览会话树（切换分支）" },
      { cmd: "fork", insert: "/fork ", desc: "从当前节点分叉新分支" },
      { cmd: "compact", run: "/compact", desc: "压缩历史上下文（保留暂存与计划）" },
      { cmd: "plan", run: "/plan", desc: "查看或清空当前执行计划" },
      { cmd: "rollback", run: "/rollback", desc: "回滚到写入前的角色卡快照" },
      { cmd: "card", view: "card", desc: "打开角色卡与世界书编辑页" },
      { cmd: "context", view: "context", desc: "查看上下文构成、AGENTS.md 与高级选项" },
      { cmd: "clear", run: "/clear", desc: "从根节点开启全新对话分支" },
      { cmd: "form", run: "/form", desc: "切回传统表单工坊" },
    ];

    function getFilteredSlashCommands(rawInput) {
      const s = String(rawInput || "");
      if (!s.startsWith("/")) return [];
      const q = s.slice(1).split(/\s+/)[0].toLowerCase();
      if (!q) return SLASH_COMMANDS;
      return SLASH_COMMANDS.filter((c) => c.cmd.includes(q) || c.desc.toLowerCase().includes(q));
    }

    function uid(prefix = "n") {
      return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    }

    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function ellipsize(text, maxChars = 84) {
      const s = String(text || "").replace(/\s+/g, " ").trim();
      if (s.length <= maxChars) return s;
      return `${s.slice(0, maxChars - 1)}…`;
    }

    function pruneForLlm(text, maxChars = 1500) {
      const s = String(text || "");
      if (s.length <= maxChars) return s;
      const head = s.slice(0, Math.floor(maxChars * 0.65));
      const tail = s.slice(-Math.floor(maxChars * 0.25));
      return `${head}\n...[已截断 ${s.length - head.length - tail.length} 字]...\n${tail}`;
    }

    function estTokens(text) {
      const s = String(text || "");
      if (!s) return 0;
      return Math.ceil(s.length * 0.65);
    }

    function fmtTime(ts) {
      const d = new Date(ts || Date.now());
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    }

    function fieldLabel(key) {
      if (key === "depth_prompt") return "深度提示词";
      if (key === "worldInfo") return "世界书";
      return ALL_TEXT_FIELDS.find((f) => f.key === key)?.label || key;
    }

    function posLabel(pos, depth) {
      const map = {
        0: "角色前",
        1: "角色后",
        4: `深度 @${depth ?? 0}`,
        before_char: "角色前",
        after_char: "角色后",
        at_depth: `深度 @${depth ?? 0}`,
        system_top: "系统顶部",
        global_note: "全局注释",
        user_top: "用户前",
        assistant_top: "助手前",
      };
      return map[pos] || String(pos || "角色后");
    }

    function flexFind(haystack, needle) {
      const src = String(haystack || "");
      const q = String(needle || "");
      if (!q) return { ok: false };
      if (src.includes(q)) return { ok: true, matched: q };
      const rawLines = src.split("\n");
      const trimQ = q.split("\n").map((l) => l.trimEnd()).join("\n");
      const trimSrc = rawLines.map((l) => l.trimEnd()).join("\n");
      const idx = trimSrc.indexOf(trimQ);
      if (trimQ && idx >= 0) {
        const prefix = trimSrc.slice(0, idx);
        const lastNl = prefix.lastIndexOf("\n");
        const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1;
        const startCol = lastNl < 0 ? idx : idx - lastNl - 1;
        const qLines = trimQ.split("\n");
        if (qLines.length === 1) {
          const cand = (rawLines[lineBase] || "").slice(startCol, startCol + trimQ.length);
          if (cand && src.includes(cand)) return { ok: true, matched: cand };
        } else {
          const endLineIdx = lineBase + qLines.length - 1;
          const lastLen = qLines[qLines.length - 1].length;
          const sliced = rawLines.slice(lineBase, endLineIdx + 1);
          sliced[0] = (sliced[0] || "").slice(startCol);
          sliced[sliced.length - 1] = (sliced[sliced.length - 1] || "").slice(0, lastLen);
          const cand = sliced.join("\n");
          if (cand && src.includes(cand)) return { ok: true, matched: cand };
        }
      }
      return { ok: false };
    }

    function buildLineDiff(beforeText, afterText, maxLines = 12) {
      const a = String(beforeText || "").split("\n");
      const b = String(afterText || "").split("\n");
      const out = [];
      const len = Math.max(a.length, b.length);
      for (let i = 0; i < len && out.length < maxLines; i++) {
        if (a[i] === b[i]) continue;
        if (a[i] !== undefined) out.push({ type: "del", text: a[i] });
        if (b[i] !== undefined) out.push({ type: "add", text: b[i] });
      }
      return out;
    }

    function getCardStaged(cid = state.cardId) {
      if (!cid) return [];
      if (!state.stagedByCard[cid]) state.stagedByCard[cid] = [];
      return state.stagedByCard[cid];
    }

    function setCardStaged(list, cid = state.cardId) {
      if (!cid) return;
      state.stagedByCard[cid] = list;
    }

    function getCardDeltas(cid = state.cardId) {
      if (!cid) return [];
      if (!state.humanDeltasByCard[cid]) state.humanDeltasByCard[cid] = [];
      return state.humanDeltasByCard[cid];
    }

    function summarizeDiffFields(prevData, nextData) {
      if (!prevData || !nextData) return [];
      const changed = [];
      for (const f of ALL_TEXT_FIELDS) {
        const a = String(prevData[f.key] || "");
        const b = String(nextData[f.key] || "");
        if (a !== b) {
          changed.push({ field: f.key, label: f.label, delta: b.length - a.length, preview: ellipsize(b, 140) });
        }
      }
      if (JSON.stringify(prevData.depth_prompt || {}) !== JSON.stringify(nextData.depth_prompt || {})) {
        changed.push({ field: "depth_prompt", label: "深度提示词", delta: 0, preview: ellipsize(nextData.depth_prompt?.prompt || "", 120) });
      }
      if (JSON.stringify(prevData.worldInfo || []) !== JSON.stringify(nextData.worldInfo || [])) {
        changed.push({
          field: "worldInfo",
          label: "世界书",
          delta: (nextData.worldInfo?.length || 0) - (prevData.worldInfo?.length || 0),
          preview: `共 ${nextData.worldInfo?.length || 0} 条`,
        });
      }
      return changed;
    }

    // --- Tree-Structured Session DAG ---
    function createEmptyTree(cardName = "未命名角色") {
      const rootId = "n_root";
      return {
        rootId,
        activeId: rootId,
        nodes: {
          [rootId]: {
            id: rootId,
            parentId: null,
            role: "system",
            label: "main",
            text: `已进入 Pi Agent 工作台 · 当前角色「${cardName}」。AI 修改默认先暂存，经你审阅 Diff 后再写入。`,
            createdAt: Date.now(),
          },
        },
      };
    }

    async function loadTree(cardId, cardName) {
      const saved = await ctx.kv.get(`pi_tree_v2:${cardId}`);
      if (saved && saved.rootId && saved.nodes && saved.nodes[saved.activeId]) return saved;
      return createEmptyTree(cardName);
    }

    async function saveTree() {
      if (!state.cardId || !state.tree) return;
      await ctx.kv.set(`pi_tree_v2:${state.cardId}`, state.tree);
    }

    function appendNode(nodeData, parentOverride = null) {
      if (!state.tree) state.tree = createEmptyTree(state.card?.data?.name);
      const id = uid("n");
      const parentId = parentOverride !== null ? parentOverride : (state.tree.activeId ?? state.tree.rootId);
      const node = { id, parentId, createdAt: Date.now(), ...nodeData };
      state.tree.nodes[id] = node;
      state.tree.activeId = id;
      saveTree().catch(() => {});
      return node;
    }

    function getActivePath(targetId = null) {
      if (!state.tree) return [];
      const path = [];
      let cur = state.tree.nodes[targetId || state.tree.activeId];
      const guard = new Set();
      while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        path.push(cur);
        cur = cur.parentId ? state.tree.nodes[cur.parentId] : null;
      }
      return path.reverse();
    }

    function getCurrentBranchLabel(path) {
      for (let i = path.length - 1; i >= 0; i--) {
        if (path[i].label) return path[i].label;
      }
      return "main";
    }

    function getTreeChildrenMap() {
      const map = new Map();
      if (!state.tree) return map;
      for (const n of Object.values(state.tree.nodes)) {
        const p = n.parentId || "__ROOT__";
        if (!map.has(p)) map.set(p, []);
        map.get(p).push(n);
      }
      for (const arr of map.values()) arr.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return map;
    }

    function getBranchCount() {
      if (!state.tree) return 1;
      const children = getTreeChildrenMap();
      let leaves = 0;
      for (const n of Object.values(state.tree.nodes)) {
        if (!children.get(n.id)?.length) leaves++;
      }
      return Math.max(1, leaves);
    }

    function deleteSubtree(nodeId) {
      if (!state.tree || !nodeId || nodeId === state.tree.rootId) return 0;
      const target = state.tree.nodes[nodeId];
      if (!target) return 0;
      const fallbackParent = target.parentId && state.tree.nodes[target.parentId] ? target.parentId : state.tree.rootId;
      const childrenMap = getTreeChildrenMap();
      const toRemove = new Set();
      const stack = [nodeId];
      while (stack.length) {
        const cur = stack.pop();
        if (toRemove.has(cur)) continue;
        toRemove.add(cur);
        for (const ch of childrenMap.get(cur) || []) stack.push(ch.id);
      }
      for (const id of toRemove) delete state.tree.nodes[id];
      if (toRemove.has(state.tree.activeId)) {
        state.tree.activeId = fallbackParent;
      }
      saveTree().catch(() => {});
      return toRemove.size;
    }

    // Strict append-only message projection from latest compaction checkpoint:
    // NEVER mutates historical messages in-place and NEVER slides a rolling window,
    // guaranteeing 100% byte-for-byte Prompt Cache prefix invariance across consecutive turns.
    function getContextMessagesFromPath(path) {
      let startIdx = 0;
      for (let i = path.length - 1; i >= 0; i--) {
        if (path[i].role === "compact") {
          startIdx = i;
          break;
        }
      }
      const msgs = [];
      for (const n of path.slice(startIdx)) {
        if (n.role === "compact") msgs.push({ role: "user", content: `[历史对话压缩摘要]\n${n.text}` });
        else if (n.role === "user") msgs.push({ role: "user", content: n.text });
        else if (n.role === "assistant") msgs.push({ role: "assistant", content: n.rawJson || n.text });
        else if (n.role === "tool") {
          const body = n.llmContent !== undefined ? n.llmContent : pruneForLlm(n.rawResult || n.text, 2000);
          const shotId = state.visionEnabled && n.toolName === "test_regex_render" && n.uiDetails?.screenshot?.ok ? n.uiDetails.screenshot.id : null;
          const shot = shotId ? state.renderScreenshots.find((s) => s.id === shotId) : null;
          if (shot?.dataUrl) {
            msgs.push({
              role: "user",
              content: [
                { type: "text", text: `[工具 ${n.toolName || ""} 返回]\n${body}` },
                { type: "image_url", image_url: { url: shot.dataUrl } },
              ],
            });
          } else {
            msgs.push({ role: "user", content: `[工具 ${n.toolName || ""} 返回]\n${body}` });
          }
        }
        else if (n.role === "coedit") msgs.push({ role: "user", content: `[人机共编同步] ${n.text}` });
      }
      return msgs;
    }

    // Pi 1.0 structured split tool results: compact immutable llmContent vs rich uiDetails
    function splitToolResultForStorage(toolName, result) {
      const uiDetails = result;
      if (toolName === "load_skill") {
        const txt = result?.ok
          ? `Skill: ${result.name}\n${pruneForLlm(result.content || "", 6000)}`
          : JSON.stringify({ ok: false, error: result?.error || "SKILL_ERROR" });
        return { llmContent: txt, uiDetails };
      }
      if (toolName === "test_regex_render") {
        const slim = {
          ok: result?.ok,
          summary: result?.summary,
          appliedCount: result?.appliedCount,
          matchedScripts: result?.matchedScripts,
          wipedOut: result?.wipedOut,
          unclosedTags: result?.unclosedTags,
          domProbe: result?.domProbe,
          renderedSnippet: pruneForLlm(result?.renderedSnippet || "", 500),
        };
        return { llmContent: JSON.stringify(slim), uiDetails };
      }
      return { llmContent: pruneForLlm(JSON.stringify(result), 2000), uiDetails };
    }

    // Pi 1.0 cache-stats.ts port: track real provider-reported cache hits & misses
    function computeBranchCacheStats(path) {
      const NOISE_FLOOR = 1024;
      let prev = null;
      let totalPrompt = 0;
      let totalCached = 0;
      let missedTokens = 0;
      let missCount = 0;
      let reported = false;
      for (const n of path) {
        if (n.role === "compact") {
          prev = null;
          continue;
        }
        if (n.role === "assistant" && n.usage) {
          const u = n.usage;
          const promptTok = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
          if (promptTok <= 0) continue;
          const hasCacheSignal = (u.cacheRead || 0) + (u.cacheWrite || 0) > 0;
          if (hasCacheSignal) reported = true;
          totalPrompt += promptTok;
          totalCached += u.cacheRead || 0;
          if (prev && (hasCacheSignal || prev.reported)) {
            const missed = Math.min(prev.promptTok, promptTok) - (u.cacheRead || 0);
            if (missed > NOISE_FLOOR) {
              missedTokens += missed;
              missCount += 1;
            }
          }
          prev = { promptTok, reported: reported || hasCacheSignal };
        }
      }
      return {
        reported,
        totalPrompt,
        totalCached,
        missedTokens,
        missCount,
        hitRatePct: totalPrompt > 0 ? Math.round((totalCached / totalPrompt) * 100) : 0,
      };
    }

    // Pi 1.0 compaction.ts port: deterministically carry forward read/modified targets & active skills
    function extractCompactionOps(path) {
      const readTargets = new Set();
      const modifiedTargets = new Set();
      const activeSkills = new Map();
      for (const n of path) {
        if (n.role === "compact" && n.compactionDetails) {
          for (const x of n.compactionDetails.readTargets || []) readTargets.add(x);
          for (const x of n.compactionDetails.modifiedTargets || []) modifiedTargets.add(x);
          for (const sk of n.compactionDetails.activeSkills || []) {
            if (sk?.name) activeSkills.set(sk.name, sk);
          }
        }
        if (n.role === "tool") {
          const tn = n.toolName || "";
          const det = n.uiDetails || (() => { try { return JSON.parse(n.rawResult || "{}"); } catch { return {}; } })();
          if (tn === "read_slice" && det?.target) readTargets.add(det.field || `worldbook[${det.index ?? "?"}]`);
          if (tn === "card.stage_patch" || tn === "stage_patch") {
            if (det?.autoApplied || det?.stagedCount) modifiedTargets.add(n.text || "stage_patch");
          }
          if (tn === "load_skill" && det?.ok && det?.name) {
            activeSkills.set(det.name, { name: det.name, content: pruneForLlm(det.content || "", 3000) });
          }
        }
      }
      return {
        readTargets: [...readTargets].slice(-20),
        modifiedTargets: [...modifiedTargets].slice(-20),
        activeSkills: [...activeSkills.values()],
      };
    }

    function getEffectiveAgentsText() {
      const g = String(state.agentsGlobal || "").trim();
      const ns = String(state.agentsNs || "").trim();
      const c = String(state.agentsCard || "").trim();
      const parts = [];
      if (g) parts.push(`<project_instructions path="global/AGENTS.md">\n${g.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`);
      if (ns) parts.push(`<project_instructions path="namespace/AGENTS.md">\n${ns.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`);
      if (c) parts.push(`<project_instructions path="card/AGENTS.md">\n${c.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`);
      return parts.join("\n\n");
    }

    function computeContextBreakdown() {
      const sysPrompt = buildSystemPrompt();
      const sys = estTokens(sysPrompt);
      const d = state.card?.data || {};
      const cardText = ALL_TEXT_FIELDS.map((f) => String(d[f.key] || "")).join("\n") +
        String(d.depth_prompt?.prompt || "") +
        (d.worldInfo || []).filter((w) => w.enabled !== false).map((w) => `${w.comment || ""}\n${w.content || ""}`).join("\n");
      const card = estTokens(cardText);
      const path = getActivePath();
      const ctxMsgs = getContextMessagesFromPath(path);
      let chat = 0;
      let tool = 0;
      for (const m of ctxMsgs) {
        const txt = typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content) ? m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
        const t = estTokens(txt);
        if (txt.startsWith("[工具 ")) tool += t;
        else chat += t;
      }
      const used = Math.max(1, sys + card + chat + tool);
      const win = state.contextWindow;
      const pct = Math.min(100, (used / win) * 100);
      return {
        window: win,
        used,
        left: Math.max(0, win - used),
        pct: pct.toFixed(1),
        ratio: used / win,
        sys,
        card,
        chat,
        tool,
        sysPct: ((sys / used) * 100).toFixed(1),
        cardPct: ((card / used) * 100).toFixed(1),
        chatPct: ((chat / used) * 100).toFixed(1),
        toolPct: ((tool / used) * 100).toFixed(1),
        msgCount: ctxMsgs.length,
      };
    }

    async function ensureFreshCard() {
      let cid = state.cardId || ctx.ui?.getActiveCard?.()?.id;
      if (!cid) {
        const metas = await ctx.cards.listMeta();
        cid = metas[0]?.id || null;
      }
      if (!cid) return null;
      const card = await ctx.cards.read(cid);
      if (card) {
        state.cardId = card.id;
        state.card = card;
        state.lastKnownData = structuredClone(card.data);
      }
      return card;
    }

    function recordToolActivity(toolName, summary, status = "完成") {
      state.recentTools.unshift({ toolName, summary, status, at: Date.now() });
      if (state.recentTools.length > 10) state.recentTools.length = 10;
    }

    // --- Semantic Microkernel Tools ---
    const tools = {
      async inspect_index() {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        const fields = {};
        for (const f of ALL_TEXT_FIELDS) {
          const val = String(card.data[f.key] || "");
          fields[f.key] = { label: f.label, chars: val.length, preview: val.slice(0, 72) };
        }
        const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [];
        const rx = Array.isArray(card.data.regexScripts) ? card.data.regexScripts : [];
        const ui = Array.isArray(card.data.uiTemplates) ? card.data.uiTemplates : [];
        recordToolActivity("card.inspect_index", `目录索引 · ${wi.length} 世界书 · ${rx.length} 正则 · ${ui.length} UI模板`);
        return {
          ok: true,
          cardId: card.id,
          rev: card.rev,
          name: card.data.name || "未命名角色",
          fields,
          depth_prompt: card.data.depth_prompt || null,
          worldbookCount: wi.length,
          worldbookIndex: wi.slice(0, 30).map((e, i) => ({
            index: i,
            comment: e.comment || e.name || `条目 #${i + 1}`,
            keys: (e.keys || []).slice(0, 5),
            enabled: e.enabled !== false,
            chars: String(e.content || "").length,
          })),
          regexCount: rx.length,
          uiTemplateCount: ui.length,
        };
      },

      async read_slice({ target = "field", field = "description", index = 0, keyword = "", offset = 0, limit = 1400 } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        if (target === "worldbook") {
          const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [];
          if (keyword) {
            const matched = await ctx.worldbook.query(card.id, keyword);
            recordToolActivity("worldbook.search", `检索「${keyword}」· 命中 ${matched.length} 条`);
            return {
              ok: true,
              count: matched.length,
              entries: matched.slice(0, 8).map((e) => ({
                index: wi.findIndex((x) => x && ((e.uid != null && x.uid === e.uid) || (x.comment === e.comment && x.content === e.content))),
                comment: e.comment || e.name || "",
                keys: e.keys || [],
                enabled: e.enabled !== false,
                content: pruneForLlm(e.content || "", limit),
              })),
            };
          }
          const e = wi[Number(index)];
          if (!e) return { ok: false, error: `WORLDBOOK_INDEX_OUT_OF_RANGE: ${index}` };
          recordToolActivity("worldbook.read", `读取条目 #${Number(index) + 1} (${e.comment || "未命名"})`);
          return {
            ok: true,
            index: Number(index),
            comment: e.comment || e.name || "",
            keys: e.keys || [],
            enabled: e.enabled !== false,
            content: String(e.content || "").slice(Number(offset) || 0, (Number(offset) || 0) + Number(limit || 1400)),
          };
        }
        if (target === "depth_prompt") {
          recordToolActivity("card.get", "读取 depth_prompt");
          return { ok: true, depth_prompt: card.data.depth_prompt || { depth: 4, role: "system", prompt: "" } };
        }
        const val = String(card.data[field] || "");
        const start = Math.max(0, Number(offset) || 0);
        const len = Math.min(3000, Math.max(100, Number(limit) || 1400));
        recordToolActivity("card.get", `读取字段 ${fieldLabel(field)} (${val.length} 字)`);
        return { ok: true, field, rev: card.rev, offset: start, totalChars: val.length, content: val.slice(start, start + len) };
      },

      async stage_patch({ patches = [] } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        const items = Array.isArray(patches) ? patches : [patches];
        const stagedList = getCardStaged(card.id);
        const batchId = uid("batch");
        const added = [];
        const errors = [];

        for (const raw of items) {
          if (!raw || typeof raw !== "object") continue;

          if (raw.type === "depth_prompt") {
            const curDp = card.data.depth_prompt || { depth: 4, role: "system", prompt: "" };
            const nextDp = {
              depth: raw.depth !== undefined ? Number(raw.depth) : (curDp.depth ?? 4),
              role: raw.role || curDp.role || "system",
              prompt: raw.prompt !== undefined ? String(raw.prompt) : String(curDp.prompt || ""),
            };
            const before = `[depth=${curDp.depth ?? 4}, role=${curDp.role || "system"}]\n${curDp.prompt || ""}`;
            const after = `[depth=${nextDp.depth}, role=${nextDp.role}]\n${nextDp.prompt}`;
            if (before === after) continue;
            const entry = {
              id: uid("p"),
              batchId,
              cardId: card.id,
              type: "depth_prompt",
              label: "深度提示词",
              depthPrompt: nextDp,
              before,
              after,
              diff: buildLineDiff(before, after),
              selected: true,
            };
            stagedList.push(entry);
            added.push(entry);
            continue;
          }

          if (raw.type === "worldbook") {
            const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [];
            const idx = raw.index !== undefined && raw.index !== null ? Number(raw.index) : -1;
            const before = idx >= 0 && wi[idx] ? String(wi[idx].content || "") : "";
            const after = String(raw.content ?? before);
            const entry = {
              id: uid("p"),
              batchId,
              cardId: card.id,
              type: "worldbook",
              wbIndex: idx,
              label: `世界书 · ${raw.comment || wi[idx]?.comment || "新条目"}`,
              comment: raw.comment ?? wi[idx]?.comment ?? "新世界书条目",
              keys: Array.isArray(raw.keys)
                ? raw.keys
                : String(raw.keys || (wi[idx]?.keys || []).join(",")).split(/[,，、\n]/).map((k) => k.trim()).filter(Boolean),
              content: after,
              enabled: raw.enabled !== undefined ? !!raw.enabled : true,
              before,
              after,
              diff: buildLineDiff(before, after),
              selected: true,
            };
            stagedList.push(entry);
            added.push(entry);
            continue;
          }

          const field = raw.field;
          if (!ALL_TEXT_FIELDS.some((f) => f.key === field)) {
            errors.push({ field, reason: "INVALID_OR_UNSUPPORTED_FIELD" });
            continue;
          }
          const before = String(card.data[field] || "");
          let after = before;
          let mode = raw.mode || (raw.find !== undefined ? "replace" : "set");
          let matchedFind = raw.find;
          if (mode === "replace" && raw.find) {
            const m = flexFind(before, raw.find);
            if (m.ok) {
              matchedFind = m.matched;
              after = before.replace(m.matched, () => String(raw.replace ?? ""));
            } else if (raw.value !== undefined) {
              mode = "set";
              after = String(raw.value);
            } else {
              errors.push({ field, reason: "FIND_NOT_FOUND", hint: "请先用 read_slice 核对原文片段，或改用 mode:'set' + value" });
              continue;
            }
          } else {
            mode = "set";
            after = String(raw.value ?? raw.replace ?? "");
          }
          if (before === after) continue;
          const entry = {
            id: uid("p"),
            batchId,
            cardId: card.id,
            type: "field",
            field,
            label: fieldLabel(field),
            mode,
            find: matchedFind,
            replace: raw.replace,
            value: after,
            before,
            after,
            diff: buildLineDiff(before, after),
            selected: true,
          };
          stagedList.push(entry);
          added.push(entry);
        }

        if (added.length) {
          recordToolActivity("card.stage_patch", `已暂存 ${added.length} 项修改，未写入角色卡`, "待确认");
        }
        return {
          ok: added.length > 0 || errors.length === 0,
          batchId,
          stagedCount: added.length,
          totalPending: stagedList.length,
          errors,
          summary: added.length
            ? `已暂存 ${added.length} 项修改（当前共 ${stagedList.length} 项待确认）。`
            : `未暂存任何修改：${errors.map((e) => `${e.field}:${e.reason}`).join("；") || "内容无变化"}`,
        };
      },

      async apply_staged_patches() {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        const stagedList = getCardStaged(card.id);
        const picked = stagedList.filter((p) => p.selected);
        if (!picked.length) return { ok: false, error: "NO_SELECTED_PATCHES" };
        state.aiMutating = true;
        try {
          const snap = await ctx.snapshots.create(card.id, "pi-before-stage-apply");
          state.lastSnapId = snap?.id || null;
          const nextData = structuredClone(card.data);
          if (!Array.isArray(nextData.worldInfo)) nextData.worldInfo = [];

          const appliedBatches = new Set();
          for (const p of picked) {
            if (p.batchId) appliedBatches.add(p.batchId);
            if (p.type === "depth_prompt" && p.depthPrompt) {
              nextData.depth_prompt = p.depthPrompt;
            } else if (p.type === "worldbook") {
              if (p.wbIndex >= 0 && p.wbIndex < nextData.worldInfo.length) {
                nextData.worldInfo[p.wbIndex] = {
                  ...nextData.worldInfo[p.wbIndex],
                  comment: p.comment,
                  keys: p.keys,
                  content: p.content,
                  enabled: p.enabled,
                };
              } else {
                nextData.worldInfo.push({
                  id: Date.now(),
                  comment: p.comment,
                  keys: p.keys,
                  secondary_keys: [],
                  content: p.content,
                  enabled: p.enabled,
                  constant: false,
                  selective: true,
                  order: 100,
                  position: "before_char",
                });
              }
            } else if (p.type === "field") {
              const m = p.mode === "replace" && p.find ? flexFind(nextData[p.field] || "", p.find) : { ok: false };
              nextData[p.field] = m.ok ? String(nextData[p.field]).replace(m.matched, () => String(p.replace ?? "")) : p.after;
            }
          }

          const updated = await ctx.cards.commit(card.id, card.rev, nextData, {
            reason: "harness-agent:stage-apply",
            skipSnapshot: true,
          });
          state.card = updated;
          state.lastKnownData = structuredClone(updated.data);
          setCardStaged(stagedList.filter((p) => !p.selected), card.id);

          // Update historical stage_patch tool cards so they no longer stay stuck at "待确认"
          if (state.tree?.nodes) {
            for (const n of Object.values(state.tree.nodes)) {
              if (n.isStagePatch && (!n.batchId || appliedBatches.has(n.batchId))) {
                n.statusText = "已写入";
                n.statusCls = "ok";
                n.text = `已确认写入 v${updated.rev}，写入前快照已保留`;
              }
            }
            saveTree().catch(() => {});
          }

          recordToolActivity("card.apply_patch", `已确认写入 ${picked.length} 项修改 (v${updated.rev})`, "已写入");
          appendNode({
            role: "system",
            text: `已将 ${picked.length} 项暂存修改写入角色卡（v${updated.rev}），写入前快照已保存。`,
            snapshotId: state.lastSnapId,
          });
          return { ok: true, appliedCount: picked.length, rev: updated.rev, snapshotId: state.lastSnapId };
        } finally {
          state.aiMutating = false;
        }
      },

      async test_regex({ index, pattern, flags = "g", replace = "", sample = "" } = {}) {
        const card = await ensureFreshCard();
        let pat = pattern;
        let fl = flags;
        let rep = replace;
        if (index !== undefined && card) {
          const r = (card.data.regexScripts || [])[Number(index)];
          if (!r) return { ok: false, error: `REGEX_NOT_FOUND: ${index}` };
          const raw = String(r.findRegex || "");
          const m = raw.match(/^\/([\s\S]*)\/([gimsuy]*)$/);
          pat = m ? m[1] : raw;
          fl = m ? m[2] : "g";
          rep = String(r.replaceString || "");
        }
        try {
          const re = new RegExp(pat, fl);
          const text = String(sample || "");
          const matched = text.match(re);
          const output = text.replace(re, rep);
          recordToolActivity("regex.test", `正则测试 · 命中 ${matched ? matched.length : 0} 处`);
          return { ok: true, matchedCount: matched ? matched.length : 0, output: pruneForLlm(output, 600) };
        } catch (err) {
          return { ok: false, error: `REGEX_ERROR: ${err.message}` };
        }
      },

      async update_plan({ steps = [] } = {}) {
        const list = Array.isArray(steps) ? steps : [];
        state.planSteps = list
          .map((s) => ({
            step: String(s?.step || s?.title || "").trim(),
            status: ["pending", "in_progress", "completed"].includes(s?.status) ? s.status : "pending",
          }))
          .filter((s) => s.step);
        recordToolActivity("agent.update_plan", `计划更新 · ${state.planSteps.length} 步`);
        return { ok: true, count: state.planSteps.length, summary: `已更新 ${state.planSteps.length} 步执行计划` };
      },

      async rollback_snapshot({ snapId } = {}) {
        const card = await ensureFreshCard();
        const target = snapId || state.lastSnapId;
        if (!card || !target) return { ok: false, error: "NO_SNAPSHOT_AVAILABLE" };
        state.aiMutating = true;
        try {
          const restored = await ctx.snapshots.rollback(card.id, target);
          state.card = restored;
          state.lastKnownData = structuredClone(restored.data);
          recordToolActivity("card.rollback", `已回滚至 v${restored.rev}`);
          return { ok: true, rev: restored.rev, snapshotId: target };
        } finally {
          state.aiMutating = false;
        }
      },

      async search_card({ query = "", useRegex = false, maxHits = 20 } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        const q = String(query || "").trim();
        if (!q) return { ok: false, error: "EMPTY_QUERY" };
        const limit = Math.max(1, Math.min(50, Number(maxHits) || 20));
        let re = null;
        if (useRegex) {
          try {
            re = new RegExp(q, "gi");
          } catch (e) {
            return { ok: false, error: `INVALID_REGEX: ${e.message}` };
          }
        }
        const qLow = q.toLowerCase();
        const hits = [];
        const pushHit = (loc, text) => {
          if (hits.length >= limit) return;
          const str = String(text || "");
          if (!str) return;
          if (re) {
            re.lastIndex = 0;
            const m = re.exec(str);
            if (!m) return;
            const idx = m.index;
            const start = Math.max(0, idx - 40);
            const end = Math.min(str.length, idx + m[0].length + 60);
            hits.push({ ...loc, offset: idx, match: m[0].slice(0, 80), snippet: str.slice(start, end) });
          } else {
            const idx = str.toLowerCase().indexOf(qLow);
            if (idx < 0) return;
            const start = Math.max(0, idx - 40);
            const end = Math.min(str.length, idx + q.length + 60);
            hits.push({ ...loc, offset: idx, match: str.slice(idx, idx + q.length), snippet: str.slice(start, end) });
          }
        };

        const d = card.data || {};
        for (const f of ["name", "description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions"]) {
          pushHit({ target: "field", field: f }, d[f]);
        }
        if (d.depth_prompt?.prompt) {
          pushHit({ target: "depth_prompt", field: "depth_prompt" }, d.depth_prompt.prompt);
        }
        const wi = Array.isArray(d.worldInfo) ? d.worldInfo : [];
        for (let i = 0; i < wi.length && hits.length < limit; i++) {
          const e = wi[i] || {};
          const keys = Array.isArray(e.keys) ? e.keys.join(", ") : "";
          const combined = `${e.comment || ""} | ${keys} | ${e.content || ""}`;
          pushHit({ target: "worldbook", index: i, comment: e.comment || "", keys: e.keys || [], position: e.position || "" }, combined);
        }
        const scripts = Array.isArray(d.regexScripts) ? d.regexScripts : [];
        for (let i = 0; i < scripts.length && hits.length < limit; i++) {
          const s = scripts[i] || {};
          const combined = `${s.scriptName || ""} | ${s.findRegex || ""} | ${s.replaceString || ""}`;
          pushHit({ target: "regex", index: i, scriptName: s.scriptName || "" }, combined);
        }
        recordToolActivity("card.search", `全卡检索「${ellipsize(q, 18)}」· ${hits.length} 处命中`);
        return { ok: true, query: q, totalHits: hits.length, truncated: hits.length >= limit, hits };
      },

      async simulate_worldbook({ text = "", allowRecursion = true, maxPasses = 3 } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        if (typeof ctx.worldbook?.simulate !== "function") {
          return { ok: false, error: "SIMULATE_NOT_SUPPORTED" };
        }
        const sim = await ctx.worldbook.simulate(card.id, String(text || ""), {
          allowRecursion: allowRecursion !== false,
          maxPasses: Math.max(1, Math.min(8, Number(maxPasses) || 3)),
        });
        recordToolActivity("worldbook.simulate", `触发 ${sim.hitCount}/${sim.totalEntries} 条 · 约 ${sim.approxTokens} tokens`);
        return {
          ok: true,
          summary: `触发 ${sim.hitCount}/${sim.totalEntries} 条（共 ${sim.totalChars} 字，约 ${sim.approxTokens} tokens）`,
          ...sim,
        };
      },

      async verify_card() {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        if (typeof ctx.verify?.card !== "function") {
          return { ok: false, error: "VERIFY_NOT_SUPPORTED" };
        }
        const report = await ctx.verify.card(card.id);
        recordToolActivity("card.verify", `${report.ok ? "通过" : "发现错误"} · ${report.errorCount} 错 / ${report.warningCount} 警告`);
        return {
          ok: true,
          summary: `${report.ok ? "校验通过" : "存在阻塞错误"}：${report.errorCount} 错 / ${report.warningCount} 警告（常驻约 ${report.budget?.approxAlwaysActiveTokens ?? 0} tokens）`,
          ...report,
        };
      },

      async test_regex_render({ text = "", viewportWidth = 390, captureScreenshot = false } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        if (typeof ctx.verify?.regex !== "function") {
          return { ok: false, error: "REGEX_PROBE_NOT_SUPPORTED" };
        }
        const vw = Math.max(280, Math.min(1280, Number(viewportWidth) || 390));
        const trace = await ctx.verify.regex(card.id, String(text || ""));
        let domProbe = null;
        let screenshot = null;

        if (typeof document !== "undefined" && document.body) {
          const iframe = document.createElement("iframe");
          iframe.setAttribute("sandbox", "allow-same-origin");
          iframe.style.cssText = `position:fixed;left:-99999px;top:0;width:${vw}px;height:800px;border:0;visibility:hidden;pointer-events:none;`;
          const docHtml = `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box}html,body{margin:0;padding:10px;width:${vw}px;background:#141418;color:#ececf2;font:14px/1.6 system-ui,-apple-system,sans-serif;overflow-x:auto;word-break:break-word;}</style></head><body><div id="cw-probe-root">${trace.renderedHtml || ""}</div></body></html>`;
          try {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 600);
              iframe.onload = () => { clearTimeout(timer); resolve(); };
              iframe.srcdoc = docHtml;
              document.body.appendChild(iframe);
            });
            const idoc = iframe.contentDocument;
            const root = idoc?.getElementById("cw-probe-root");
            if (idoc && root) {
              const clientWidth = idoc.documentElement.clientWidth || vw;
              const scrollWidth = Math.max(idoc.documentElement.scrollWidth || 0, root.scrollWidth || 0);
              const scrollHeight = Math.max(root.scrollHeight || 0, idoc.body.scrollHeight || 0);
              const els = [...root.querySelectorAll("*")];
              let zeroSizedElements = 0;
              let brokenImages = 0;
              for (const el of els) {
                const tag = el.tagName.toLowerCase();
                if (tag === "style" || tag === "br" || tag === "wbr" || tag === "hr") continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0 && (el.textContent || "").trim().length > 0) zeroSizedElements += 1;
                if (tag === "img" && (!el.complete || el.naturalWidth === 0)) brokenImages += 1;
              }
              const visibleTextLen = (root.innerText || root.textContent || "").trim().length;
              domProbe = {
                viewportWidth: vw,
                clientWidth,
                scrollWidth,
                scrollHeight,
                overflowX: scrollWidth > clientWidth + 1,
                overflowPx: Math.max(0, Math.round(scrollWidth - clientWidth)),
                zeroSizedElements,
                brokenImages,
                visibleTextLen,
                emptyRender: trace.inputLen > 0 && visibleTextLen === 0 && els.length === 0,
              };

              if (captureScreenshot) {
                const MAX_SCREENSHOTS = 10;
                const capH = Math.max(120, Math.min(1600, scrollHeight + 24));
                try {
                  const xhtml = new XMLSerializer().serializeToString(idoc.documentElement);
                  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${capH}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
                  const img = new Image();
                  const dataUrl = await new Promise((res, rej) => {
                    const t = setTimeout(() => rej(new Error("SCREENSHOT_TIMEOUT")), 1200);
                    img.onload = () => {
                      clearTimeout(t);
                      try {
                        const canvas = document.createElement("canvas");
                        canvas.width = vw;
                        canvas.height = capH;
                        const c2d = canvas.getContext("2d");
                        c2d.fillStyle = "#141418";
                        c2d.fillRect(0, 0, vw, capH);
                        c2d.drawImage(img, 0, 0);
                        res(canvas.toDataURL("image/webp", 0.78));
                      } catch (e) {
                        rej(e);
                      }
                    };
                    img.onerror = () => { clearTimeout(t); rej(new Error("SVG_FOREIGN_OBJECT_FAILED")); };
                    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
                  });
                  const shotId = uid("shot");
                  state.renderScreenshots.push({ id: shotId, ts: Date.now(), width: vw, height: capH, dataUrl });
                  while (state.renderScreenshots.length > MAX_SCREENSHOTS) state.renderScreenshots.shift();
                  screenshot = { ok: true, id: shotId, width: vw, height: capH, storedCount: state.renderScreenshots.length, maxSlots: MAX_SCREENSHOTS, approxBytes: dataUrl.length };
                } catch (shotErr) {
                  screenshot = { ok: false, error: String(shotErr?.message || shotErr), maxSlots: MAX_SCREENSHOTS, storedCount: state.renderScreenshots.length };
                }
              }
            }
          } finally {
            iframe.remove();
          }
        }

        const overflowHint = domProbe?.overflowX ? ` · 横向溢出 +${domProbe.overflowPx}px` : "";
        recordToolActivity("regex.render_probe", `命中 ${trace.appliedCount} 条正则${overflowHint}`);
        return {
          ok: true,
          summary: `命中 ${trace.appliedCount}/${trace.scriptCount} 条正则${trace.wipedOut ? "（警告：输出被清空）" : ""}${trace.unclosedTags.length ? `（未闭合标签：${trace.unclosedTags.join(",")}）` : ""}${overflowHint}`,
          scriptCount: trace.scriptCount,
          appliedCount: trace.appliedCount,
          matchedScripts: trace.matchedScripts,
          inputLen: trace.inputLen,
          outputLen: trace.outputLen,
          unchanged: trace.unchanged,
          wipedOut: trace.wipedOut,
          unclosedTags: trace.unclosedTags,
          domProbe,
          screenshot,
          renderedSnippet: pruneForLlm(trace.renderedHtml, 700),
        };
      },

      async inspect_prompt_stack({ text = "", allowRecursion = true, maxPasses = 3 } = {}) {
        const card = await ensureFreshCard();
        if (!card) return { ok: false, error: "NO_ACTIVE_CARD" };
        if (typeof ctx.verify?.promptStack !== "function") {
          return { ok: false, error: "PROMPT_STACK_NOT_SUPPORTED" };
        }
        const stack = await ctx.verify.promptStack(card.id, String(text || ""), {
          allowRecursion: allowRecursion !== false,
          maxPasses: Math.max(1, Math.min(5, Number(maxPasses) || 3)),
        });
        recordToolActivity("prompt.disasm", `${stack.blockCount} 块 · ~${stack.totalApproxTokens} tok · 静态前缀 ${Math.round(stack.staticPrefixRatio * 100)}%`);
        return {
          ok: true,
          summary: `共 ${stack.blockCount} 块（约 ${stack.totalApproxTokens} tokens，静态前缀占比 ${Math.round(stack.staticPrefixRatio * 100)}%${stack.cacheBustWarnings.length ? `，${stack.cacheBustWarnings.length} 处缓存破坏警告` : ""}）`,
          ...stack,
        };
      },

      async search_workspace_refs({ query = "", maxHits = 8 } = {}) {
        if (typeof ctx.workspaces?.searchRefs !== "function") {
          return { ok: false, error: "WORKSPACES_NOT_SUPPORTED" };
        }
        const res = await ctx.workspaces.searchRefs(String(query || ""), { maxHits: Math.max(1, Math.min(20, Number(maxHits) || 8)) });
        recordToolActivity("workspace.search", `参考资料检索「${ellipsize(query, 16)}」· ${res.totalHits || 0} 命中`);
        return { summary: `命名空间「${res.namespace || "默认"}」命中 ${res.totalHits || 0} 条参考片段`, ...res };
      },

      async search_rphub_source({ query = "", maxHits = 6 } = {}) {
        if (typeof ctx.rphubSource?.search !== "function") {
          return { ok: false, error: "RPHUB_SOURCE_NOT_SUPPORTED" };
        }
        const res = await ctx.rphubSource.search(String(query || ""), { maxHits: Math.max(1, Math.min(10, Number(maxHits) || 6)) });
        recordToolActivity("rphub.source", res.ok ? `源码检索「${ellipsize(query, 16)}」· ${res.hits.length} 块` : `源码未缓存`);
        return { summary: res.ok ? `RP-Hub 源码命中 ${res.hits.length}/${res.totalMatches} 块` : res.error, ...res };
      },

      async load_skill({ name = "" } = {}) {
        if (typeof ctx.skills?.load !== "function") {
          return { ok: false, error: "SKILLS_NOT_SUPPORTED" };
        }
        const sk = await ctx.skills.load(String(name || ""));
        if (!sk) return { ok: false, error: `SKILL_NOT_FOUND: ${name}` };
        recordToolActivity("skill.load", `已按需加载技能「${sk.name}」(${sk.chars} 字)`);
        return {
          ok: true,
          summary: `已加载技能「${sk.name}」`,
          name: sk.name,
          description: sk.description,
          content: sk.content,
        };
      },
    };

    // --- Slash Commands ---
    async function runCompaction(focus = "", silent = false) {
      const path = getActivePath();
      const turns = path.filter((n) => n.role === "user" || n.role === "assistant" || n.role === "coedit");
      if (turns.length < 2) {
        if (!silent) ctx.ui?.toast?.("当前分支对话较短，暂无需压缩");
        return false;
      }
      let summary = "";
      try {
        const transcript = turns.slice(-16).map((n) => `${n.role.toUpperCase()}: ${pruneForLlm(n.text, 260)}`).join("\n");
        const resp = await ctx.ai.invoke({
          messages: [
            { role: "system", content: "将以下角色卡协作记录浓缩为 180 字以内中文要点，保留已确定改动与待办。" },
            { role: "user", content: `${focus ? `重点保留：${focus}\n\n` : ""}${transcript}` },
          ],
          stream: false,
        });
        summary = String(resp.output || resp.text || "").trim();
      } catch {
        summary = turns.slice(-6).map((n) => `• [${n.role}] ${ellipsize(n.text, 85)}`).join("\n");
      }
      const retainedNotes = [];
      const pendingStaged = getCardStaged(state.cardId);
      if (pendingStaged.length) retainedNotes.push(`待审阅暂存修改：${pendingStaged.length} 项`);
      if (state.planSteps.length) retainedNotes.push(`进行中计划：${state.planSteps.filter((s) => s.status !== "completed").map((s) => s.step).join(" → ")}`);
      const ops = extractCompactionOps(path);
      if (ops.readTargets.length) retainedNotes.push(`已读目标：${ops.readTargets.join("、")}`);
      if (ops.modifiedTargets.length) retainedNotes.push(`已改动记录：${ops.modifiedTargets.join("；")}`);
      if (ops.activeSkills.length) {
        retainedNotes.push(`已激活技能（持续生效）：${ops.activeSkills.map((s) => s.name).join("、")}`);
      }
      const skillCarry = ops.activeSkills.length
        ? `\n\n[跨压缩持续生效技能]\n${ops.activeSkills.map((s) => `### /${s.name}\n${s.content}`).join("\n\n")}`
        : "";
      const finalCompactText = (retainedNotes.length
        ? `${summary || "已压缩历史上下文。"}\n\n[跨窗口保留]\n${retainedNotes.map((x) => "• " + x).join("\n")}`
        : (summary || "已压缩历史上下文。")) + skillCarry;
      appendNode({
        role: "compact",
        label: "compact",
        text: finalCompactText,
        compactionDetails: ops,
        retainAcrossWindows: true,
      });
      renderAll();
      if (!silent) ctx.ui?.toast?.("已完成 /compact 上下文压缩");
      return true;
    }

    async function handleSlashCommand(rawInput) {
      const trimmed = String(rawInput || "").trim();
      const [cmdRaw, ...rest] = trimmed.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const arg = rest.join(" ").trim();

      if (cmd === "/form") {
        wsCtrl.deactivate();
        ctx.ui?.toast?.("已切回传统表单工坊（Pi 会话树保留在后台）");
        return true;
      }
      if (cmd === "/tree") {
        if (arg && state.tree?.nodes?.[arg]) {
          state.tree.activeId = arg;
          await saveTree();
          ctx.ui?.toast?.(`已切换至节点 ${arg}`);
        } else {
          switchView("session");
        }
        renderAll();
        return true;
      }
      if (cmd === "/fork") {
        // Real branching: if target is a leaf with a parent (not root), fork as a sibling from its parent so a genuine 2nd branch is created!
        const hasExplicitNode = !!(arg && state.tree?.nodes?.[arg]);
        const targetNode = state.tree?.nodes?.[hasExplicitNode ? arg : state.tree?.activeId];
        const childrenMap = getTreeChildrenMap();
        const isLeaf = targetNode && !(childrenMap.get(targetNode.id)?.length);
        const forkParentId = hasExplicitNode
          ? targetNode.id
          : (isLeaf && targetNode.parentId ? targetNode.parentId : (targetNode?.id || state.tree.rootId));
        const label = (!hasExplicitNode && arg) ? arg : `branch-${getBranchCount() + 1}`;
        appendNode(
          { role: "system", label, text: `已创建新分支「${label}」——原分支已保留，可随时在「会话」切回。` },
          forkParentId
        );
        renderAll();
        ctx.ui?.toast?.(`已分叉分支：${label}`);
        return true;
      }
      if (cmd === "/compact") {
        await runCompaction(arg, false);
        return true;
      }
      if (cmd === "/rollback") {
        const res = await tools.rollback_snapshot({ snapId: arg || undefined });
        appendNode({
          role: "system",
          text: res.ok ? `已回滚至快照 ${res.snapshotId}（v${res.rev}）。` : `回滚失败：${res.error}`,
        });
        renderAll();
        return true;
      }
      if (cmd === "/review") {
        state.stagedSheetOpen = true;
        renderPatchSheet();
        return true;
      }
      if (cmd === "/clear") {
        appendNode(
          { role: "system", label: `fresh-${getBranchCount() + 1}`, text: "已从根节点开启新分支（旧分支仍保存在「会话」中）。" },
          state.tree.rootId
        );
        renderAll();
        return true;
      }
      if (cmd === "/mode") {
        const next = arg.toLowerCase();
        if (!["plan", "suggest", "auto-edit"].includes(next)) {
          appendNode({
            role: "system",
            text: `当前执行策略：${state.approvalMode}。可选：/mode plan（只读规划）· /mode suggest（暂存确认，默认）· /mode auto-edit（自动写入+快照保护）`,
          });
        } else {
          state.approvalMode = next;
          const descMap = { plan: "只读规划（禁止写入）", suggest: "暂存确认（需审阅 Diff）", "auto-edit": "自动写入（自动留快照）" };
          appendNode({ role: "system", text: `已切换执行策略为 ${next}（${descMap[next]}）。` });
          ctx.ui?.toast?.(`执行策略：${next}`);
        }
        renderAll();
        return true;
      }
      if (cmd === "/plan") {
        if (arg === "clear") {
          state.planSteps = [];
          appendNode({ role: "system", text: "已清空当前执行计划。" });
        } else if (!state.planSteps.length) {
          appendNode({ role: "system", text: "当前暂无进行中的执行计划。" });
        } else {
          const lines = state.planSteps.map((s) => `${s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]"} ${s.step}`);
          appendNode({ role: "system", text: `当前执行计划：\n${lines.join("\n")}` });
        }
        renderAll();
        return true;
      }
      if (cmd === "/help") {
        appendNode({
          role: "system",
          text:
            "可用命令：/mode plan|suggest|auto-edit · /plan [clear] · /fork [分支名] · /tree · /compact · /review · /rollback · /clear · /form\n" +
            "快捷键：运行中 Enter=Steering 纠偏 · Alt+Enter=Follow-up 排队 · Esc=中止并退回输入框 · Alt+↑=召回排队消息",
        });
        renderAll();
        return true;
      }
      // Support explicit /<skill-name> [prompt] like Claude Code slash skills
      if (typeof ctx.skills?.load === "function" && cmd.length > 1) {
        const skillName = cmd.startsWith("/skill:") ? cmd.slice(7) : cmd.slice(1);
        const sk = await ctx.skills.load(skillName);
        if (sk) {
          const skPayload = { ok: true, name: sk.name, description: sk.description, content: sk.content };
          const skSplit = splitToolResultForStorage("load_skill", skPayload);
          appendNode({
            role: "tool",
            toolName: "load_skill",
            text: `已通过 /skill:${sk.name} 激活技能（${sk.chars} 字）`,
            llmContent: skSplit.llmContent,
            uiDetails: skSplit.uiDetails,
            rawResult: JSON.stringify(skPayload),
            statusText: "已加载",
            statusCls: "ok",
          });
          renderAll();
          if (arg) {
            await runTurn(arg);
          } else {
            ctx.ui?.toast?.(`已激活技能「${sk.name}」，请继续输入你的需求`, "success");
          }
          return true;
        }
      }
      return false;
    }

    // --- Native OpenAI Function Calling Tool Schema ---
    const PI_OPENAI_TOOLS = [
      {
        type: "function",
        function: {
          name: "inspect_index",
          description: "查看当前角色卡所有字段字数、世界书目录与正则脚本目录。",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "read_slice",
          description: "按需切片读取指定字段或世界书条目内容。",
          parameters: {
            type: "object",
            properties: {
              target: { type: "string", enum: ["field", "worldbook"], description: "读取目标类型，默认 field" },
              field: { type: "string", description: "字段名（如 name/description/personality/scenario/first_mes/mes_example/creator_notes/system_prompt/post_history_instructions/depth_prompt）" },
              keyword: { type: "string", description: "世界书关键词过滤" },
              index: { type: "integer", description: "世界书条目真实索引（0-based）" },
              offset: { type: "integer", description: "字符偏移量，默认 0" },
              limit: { type: "integer", description: "读取长度，默认 2400" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search_card",
          description: "全卡精准检索：跨所有文本字段、全部世界书条目（无 8 条截断）与正则脚本查找关键词或正则。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索关键词或正则表达式" },
              useRegex: { type: "boolean", description: "是否按正则匹配，默认 false" },
              maxHits: { type: "integer", description: "最大命中数，默认 20，上限 50" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "simulate_worldbook",
          description: "对给定对话/文本运行真实世界书触发仿真（含常驻条目、关键词/正则、selective 次关键词与多轮递归）。",
          parameters: {
            type: "object",
            properties: {
              text: { type: "string", description: "用于模拟触发的对话文本或开场白片段" },
              allowRecursion: { type: "boolean", description: "是否启用多轮递归触发，默认 true" },
              maxPasses: { type: "integer", description: "最大递归轮数，默认 3" },
            },
            required: ["text"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "verify_card",
          description: "运行全卡领域校验：导出校验、开场白全角标点配对、RP-Hub 世界书三位置与常驻规范、正则语法与开场白实时渲染验证、常驻 token 预算。",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "test_regex_render",
          description: "对给定文本运行全量正则替换流水线，并在手机/指定宽度沙盒中探测真实 DOM 排版（横向溢出、未闭合标签、塌陷/清空），可选离屏截图（最多存 10 张）。",
          parameters: {
            type: "object",
            properties: {
              text: { type: "string", description: "要测试的文本（留空默认使用当前开场白 first_mes）" },
              viewportWidth: { type: "integer", description: "测试视口宽度（px），默认 390（手机屏宽）" },
              captureScreenshot: { type: "boolean", description: "是否离屏截图并存入 10 张环形槽，默认 false" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "inspect_prompt_stack",
          description: "反汇编当前卡发给大模型的真实提示词栈顺序，查看各块 token 占比、注意力位置区段与 Prompt Cache 静态前缀稳定性警告。",
          parameters: {
            type: "object",
            properties: {
              text: { type: "string", description: "用于模拟世界书触发的对话样本文本" },
              allowRecursion: { type: "boolean", description: "是否启用世界书多轮递归，默认 true" },
              maxPasses: { type: "integer", description: "最大递归轮数，默认 3" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search_workspace_refs",
          description: "在当前命名空间已挂载的参考资料（参考卡、设定 TXT/MD 等）中按关键词检索片段。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索关键词" },
              maxHits: { type: "integer", description: "最大命中数，默认 8" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search_rphub_source",
          description: "检索本地缓存的 RP-Hub 真实源码索引，用于核实字段、世界书位置、正则渲染或 UI 运行时规则。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "源码检索词（如 at_depth、regexScripts、replaceString）" },
              maxHits: { type: "integer", description: "返回块数，默认 6" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "load_skill",
          description: "按需加载已启用技能（SKILL.md）的完整指令正文。仅在当前任务匹配 available_skills 目录中的某条技能描述时调用。",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "available_skills 目录中的技能名称" },
            },
            required: ["name"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "stage_patch",
          description: "暂存精准修改补丁（支持 field / depth_prompt / worldbook）。auto-edit 模式下会自动留快照并提交。",
          parameters: {
            type: "object",
            properties: {
              patches: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", enum: ["field", "depth_prompt", "worldbook"] },
                    field: { type: "string" },
                    find: { type: "string" },
                    replace: { type: "string" },
                    value: { type: "string" },
                    action: { type: "string", enum: ["add", "update", "delete"] },
                    index: { type: "integer" },
                    entry: { type: "object" },
                    depth: { type: "integer" },
                    role: { type: "string" },
                  },
                },
              },
            },
            required: ["patches"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "test_regex",
          description: "在安全执行器中测试单条正则替换效果。",
          parameters: {
            type: "object",
            properties: {
              findRegex: { type: "string" },
              replaceString: { type: "string" },
              sample: { type: "string" },
            },
            required: ["findRegex", "sample"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "update_plan",
          description: "维护可视化多步执行计划清单。",
          parameters: {
            type: "object",
            properties: {
              steps: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    step: { type: "string" },
                    status: { type: "string", enum: ["pending", "in_progress", "completed"] },
                  },
                  required: ["step"],
                },
              },
            },
            required: ["steps"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "rollback_snapshot",
          description: "将角色卡回滚至指定快照或最近一次快照。",
          parameters: {
            type: "object",
            properties: {
              snapId: { type: "string" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "done",
          description: "任务完成时调用，向用户输出最终中文总结。",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string", description: "给用户的清晰中文回复" },
            },
            required: ["summary"],
          },
        },
      },
    ];

    function extractBalancedJsonObject(str) {
      const text = String(str || "");
      let start = -1;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') {
          inStr = true;
          continue;
        }
        if (ch === "{") {
          if (depth === 0) start = i;
          depth++;
        } else if (ch === "}" && depth > 0) {
          depth--;
          if (depth === 0 && start >= 0) {
            try {
              return JSON.parse(text.slice(start, i + 1));
            } catch {
              start = -1;
            }
          }
        }
      }
      return null;
    }

    // --- Pi Agent Core Loop ---
    function buildSystemPrompt() {
      const agentsText = getEffectiveAgentsText();
      const agentsBlock = agentsText ? `\n\n[AGENTS.md 创作规范]\n${agentsText}` : "";
      const skillsBlock = state.skillCatalogBlock ? `\n\n<available_skills>\n（渐进式按需加载：若任务匹配以下任一技能，先调用 load_skill({ name }) 读取完整指令再执行）\n${state.skillCatalogBlock}\n</available_skills>` : "";
      const modeRule =
        state.approvalMode === "plan"
          ? "当前执行策略 = plan（只读规划）：禁止调用 stage_patch / rollback_snapshot，只做只读调查与方案规划。"
          : state.approvalMode === "auto-edit"
            ? "当前执行策略 = auto-edit（自动写入）：调用 stage_patch 后系统会自动留快照并提交写入，请确保 patch 精准无误。"
            : "当前执行策略 = suggest（暂存确认）：所有修改必须经 stage_patch 暂存，由用户审阅 Diff 后决定写入。";
      return (
        "你是嵌入「角色卡工坊 Canary 0.1.5.0」的 Pi × Codex 领域 Agent（RP-Hub 角色卡专用协作模式）。\n" +
        "核心规则：\n" +
        "1. 精准读卡与全卡检索：先用 inspect_index 看目录，用 search_card 跨全卡/全量世界书/正则精准检索，用 read_slice 按需切片读取；多个只读工具可并行调用。\n" +
        "2. 领域校验与渲染闭环：改完世界书用 simulate_worldbook 核对精确触发词；改完正则/UI 用 test_regex_render 在 390px 手机视口下测真实 DOM 溢出与标签闭合；排查 token 成本或遗忘用 inspect_prompt_stack 看反汇编与缓存前缀；结束前跑 verify_card 确认无阻塞错误再 done。\n" +
        `3. ${modeRule}\n` +
        "4. 任务规划：多步复杂修改可调用 update_plan 维护可视化步骤清单（pending/in_progress/completed）。\n" +
        "5. RP-Hub 上游规范：\n" +
        "   - 字段：name（轻小说/Galgame标题，禁冒号与林/苏/婉儿）、description（约100字引言，用「你」不用{{user}}）、personality（详尽设定，强制用{{user}}，禁琥珀色，世界观卡禁预设NPC群像）、first_mes（轻小说互动风，禁代替{{user}}言行，对白用全角『』、心理用全角（），动作环境不入圆括号，禁破折号停顿与不是……而是……）、creator_notes（#标签）。\n" +
        "   - 世界书：仅允许 before_char/after_char（constant=true）与 at_depth（constant=false + 精准关键词），必填常驻「样式规范」；不要使用 RP-Hub 不支持的 alternate_greetings。\n" +
        "   - 正则：单行内联 CSS 阅读卡片四件套，markdownOnly 与 promptOnly 互斥，严禁 Emoji 与蓝紫霓虹/廉价玻璃拟态模板审美。\n" +
        "6. 人机共编：用户会随时手改字段，收到 [人机共编同步] 或 [Steering] 后立即基于最新状态调整。\n" +
        "7. 工具调用协议：优先使用原生 Function Calling（tools）调用工具；若当前模型接口不支持原生 tools，则严格输出单个 JSON 对象：\n" +
        '   单工具：{"tool":"inspect_index|read_slice|search_card|simulate_worldbook|verify_card|update_plan|stage_patch|test_regex|rollback_snapshot|done","args":{...},"thought":"简短思考"}\n' +
        '   并行只读批处理：{"thought":"简短思考","tool_calls":[{"tool":"read_slice","args":{"field":"description"}},{"tool":"verify_card","args":{}}]}\n' +
        '   stage_patch 格式：{"patches":[{"type":"field","field":"personality","find":"原文","replace":"替换"}]}（支持 field/depth_prompt/worldbook）\n' +
        '   完成时调用 done 工具或输出：{"tool":"done","args":{"summary":"给用户的清晰中文回复"}}' +
        agentsBlock +
        skillsBlock
      );
    }

    async function runTurn(userGoal) {
      const text = String(userGoal || "").trim();
      if (!text) return;
      if (text.startsWith("/")) {
        if (await handleSlashCommand(text)) return;
      }
      if (state.running) {
        state.steeringQueue.push(text);
        renderAll();
        return;
      }

      // Auto-compact if enabled and context usage >= 75%
      if (state.autoCompact && computeContextBreakdown().ratio >= 0.75) {
        await runCompaction("自动压缩", true);
      }

      const deltas = getCardDeltas(state.cardId);
      if (deltas.length > 0) {
        const summary = deltas
          .splice(0, deltas.length)
          .map((d) => `${d.label}(${d.delta >= 0 ? "+" : ""}${d.delta}字)`)
          .join("、");
        appendNode({ role: "coedit", text: `人机共编同步：你手动修改了 ${summary}，已自动带入本次上下文。` });
      }

      appendNode({ role: "user", text });
      if (typeof ctx.skills?.getCatalog === "function") {
        try {
          const cat = await ctx.skills.getCatalog();
          state.skillCatalogBlock = cat.map((s) => `- ${s.name}: ${s.description}`).join("\n");
        } catch { state.skillCatalogBlock = ""; }
      }
      state.running = true;
      state.runningLabel = "思考中...";
      state.abortCtrl = new AbortController();
      renderAll();

      const READ_ONLY_TOOLS = new Set(["inspect_index", "read_slice", "search_card", "simulate_worldbook", "verify_card", "test_regex_render", "inspect_prompt_stack", "search_workspace_refs", "search_rphub_source", "load_skill", "test_regex", "update_plan"]);
      const seenFingerprints = new Map();
      const MAX_STEPS = 12;

      try {
        for (let step = 1; step <= MAX_STEPS; step++) {
          if (state.abortCtrl?.signal?.aborted) break;
          const path = getActivePath();
          const messages = [{ role: "system", content: buildSystemPrompt() }, ...getContextMessagesFromPath(path)];
          state.runningLabel = `思考中 · Step ${step}/${MAX_STEPS} · ${state.approvalMode}`;
          updateStatusOnly();

          let resp;
          const invokeBase = {
            messages,
            stream: true,
            signal: state.abortCtrl.signal,
            onChunk: ({ output }) => {
              state.runningLabel = `生成中 · Step ${step} (${(output || "").length} 字)`;
              updateStatusOnly();
            },
          };
          if (!state.nativeToolsUnsupported) {
            try {
              resp = await ctx.ai.invoke({ ...invokeBase, tools: PI_OPENAI_TOOLS, tool_choice: "auto" });
            } catch (toolErr) {
              const errMsg = String(toolErr?.message || toolErr);
              if (/400|422|tool|function/i.test(errMsg) && !state.abortCtrl?.signal?.aborted) {
                state.nativeToolsUnsupported = true;
                resp = await ctx.ai.invoke(invokeBase);
              } else {
                throw toolErr;
              }
            }
          } else {
            resp = await ctx.ai.invoke(invokeBase);
          }

          const raw = String(resp.output || resp.text || "").trim();
          const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
          let cmd = null;

          // Priority 1: Native OpenAI Function Calling tool_calls
          if (Array.isArray(resp.toolCalls) && resp.toolCalls.length > 0) {
            const parsedNative = resp.toolCalls
              .filter((tc) => tc && tc.name)
              .map((tc) => {
                let parsedArgs = {};
                const rawArgSrc = tc.args ?? tc.arguments ?? tc.rawArguments;
                if (rawArgSrc && typeof rawArgSrc === "object") {
                  parsedArgs = rawArgSrc;
                } else if (typeof rawArgSrc === "string" && rawArgSrc.trim()) {
                  try {
                    parsedArgs = JSON.parse(rawArgSrc);
                  } catch {
                    parsedArgs = extractBalancedJsonObject(rawArgSrc) || {};
                  }
                }
                return { tool: String(tc.name), args: parsedArgs };
              });
            if (parsedNative.length > 0) {
              if (parsedNative.length === 1 && parsedNative[0].tool === "done") {
                cmd = { tool: "done", args: parsedNative[0].args, thought: raw };
              } else {
                cmd = { thought: raw, tool_calls: parsedNative };
              }
            }
          }

          // Priority 2: Balanced JSON fallback for models without native tool_calls
          if (!cmd) {
            try {
              cmd = JSON.parse(stripped);
            } catch {
              cmd = extractBalancedJsonObject(stripped);
            }
          }

          const rawRecord = stripped || (cmd ? JSON.stringify(cmd) : "");

          if (!cmd || (!cmd.tool && !Array.isArray(cmd.tool_calls))) {
            appendNode({ role: "assistant", text: raw || "（模型返回为空）", think: resp.think || "", usage: resp.usage || null });
            renderAll();
            break;
          }
          if (cmd.tool === "done") {
            appendNode({
              role: "assistant",
              text: String(cmd.args?.summary || cmd.thought || "已完成。"),
              think: resp.think || "",
              rawJson: rawRecord,
              usage: resp.usage || null,
              showActions: true,
            });
            renderAll();
            break;
          }

          const calls = Array.isArray(cmd.tool_calls) && cmd.tool_calls.length > 0
            ? cmd.tool_calls.filter((c) => c && typeof c.tool === "string").map((c) => ({ tool: c.tool, args: c.args || {} }))
            : [{ tool: cmd.tool, args: cmd.args || {} }];

          if (calls.length === 1 && calls[0].tool === "done") {
            appendNode({
              role: "assistant",
              text: String(calls[0].args?.summary || cmd.thought || "已完成。"),
              think: resp.think || "",
              rawJson: rawRecord,
              usage: resp.usage || null,
              showActions: true,
            });
            renderAll();
            break;
          }

          const fp = JSON.stringify(calls);
          const repCount = (seenFingerprints.get(fp) || 0) + 1;
          seenFingerprints.set(fp, repCount);
          if (repCount >= 2) {
            appendNode({ role: "assistant", text: cmd.thought || "", rawJson: rawRecord, silentToolCall: true });
            appendNode({
              role: "tool",
              toolName: "loop.guard",
              text: `检测到重复调用（第 ${repCount} 次），已提示模型推进下一步`,
              rawResult: JSON.stringify({ ok: false, error: "LOOP_GUARD: repeated identical tool call; advance or call done." }),
              statusText: "纠偏",
              statusCls: "warn",
            });
            renderAll();
            continue;
          }

          appendNode({
            role: "assistant",
            text: cmd.thought || "",
            think: resp.think || "",
            rawJson: rawRecord,
            usage: resp.usage || null,
            silentToolCall: !cmd.thought && !resp.think,
          });
          if (cmd.thought || resp.think) renderAll();

          const execOne = async (c) => {
            const fn = tools[c.tool];
            if (!fn) {
              return { call: c, sec: "0.0", result: { ok: false, error: `UNKNOWN_TOOL: ${c.tool}` } };
            }
            if (!READ_ONLY_TOOLS.has(c.tool) && state.approvalMode === "plan") {
              return {
                call: c,
                sec: "0.0",
                result: { ok: false, error: `APPROVAL_POLICY_BLOCKED: plan 模式下禁止写操作 ${c.tool}` },
              };
            }
            const t0 = Date.now();
            let result = await fn(c.args || {});
            if (c.tool === "stage_patch" && state.approvalMode === "auto-edit" && (result.stagedCount || 0) > 0 && typeof tools.apply_staged_patches === "function") {
              const applied = await tools.apply_staged_patches({ batchId: result.batchId });
              result = { ...result, autoApplied: true, applied };
            }
            const sec = ((Date.now() - t0) / 1000).toFixed(1);
            return { call: c, sec, result };
          };

          const roCalls = calls.filter((c) => READ_ONLY_TOOLS.has(c.tool));
          const mutCalls = calls.filter((c) => !READ_ONLY_TOOLS.has(c.tool));
          state.runningLabel = calls.length > 1
            ? `并行执行 ${calls.length} 个工具...`
            : `执行 ${calls[0].tool}...`;
          updateStatusOnly();

          const executed = new Array(calls.length);
          if (state.toolExecutionMode === "sequential") {
            for (let i = 0; i < calls.length; i++) executed[i] = await execOne(calls[i]);
          } else {
            const roIdx = [];
            const mutIdx = [];
            calls.forEach((c, idx) => (READ_ONLY_TOOLS.has(c.tool) ? roIdx : mutIdx).push({ c, idx }));
            if (roIdx.length > 0) {
              await Promise.all(roIdx.map(async ({ c, idx }) => { executed[idx] = await execOne(c); }));
            }
            for (const { c, idx } of mutIdx) {
              executed[idx] = await execOne(c);
            }
          }

          for (const { call: c, sec, result } of executed) {
            const isStage = c.tool === "stage_patch" && (result.stagedCount || 0) > 0 && !result.autoApplied;
            const toolSummary = result.autoApplied
              ? `auto-edit 自动写入 ${result.stagedCount} 项修改（快照已留存） · ${sec}s`
              : isStage
                ? `已暂存 ${result.stagedCount} 项修改，未写入角色卡（点击审阅）`
                : c.tool === "inspect_index"
                  ? `目录索引 · ${result.worldbookCount ?? 0} 世界书 · ${sec}s`
                  : c.tool === "read_slice"
                    ? `切片读取 ${c.args?.target === "worldbook" ? "世界书" : fieldLabel(c.args?.field || "")} · ${sec}s`
                    : `${c.tool} · ${result.summary || (result.ok ? "成功" : result.error)} · ${sec}s`;

            const splitRes = splitToolResultForStorage(c.tool, result);
            appendNode({
              role: "tool",
              toolName: c.tool === "stage_patch" ? "card.stage_patch" : c.tool,
              batchId: result.batchId || null,
              text: toolSummary,
              llmContent: splitRes.llmContent,
              uiDetails: splitRes.uiDetails,
              rawResult: JSON.stringify(result),
              statusText: result.autoApplied ? "已写入" : isStage ? "待确认" : result.ok ? "完成" : "失败",
              statusCls: result.autoApplied ? "ok" : isStage ? "warn" : result.ok ? "ok" : "warn",
              isStagePatch: isStage,
            });
          }
          renderAll();

          if (state.steeringQueue.length > 0) {
            const drained = state.queueMode === "one-at-a-time"
              ? [state.steeringQueue.shift()]
              : state.steeringQueue.splice(0, state.steeringQueue.length);
            const steered = drained.join("；");
            appendNode({ role: "user", text: `[Steering] ${steered}` });
            renderAll();
          }
        }
      } catch (err) {
        if (err?.name === "AbortError" || state.abortCtrl?.signal?.aborted) {
          appendNode({ role: "system", text: "已中止当前轮次，排队消息已退回输入框。" });
        } else {
          const msg = String(err?.message || err);
          appendNode({
            role: "system",
            text: `执行出错：${msg}`,
            needsSettings: /API|密钥|模型/.test(msg),
          });
        }
      } finally {
        state.running = false;
        state.runningLabel = "就绪";
        state.abortCtrl = null;
        renderAll();
        if (state.followupQueue.length > 0) {
          const nextFollowup = state.followupQueue.shift();
          if (nextFollowup) setTimeout(() => runTurn(nextFollowup), 30);
        }
      }
    }

    function abortCurrentRun() {
      if (!state.running) return;
      state.abortCtrl?.abort();
      const restored = [...state.steeringQueue, ...state.followupQueue];
      state.steeringQueue.length = 0;
      state.followupQueue.length = 0;
      if (restored.length) {
        state.inputDraft = [state.inputDraft.trim(), ...restored].filter(Boolean).join("\n");
      }
      renderAll();
      refs.container?.querySelector("#pi-input")?.focus();
    }

    // --- Styles ---
    const styleEl = document.createElement("style");
    styleEl.id = "pi-workspace-style";
    styleEl.textContent = `
      .cw-ws-pill.active { background:var(--accent) !important; color:var(--accent-fg) !important; border-color:var(--accent) !important; }
      .pi2-shell {
        --seg-sys: var(--accent); --seg-card: #6D9773; --seg-chat: #6B8CAE; --seg-tool: #C89F68;
        display:flex; flex-direction:column; height:100%; width:100%; min-height:0;
        background:var(--bg); color:var(--tx); position:relative; overflow:hidden;
      }
      .pi2-body { flex:1; min-height:0; display:flex; overflow:hidden; }
      .pi2-primary, .pi2-secondary { flex:1; min-width:0; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
      .pi2-secondary { display:none; border-left:1px solid var(--bd); background:var(--bg); }
      @media (min-width: 860px) {
        .pi2-primary { flex:1.25; }
        .pi2-secondary { display:flex; flex:1; }
        .pi2-mobile-nav { display:none !important; }
      }
      .pi2-head {
        padding:10px 14px 9px; background:var(--bg-card); border-bottom:1px solid var(--bd);
        display:flex; flex-direction:column; gap:8px; flex-shrink:0;
      }
      .pi2-head-row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
      .pi2-head-left { display:flex; align-items:center; gap:8px; min-width:0; }
      .pi2-back {
        width:28px; height:28px; border-radius:var(--r-full); display:inline-flex;
        align-items:center; justify-content:center; color:var(--tx2); background:var(--bg-inset); flex-shrink:0;
      }
      .pi2-back:hover { background:var(--accent-soft); color:var(--accent); }
      .pi2-title { font-size:15px; font-weight:700; letter-spacing:-0.01em; }
      .pi2-sub { font-size:11.5px; color:var(--tx2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .pi2-pills { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
      .pi2-pill {
        display:inline-flex; align-items:center; gap:5px; padding:2.5px 9px; border-radius:var(--r-full);
        font-size:11px; font-weight:550; background:var(--bg-inset); color:var(--tx2); border:1px solid var(--bd);
      }
      .pi2-pill.ok { background:var(--ok-s); color:var(--ok); border-color:transparent; }
      .pi2-pill.warn { background:var(--warn-s); color:var(--warn); border-color:transparent; }
      .pi2-pill.accent { background:var(--accent-soft); color:var(--accent); border-color:var(--accent-mid); }
      .pi2-pill.click:hover { border-color:var(--accent); color:var(--accent); }
      .pi2-dot { width:6px; height:6px; border-radius:50%; background:var(--ok); }
      .pi2-dot.busy { background:var(--warn); }
      .pi2-subtabs {
        display:grid; grid-template-columns:repeat(4,1fr); gap:4px; padding:3px;
        border-radius:var(--r-sm); background:var(--bg-inset); border:1px solid var(--bd);
      }
      .pi2-subtabs.two { grid-template-columns:repeat(2,1fr); }
      .pi2-subtab { padding:5px 4px; border-radius:7px; font-size:12px; font-weight:550; color:var(--tx2); text-align:center; }
      .pi2-subtab.active { background:var(--bg-card); color:var(--tx); font-weight:700; box-shadow:var(--sh1); }
      .pi2-desk-tabs {
        display:flex; gap:4px; padding:6px 12px 0; background:var(--bg-card); border-bottom:1px solid var(--bd); flex-shrink:0;
      }
      .pi2-desk-tab { padding:8px 12px; font-size:12.5px; font-weight:600; color:var(--tx2); border-bottom:2px solid transparent; }
      .pi2-desk-tab.active { color:var(--accent); border-bottom-color:var(--accent); }
      .pi2-scroll { flex:1; min-height:0; overflow-y:auto; padding:12px 14px; display:flex; flex-direction:column; gap:10px; }
      .pi2-scroll > * { flex-shrink:0; }
      .pi2-divider { text-align:center; font-size:11px; color:var(--tx3); }
      .pi2-user {
        align-self:flex-end; max-width:86%; padding:10px 13px; border-radius:16px 16px 4px 16px;
        background:var(--accent); color:var(--accent-fg); font-size:13px; line-height:1.5; white-space:pre-wrap;
      }
      .pi2-card {
        background:var(--bg-card); border:1px solid var(--bd); border-radius:var(--r-md);
        padding:11px 13px; box-shadow:var(--sh1); display:flex; flex-direction:column; gap:7px;
      }
      .pi2-card.sys { background:var(--bg-inset); font-size:12px; color:var(--tx2); white-space:pre-wrap; }
      .pi2-card.coedit { background:var(--ok-s); border-color:transparent; padding:8px 12px; font-size:12px; }
      .pi2-card.compact { background:var(--warn-s); border-color:transparent; font-size:12px; white-space:pre-wrap; }
      .pi2-card.tool { cursor:pointer; padding:10px 12px; gap:5px; }
      .pi2-card.tool:hover { border-color:var(--accent); }
      .pi2-meta { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:11px; color:var(--tx3); }
      .pi2-tag {
        display:inline-flex; padding:1px 6px; border-radius:5px; background:var(--accent-soft);
        color:var(--accent); font-weight:700; font-size:10.5px; margin-right:6px;
      }
      .pi2-think { padding:6px 8px; border-radius:var(--r-xs); background:var(--bg-inset); font-size:11.5px; color:var(--tx2); }
      .pi2-chip {
        padding:4px 10px; border-radius:var(--r-full); font-size:11.5px; font-weight:550;
        background:var(--bg-inset); color:var(--accent); border:1px solid var(--bd);
      }
      .pi2-chip:hover { background:var(--accent-soft); border-color:var(--accent); }
      .pi2-queues { display:flex; gap:6px; flex-wrap:wrap; padding:6px 12px; border-top:1px solid var(--bd); background:var(--bg-inset); font-size:11.5px; }
      .pi2-composer-wrap { padding:10px 12px 12px; background:var(--bg); border-top:1px solid var(--bd); flex-shrink:0; }
      .pi2-composer {
        background:var(--bg-card); border:1px solid var(--bd2); border-radius:16px;
        padding:8px 10px; display:flex; flex-direction:column; gap:6px; box-shadow:var(--sh1);
      }
      .pi2-composer textarea { width:100%; resize:none; min-height:38px; max-height:110px; font-size:13px; color:var(--tx); outline:none; line-height:1.45; }
      .pi2-mini { padding:4px 8px; border-radius:var(--r-xs); font-size:11.5px; color:var(--tx2); background:var(--bg-inset); }
      .pi2-mini:hover { color:var(--accent); background:var(--accent-soft); }
      .pi2-send { padding:5px 14px; border-radius:var(--r-full); font-size:12px; font-weight:600; background:var(--accent); color:var(--accent-fg); }
      .pi2-send:hover { background:var(--accent-h); }
      .pi2-content-card { background:var(--bg-card); border:1px solid var(--bd); border-radius:var(--r-md); overflow:hidden; box-shadow:var(--sh1); }
      .pi2-content-head { padding:11px 13px; display:flex; flex-direction:column; gap:5px; cursor:pointer; }
      .pi2-content-head:hover { background:var(--bg-hover); }
      .pi2-excerpt { font-size:12.5px; color:var(--tx2); line-height:1.55; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      .pi2-editor { padding:10px 13px 12px; border-top:1px solid var(--bd); background:var(--bg-inset); display:flex; flex-direction:column; gap:8px; }
      .pi2-editor textarea, .pi2-editor input, .pi2-editor select {
        width:100%; padding:8px 10px; border-radius:var(--r-sm); background:var(--bg-card); border:1px solid var(--bd2); font-size:12.5px; line-height:1.5;
      }
      .pi2-search { width:100%; padding:7px 11px; border-radius:var(--r-sm); background:var(--bg-card); border:1px solid var(--bd2); font-size:12.5px; }
      .pi2-bar { height:10px; width:100%; border-radius:var(--r-full); overflow:hidden; display:flex; background:var(--bg-inset); gap:2px; }
      .pi2-thin { height:5px; border-radius:99px; background:var(--bg-inset); overflow:hidden; }
      .pi2-kv { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 0; border-bottom:1px solid var(--bd); font-size:12.5px; }
      .pi2-kv:last-child { border-bottom:none; }
      .pi2-sec { display:flex; align-items:center; justify-content:space-between; font-size:11.5px; font-weight:700; color:var(--tx2); }
      .pi2-tree-node { background:var(--bg-card); border:1px solid var(--bd); border-radius:var(--r-md); padding:9px 11px; display:flex; flex-direction:column; gap:4px; font-size:12px; }
      .pi2-tree-node.active { border-color:var(--accent); background:var(--accent-soft); }
      .pi2-tree-node.on-path { border-left:3px solid var(--accent); }
      .pi2-mobile-nav {
        display:grid; grid-template-columns:repeat(4,1fr); background:var(--bg-card);
        border-top:1px solid var(--bd); padding:6px 4px 8px; flex-shrink:0;
      }
      .pi2-nav-btn { display:flex; flex-direction:column; align-items:center; gap:2px; padding:4px 2px; font-size:11px; font-weight:550; color:var(--tx3); }
      .pi2-nav-btn.active { color:var(--accent); font-weight:700; }
      .pi2-sheet-mask {
        position:absolute; inset:0; background:rgba(15,23,30,0.38); display:none;
        align-items:flex-end; justify-content:center; z-index:40;
      }
      .pi2-sheet-mask.open { display:flex; }
      .pi2-sheet {
        width:100%; max-width:560px; max-height:80%; background:var(--bg-card);
        border-radius:20px 20px 0 0; border-top:1px solid var(--bd2); display:flex; flex-direction:column; overflow:hidden; box-shadow:var(--sh2);
      }
      .pi2-diff { border:1px solid var(--bd); border-radius:var(--r-xs); overflow:hidden; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; }
    `;
    styleEl.textContent += `
      body.pi2-immersive .header { display: none !important; }
      body.pi2-immersive .app { padding-top: 0 !important; }
      body.pi2-immersive .pi2-shell { height: 100dvh; max-height: 100dvh; }
      .pi2-clean-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 12px; border-bottom:1px solid var(--bd); background:var(--bg-card); position:sticky; top:0; z-index:20; }
      .pi2-icon-btn { width:34px; height:34px; border-radius:10px; border:1px solid var(--bd); background:var(--bg); color:var(--tx); display:inline-flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; font-size:15px; }
      .pi2-icon-btn:active { transform:scale(.96); }
      .pi2-session-title-wrap { flex:1; min-width:0; text-align:center; }
      .pi2-session-title { font-size:14px; font-weight:700; color:var(--tx); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .pi2-session-sub { font-size:11px; color:var(--tx3); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:1px; }
      .pi2-sidebar-mask { position:fixed; inset:0; background:rgba(15,23,42,.38); z-index:90; display:none; align-items:stretch; justify-content:flex-start; }
      .pi2-sidebar-mask.open { display:flex; }
      .pi2-sidebar { width:min(82vw, 340px); height:100dvh; background:var(--bg); border-right:1px solid var(--bd); display:flex; flex-direction:column; overflow:hidden; box-shadow:8px 0 28px rgba(0,0,0,.18); }
      .pi2-fullpage { position:fixed; inset:0; z-index:95; background:var(--bg); display:none; flex-direction:column; overflow:hidden; }
      .pi2-fullpage.open { display:flex; }
      .pi2-page-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 14px; border-bottom:1px solid var(--bd); background:var(--bg-card); font-weight:700; font-size:14px; flex-shrink:0; }
      .pi2-page-body { flex:1; padding:12px 14px 28px; overflow-y:auto; display:flex; flex-direction:column; gap:12px; max-width:680px; width:100%; margin:0 auto; }
      .pi2-page-foot { padding:10px 14px; border-top:1px solid var(--bd); background:var(--bg-card); flex-shrink:0; display:flex; justify-content:center; }
      .pi2-scard { background:var(--bg-card); border:1px solid var(--bd); border-radius:14px; padding:12px; display:flex; flex-direction:column; gap:10px; }
      .pi2-scard-title { font-size:12px; font-weight:700; color:var(--tx2); letter-spacing:.02em; }
      .pi2-seg { display:flex; gap:6px; flex-wrap:wrap; }
      .pi2-seg-btn { flex:1; min-width:74px; padding:7px 10px; border-radius:10px; border:1px solid var(--bd); background:var(--bg); color:var(--tx2); font-size:12px; font-weight:600; cursor:pointer; text-align:center; }
      .pi2-seg-btn.active { background:var(--tx); color:var(--bg); border-color:var(--tx); }
      .pi2-row { display:flex; align-items:center; gap:8px; }
      .pi2-inp { flex:1; min-width:0; padding:8px 10px; border-radius:10px; border:1px solid var(--bd); background:var(--bg); color:var(--tx); font-size:13px; }
      .pi2-ta { width:100%; min-height:76px; padding:8px 10px; border-radius:10px; border:1px solid var(--bd); background:var(--bg); color:var(--tx); font-size:12px; font-family:ui-monospace,monospace; resize:vertical; }
      .pi2-list-item { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; padding:8px 10px; border-radius:10px; background:var(--bg); border:1px solid var(--bd); }
      .pi2-list-main { flex:1; min-width:0; }
      .pi2-list-name { font-size:13px; font-weight:600; color:var(--tx); word-break:break-word; }
      .pi2-list-sub { font-size:11px; color:var(--tx3); word-break:break-word; margin-top:2px; }
      .pi2-chip-toggle { padding:4px 9px; border-radius:999px; border:1px solid var(--bd); background:var(--bg); color:var(--tx2); font-size:11px; cursor:pointer; }
      .pi2-chip-toggle.on { background:var(--tx); color:var(--bg); border-color:var(--tx); }
    `;
    document.head.appendChild(styleEl);
    ctx.registerDisposable(() => styleEl.remove());

    const refs = {};
    const wsCtrl = ctx.ui.mountWorkspace({
      id: "pi-workspace",
      label: "Pi 工作台",
      title: "切换 Pi 融合工作台（对话 / 上下文 / 角色卡 / 会话）",
      mount(container) {
        refs.container = container;
        container.innerHTML = `
          <div class="pi2-shell" id="pi-ws-root">
            <div class="pi2-body">
              <div class="pi2-primary" id="pi2-primary"></div>
              <div class="pi2-secondary" id="pi2-secondary"></div>
            </div>
            <nav class="pi2-mobile-nav" id="pi2-mobile-nav" aria-label="Pi 工作台导航">
              <button type="button" class="pi2-nav-btn active" data-pi-nav="chat"><span>◉</span><span>对话</span></button>
              <button type="button" class="pi2-nav-btn" data-pi-nav="context"><span>☰</span><span>上下文</span></button>
              <button type="button" class="pi2-nav-btn" data-pi-nav="card"><span>▤</span><span>角色卡</span></button>
              <button type="button" class="pi2-nav-btn" data-pi-nav="session"><span>◷</span><span>会话</span></button>
            </nav>
            <div class="pi2-sheet-mask" id="pi2-patch-sheet" role="dialog" aria-label="暂存修改审阅">
              <div class="pi2-sheet">
                <div class="pi2-head-row" style="padding:12px 14px;border-bottom:1px solid var(--bd);font-weight:700;">
                  <span>暂存修改审阅（card.stage_patch）</span>
                  <button type="button" class="pi2-mini" data-pi-act="close-sheet">关闭</button>
                </div>
                <div class="pi2-scroll" id="pi2-sheet-body"></div>
                <div style="padding:10px 14px;border-top:1px solid var(--bd);display:flex;gap:8px;justify-content:flex-end;background:var(--bg-card);">
                  <button type="button" class="pi2-mini" data-pi-act="discard-staged">丢弃暂存</button>
                  <button type="button" class="pi2-send" data-pi-act="apply-staged">确认写入角色卡</button>
                </div>
              </div>
            </div>
            <div class="pi2-sidebar-mask" id="pi2-sessions-drawer" role="dialog" aria-label="会话列表">
              <div class="pi2-sidebar">
                <div class="pi2-page-head">
                  <span>会话与分支</span>
                  <button type="button" class="pi2-mini" data-pi-act="close-sessions">收起</button>
                </div>
                <div class="pi2-page-body" id="pi2-sessions-body"></div>
              </div>
            </div>
            <div class="pi2-fullpage" id="pi2-settings-drawer" role="dialog" aria-label="Pi Agent 独立设置">
              <div class="pi2-page-head">
                <button type="button" class="pi2-mini" data-pi-act="close-pi-settings">‹ 返回对话</button>
                <span>Pi Agent 设置</span>
                <span style="width:64px;"></span>
              </div>
              <div class="pi2-page-body" id="pi2-settings-body"></div>
              <div class="pi2-page-foot">
                <button type="button" class="pi2-seg-btn active" style="max-width:360px;" data-pi-act="close-pi-settings">完成并返回对话</button>
              </div>
            </div>
            <input id="pi2-f-ref" type="file" accept=".txt,.md,.json,.html,.js" style="display:none" />
            <input id="pi2-f-skill" type="file" accept=".md,.txt" style="display:none" />
            <input id="pi2-f-rphub" type="file" accept=".html,.js,.txt,.md" style="display:none" />
          </div>
        `;
        refs.root = container.querySelector("#pi-ws-root");
        refs.primary = container.querySelector("#pi2-primary");
        refs.secondary = container.querySelector("#pi2-secondary");
        refs.sheet = container.querySelector("#pi2-patch-sheet");
        refs.sheetBody = container.querySelector("#pi2-sheet-body");
        refs.sessionsDrawer = container.querySelector("#pi2-sessions-drawer");
        refs.sessionsBody = container.querySelector("#pi2-sessions-body");
        refs.settingsDrawer = container.querySelector("#pi2-settings-drawer");
        refs.settingsBody = container.querySelector("#pi2-settings-body");
      },
      onActivate() {
        document.body.classList.add("pi2-immersive");
        syncFromKernel(true).catch(() => {});
      },
      onDeactivate() {
        document.body.classList.remove("pi2-immersive");
      },
    });
    ctx.registerDisposable(() => document.body.classList.remove("pi2-immersive"));

    function isDesktop() {
      return typeof window !== "undefined" && window.innerWidth >= 860;
    }

    function switchView(tab) {
      if (isDesktop()) {
        if (tab !== "chat") state.deskRightTab = tab;
      } else {
        state.mobileTab = tab;
      }
      renderAll();
    }

    function updateStatusOnly() {
      const dot = refs.container?.querySelector("#pi2-status-dot");
      const txt = refs.container?.querySelector("#pi2-status-txt");
      const sendBtn = refs.container?.querySelector("#pi2-send-btn");
      const abortBtn = refs.container?.querySelector("#pi2-abort-btn");
      if (dot) dot.classList.toggle("busy", state.running);
      if (txt) txt.textContent = state.running ? state.runningLabel : "已连接";
      if (sendBtn) sendBtn.textContent = state.running ? "纠偏" : "发送";
      if (abortBtn) abortBtn.style.display = state.running ? "" : "none";
    }

    function renderChatHtml() {
      const tk = computeContextBreakdown();
      const cacheStats = computeBranchCacheStats(getActivePath());
      const path = getActivePath();
      const planHtml = state.planSteps.length
        ? `<div class="pi-plan-box" style="padding:8px 12px;border-bottom:1px solid var(--bd);background:var(--bg-card);font-size:12px;">
            <div style="font-weight:700;margin-bottom:4px;">执行计划 (${state.planSteps.filter((s) => s.status === "completed").length}/${state.planSteps.length})</div>
            ${state.planSteps.map((s) => `<div style="padding:2px 0;color:${s.status === "completed" ? "var(--tx3)" : "var(--tx1)"};">${s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]"} ${esc(s.step)}</div>`).join("")}
          </div>`
        : "";
      const branchName = getCurrentBranchLabel(path);
      const cardName = state.card?.data?.name || "未命名角色";
      const rev = state.card?.rev ?? 1;
      const pendingCount = getCardStaged(state.cardId).length;

      return `${planHtml}
        <div class="pi2-clean-bar">
          <button type="button" class="pi2-icon-btn" data-pi-act="open-sessions" title="打开会话列表" aria-label="打开会话列表">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>
          </button>
          <div class="pi2-session-title-wrap">
            <div class="pi2-session-title">${esc(cardName)} · ${esc(branchName)}</div>
            <div class="pi2-session-sub"><span class="pi2-dot ${state.running ? "busy" : ""}" id="pi2-status-dot" style="display:inline-block;margin-right:4px;"></span><span id="pi2-status-txt">${state.running ? esc(state.runningLabel) : `v${rev} · ${state.approvalMode} · 上下文 ${tk.pct}%${cacheStats.reported ? ` · 缓存 ${cacheStats.hitRatePct}%` : ""}`}</span>${pendingCount > 0 ? ` · <a href="#" data-pi-act="open-sheet" style="color:var(--warn);text-decoration:none;font-weight:700;">待审 ${pendingCount}</a>` : ""}</div>
          </div>
          <button type="button" class="pi2-icon-btn" data-pi-act="open-pi-settings" title="Pi Agent 设置" aria-label="Pi Agent 设置">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
        <div class="pi2-scroll" id="pi2-chat-scroll">
          <div class="pi2-divider">当前分支 ${esc(branchName)} · 共 ${getBranchCount()} 分支</div>
          ${path.map((n) => {
            if (n.silentToolCall) return "";
            if (n.role === "user") return `<div class="pi2-user">${esc(n.text)}</div>`;
            if (n.role === "coedit") return `<div class="pi2-card coedit">✏️ ${esc(n.text)}</div>`;
            if (n.role === "compact") return `<div class="pi2-card compact"><strong>📦 上下文压缩点</strong><div>${esc(n.text)}</div></div>`;
            if (n.role === "system") {
              return `
                <div class="pi2-card sys">
                  <div>${esc(n.text)}</div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    ${n.snapshotId ? `<button type="button" class="pi2-chip" data-pi-rollback="${esc(n.snapshotId)}">回滚此步</button>` : ""}
                    ${n.needsSettings ? `<button type="button" class="pi2-chip" data-pi-act="open-settings">去配置 API</button>` : ""}
                  </div>
                </div>
              `;
            }
            if (n.role === "tool") {
              const shotMeta = n.uiDetails?.screenshot?.ok ? n.uiDetails.screenshot : null;
              const shotObj = shotMeta ? state.renderScreenshots.find((s) => s.id === shotMeta.id) : null;
              const shotExpanded = shotObj && state.expandedShotId === shotObj.id;
              return `
                <div class="pi2-card tool" ${n.isStagePatch ? 'data-pi-act="open-sheet"' : ""}>
                  <div class="pi2-head-row">
                    <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;font-weight:650;">${esc(n.toolName || "tool")}</span>
                    <span class="pi2-pill ${esc(n.statusCls || "ok")}">${esc(n.statusText || "完成")}</span>
                  </div>
                  <div style="font-size:11.5px;color:var(--tx2);">${esc(n.text)}</div>
                  ${shotObj ? `
                    <div style="margin-top:6px;">
                      <div class="pi2-head-row" style="margin-bottom:4px;">
                        <span style="font-size:10.5px;color:var(--tx3);">390px 渲染截图 · ${shotObj.width}×${shotObj.height}（槽位 ${shotMeta.storedCount}/${shotMeta.maxSlots}）</span>
                        <button type="button" class="pi2-mini" data-pi-toggle-shot="${esc(shotObj.id)}">${shotExpanded ? "收起" : "放大"}</button>
                      </div>
                      <img src="${shotObj.dataUrl}" alt="390px render preview" data-pi-toggle-shot="${esc(shotObj.id)}" style="display:block;width:${shotExpanded ? "100%" : "180px"};max-width:100%;border-radius:8px;border:1px solid var(--bd);cursor:pointer;background:#141418;" />
                    </div>
                  ` : ""}
                </div>
              `;
            }
            return `
              <div class="pi2-card">
                <div class="pi2-meta">
                  <span><span class="pi2-tag">PI</span>${fmtTime(n.createdAt)}</span>
                  <button type="button" class="pi2-mini" style="padding:1px 6px;font-size:10.5px;" data-pi-fork="${esc(n.id)}">从此分叉</button>
                </div>
                ${n.think ? `<details class="pi2-think"><summary>思考过程 (${n.think.length} 字)</summary><div style="margin-top:4px;white-space:pre-wrap;">${esc(n.think)}</div></details>` : ""}
                <div style="white-space:pre-wrap;word-break:break-word;">${esc(n.text)}</div>
                ${n.showActions ? `
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <button type="button" class="pi2-chip" data-pi-jump="card">查看角色卡</button>
                    <button type="button" class="pi2-chip" data-pi-jump="context">查看上下文</button>
                    ${pendingCount > 0 ? `<button type="button" class="pi2-chip" data-pi-act="open-sheet">审阅暂存 (${pendingCount})</button>` : ""}
                  </div>
                ` : ""}
              </div>
            `;
          }).join("")}
        </div>
        ${(state.steeringQueue.length || state.followupQueue.length) ? `
          <div class="pi2-queues">
            ${state.steeringQueue.map((s) => `<span class="pi2-pill accent">Steering: ${esc(ellipsize(s, 28))}</span>`).join("")}
            ${state.followupQueue.map((f) => `<span class="pi2-pill">Follow-up: ${esc(ellipsize(f, 28))}</span>`).join("")}
          </div>
        ` : ""}
        <div class="pi2-composer-wrap" style="position:relative;padding:8px 12px 10px;">
          <div id="pi-slash-menu" class="pi2-slash-menu" style="display:none;position:absolute;left:12px;right:12px;bottom:100%;margin-bottom:4px;background:var(--bg-card);border:1px solid var(--bd2);border-radius:12px;box-shadow:var(--sh2, 0 8px 24px rgba(0,0,0,.18));max-height:240px;overflow-y:auto;z-index:30;padding:4px;"></div>
          <div class="pi2-composer" style="padding:8px 10px;gap:6px;">
            <textarea id="pi-input" rows="2" placeholder="输入想法，或键入 / 呼出命令菜单...">${esc(state.inputDraft)}</textarea>
            <div class="pi2-head-row">
              <div style="display:flex;gap:6px;align-items:center;">
                <button type="button" class="pi2-mini mono" id="pi-slash-btn" data-pi-slash-toggle="1" title="打开命令菜单">/ 命令</button>
                ${pendingCount ? `<button type="button" class="pi2-mini" data-pi-act="open-sheet" style="color:var(--accent);font-weight:600;">审阅修改 (${pendingCount})</button>` : ""}
              </div>
              <div style="display:flex;gap:6px;align-items:center;">
                <button type="button" class="pi2-mini" id="pi2-abort-btn" data-pi-act="abort" style="${state.running ? "" : "display:none;"}">中止</button>
                <button type="button" class="pi2-send" id="pi2-send-btn" data-pi-act="send">${state.running ? "纠偏" : "发送"}</button>
              </div>
            </div>
          </div>
          <div class="pi2-status-foot mono" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px 0;font-size:11px;color:var(--tx3);">
            <span>${((tk.ratio || 0) * 100).toFixed(1)}%/${Math.round(state.contextWindow / 1000)}K (${state.autoCompact ? "auto" : "manual"})</span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(cardName)} v${rev} · ${esc(state.approvalMode)}</span>
          </div>
        </div>
      `;
    }

    function renderContextHtml() {
      const tk = computeContextBreakdown();
      const d = state.card?.data || {};
      const wi = Array.isArray(d.worldInfo) ? d.worldInfo : [];
      const rx = Array.isArray(d.regexScripts) ? d.regexScripts : [];
      const ui = Array.isArray(d.uiTemplates) ? d.uiTemplates : [];
      const rows = [
        { name: "System Prompt & AGENTS", val: tk.sys, pct: tk.sysPct, color: "var(--seg-sys)" },
        { name: "角色卡与世界书", val: tk.card, pct: tk.cardPct, color: "var(--seg-card)" },
        { name: "对话历史", val: tk.chat, pct: tk.chatPct, color: "var(--seg-chat)" },
        { name: "工具结果", val: tk.tool, pct: tk.toolPct, color: "var(--seg-tool)" },
      ];
      const curAgentsDraft = state.agentsScope === "global" ? state.agentsDraftGlobal : state.agentsScope === "ns" ? state.agentsDraftNs : state.agentsDraftCard;
      const curAgentsSaved = state.agentsScope === "global" ? state.agentsGlobal : state.agentsScope === "ns" ? state.agentsNs : state.agentsCard;
      const isDirty = curAgentsDraft !== curAgentsSaved;
      const overLimit = curAgentsDraft.length > AGENTS_MAX_CHARS;

      return `
        <div class="pi2-head">
          <div class="pi2-head-row">
            <div class="pi2-head-left">
              ${!isDesktop() ? '<button type="button" class="pi2-back" data-pi-jump="chat">‹</button>' : ""}
              <div>
                <div class="pi2-title">上下文</div>
                <div class="pi2-sub">Pi 当前请求 · Context Inspector</div>
              </div>
            </div>
            <button type="button" class="pi2-mini" data-pi-cmd="/compact">立即压缩</button>
          </div>
          <div class="pi2-pills">
            <span class="pi2-pill ok"><span class="pi2-dot"></span>活跃上下文</span>
            <button type="button" class="pi2-pill click" data-pi-act="toggle-compact">自动压缩：${state.autoCompact ? "开启" : "关闭"}</button>
            <span class="pi2-pill">窗口 ${(tk.window / 1000).toFixed(0)}K</span>
          </div>
        </div>
        <div class="pi2-scroll">
          <div class="pi2-card">
            <div class="pi2-head-row" style="align-items:baseline;">
              <div>
                <div style="font-size:24px;font-weight:750;letter-spacing:-0.02em;">${tk.used.toLocaleString()}</div>
                <div style="font-size:11px;color:var(--tx3);">估算已用 tokens</div>
              </div>
              <div style="text-align:right;">
                <div style="font-size:15px;font-weight:700;color:var(--ok);">${tk.pct}%</div>
                <div style="font-size:11px;color:var(--tx3);">剩余 ${tk.left.toLocaleString()}</div>
              </div>
            </div>
            <div class="pi2-bar">
              <div style="width:${tk.sysPct}%;background:var(--seg-sys);"></div>
              <div style="width:${tk.cardPct}%;background:var(--seg-card);"></div>
              <div style="width:${tk.chatPct}%;background:var(--seg-chat);"></div>
              <div style="width:${tk.toolPct}%;background:var(--seg-tool);"></div>
            </div>
            <div class="pi2-pills">
              <span class="pi2-pill">系统 ${tk.sysPct}%</span>
              <span class="pi2-pill">角色卡 ${tk.cardPct}%</span>
              <span class="pi2-pill">对话 ${tk.chatPct}%</span>
              <span class="pi2-pill">工具 ${tk.toolPct}%</span>
            </div>
          </div>

          <div class="pi2-sec"><span>上下文组成</span><span>按 token 估算</span></div>
          <div class="pi2-card">
            ${rows.map((r) => `
              <div style="display:flex;flex-direction:column;gap:4px;">
                <div class="pi2-head-row" style="font-size:12px;">
                  <span>${r.name}</span>
                  <span style="color:var(--tx2);font-variant-numeric:tabular-nums;">${r.val.toLocaleString()} · ${r.pct}%</span>
                </div>
                <div class="pi2-thin"><div style="height:100%;width:${r.pct}%;background:${r.color};border-radius:99px;"></div></div>
              </div>
            `).join("")}
          </div>

          <!-- AGENTS.md moved here: belongs to Context Injection, with Global vs Per-Card scope & unsaved draft guard -->
          <div class="pi2-sec">
            <span>AGENTS.md 创作规范</span>
            <span id="pi2-agents-meta" style="color:${overLimit ? "var(--err)" : isDirty ? "var(--warn)" : "var(--tx3)"};">
              ${curAgentsDraft.length}/${AGENTS_MAX_CHARS} 字${overLimit ? "（超出部分不注入）" : isDirty ? " · 未保存" : " · 已生效"}
            </span>
          </div>
          <div class="pi2-card">
            <div class="pi2-subtabs" style="grid-template-columns:repeat(3,minmax(0,1fr));">
              <button type="button" class="pi2-subtab ${state.agentsScope === "card" ? "active" : ""}" data-pi-agents-scope="card">当前卡</button>
              <button type="button" class="pi2-subtab ${state.agentsScope === "ns" ? "active" : ""}" data-pi-agents-scope="ns">命名空间</button>
              <button type="button" class="pi2-subtab ${state.agentsScope === "global" ? "active" : ""}" data-pi-agents-scope="global">全局</button>
            </div>
            <div class="pi2-editor" style="border-top:none;padding:0;background:transparent;">
              <textarea id="pi2-agents-md" rows="4" placeholder="${state.agentsScope === "card" ? "仅对当前角色卡生效的文风/设定禁区..." : state.agentsScope === "ns" ? `仅对命名空间「${esc(state.activeNsName)}」生效的项目规范...` : "对所有角色卡通用的写作原则..."}">${esc(curAgentsDraft)}</textarea>
              <div class="pi2-head-row">
                <span style="font-size:11px;color:var(--tx3);">约 ${estTokens(curAgentsDraft)} tok · 切页不丢草稿</span>
                <button type="button" class="pi2-send" data-pi-act="save-agents">保存规范</button>
              </div>
            </div>
          </div>

          <div class="pi2-sec"><span>注入内容</span><span>来源与状态</span></div>
          <div class="pi2-card" style="gap:0;padding:4px 13px;">
            <div class="pi2-kv"><div><div>角色卡</div><div style="font-size:11px;color:var(--tx3);">RP-Hub</div></div><div>${esc(d.name || "未命名")} · v${state.card?.rev ?? 1}</div></div>
            <div class="pi2-kv"><div><div>世界书</div><div style="font-size:11px;color:var(--tx3);">已启用条目</div></div><div>${wi.filter((w) => w.enabled !== false).length} / ${wi.length} 条</div></div>
            <div class="pi2-kv"><div><div>深度提示词</div><div style="font-size:11px;color:var(--tx3);">depth_prompt</div></div><div>${d.depth_prompt?.prompt ? `深度 ${d.depth_prompt.depth ?? 4} · ${d.depth_prompt.role || "system"}` : "未设置"}</div></div>
            <div class="pi2-kv"><div><div>UI 模板与正则</div><div style="font-size:11px;color:var(--tx3);">生效中</div></div><div>${ui.filter((u) => u.enabled !== false).length} 模板 · ${rx.filter((r) => !r.disabled).length} 正则</div></div>
            <div class="pi2-kv"><div><div>对话历史</div><div style="font-size:11px;color:var(--tx3);">当前分支</div></div><div>${tk.msgCount} 条上下文消息</div></div>
          </div>

          ${state.recentTools.length ? `
            <div class="pi2-sec"><span>最近工具活动</span><span>${state.recentTools.length} 条</span></div>
            ${state.recentTools.slice(0, 5).map((t) => `
              <div class="pi2-card" style="padding:9px 12px;gap:3px;">
                <div class="pi2-head-row">
                  <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;font-weight:650;">${esc(t.toolName)}</span>
                  <span class="pi2-pill ${t.status === "待确认" ? "warn" : "ok"}">${esc(t.status)}</span>
                </div>
                <div style="font-size:11.5px;color:var(--tx2);">${esc(t.summary)}</div>
              </div>
            `).join("")}
          ` : ""}
        </div>
      
        <details style="margin-top:10px;padding:8px 10px;border-radius:10px;border:1px solid var(--bd);background:var(--bg-card);font-size:12px;">
          <summary style="cursor:pointer;color:var(--tx2);font-weight:600;">高级引擎选项（一般无需调整）</summary>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;">
            <span style="color:var(--tx2);">只读工具执行</span>
            <button type="button" class="btn btn-xs btn-o" data-pi-toggle="exec">${state.toolExecutionMode === "parallel" ? "并行加速（默认）" : "顺序执行"}</button>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;">
            <span style="color:var(--tx2);">运行中插话方式</span>
            <button type="button" class="btn btn-xs btn-o" data-pi-toggle="queue">${state.queueMode === "all" ? "合并注入（默认）" : "逐条注入"}</button>
          </div>
        </details>`;
    }

    function renderWorldbookListHtml(wi) {
      const q = state.wiQuery.trim().toLowerCase();
      const matched = [];
      for (let i = 0; i < wi.length; i++) {
        const w = wi[i];
        if (state.wiOnlyEnabled && w.enabled === false) continue;
        if (q) {
          const hit =
            String(w.comment || w.name || "").toLowerCase().includes(q) ||
            (w.keys || []).some((k) => String(k).toLowerCase().includes(q)) ||
            String(w.content || "").toLowerCase().includes(q);
          if (!hit) continue;
        }
        matched.push({ w, idx: i });
      }
      const total = matched.length;
      if (!total) {
        return '<div style="text-align:center;color:var(--tx3);padding:24px 0;font-size:12px;">暂无匹配的世界书条目</div>';
      }
      const totalPages = Math.max(1, Math.ceil(total / state.wiPageSize));
      if (state.wiPage > totalPages) state.wiPage = totalPages;
      if (state.wiPage < 1) state.wiPage = 1;
      const start = (state.wiPage - 1) * state.wiPageSize;
      const slice = matched.slice(start, start + state.wiPageSize);

      const cardsHtml = slice.map(({ w, idx }) => {
        if (state.editingWiIndex === idx) {
          return `
            <div class="pi2-card">
              <div class="pi2-editor" style="border-top:none;padding:0;background:transparent;">
                <input type="text" id="pi2-wi-comment-${idx}" value="${esc(w.comment || w.name || "")}" placeholder="条目标题" />
                <input type="text" id="pi2-wi-keys-${idx}" value="${esc((w.keys || []).join(", "))}" placeholder="关键词（逗号分隔）" />
                <textarea id="pi2-wi-content-${idx}" rows="4">${esc(w.content || "")}</textarea>
                <div style="display:flex;justify-content:flex-end;gap:6px;">
                  <button type="button" class="pi2-mini" data-pi-act="wi-cancel">取消</button>
                  <button type="button" class="pi2-send" data-pi-wi-save="${idx}">保存并同步 Pi</button>
                </div>
              </div>
            </div>
          `;
        }
        return `
          <div class="pi2-card" style="gap:5px;padding:10px 12px;">
            <div class="pi2-head-row">
              <strong style="font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(w.comment || w.name || `条目 #${idx + 1}`)}</strong>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                <button type="button" class="pi2-mini" data-pi-wi-edit="${idx}">编辑</button>
                <button type="button" class="pi2-pill click ${w.enabled !== false ? "ok" : ""}" data-pi-wi-toggle="${idx}">${w.enabled !== false ? "已启用" : "已禁用"}</button>
              </div>
            </div>
            <div style="font-size:11px;color:var(--tx3);">${esc(posLabel(w.position, w.depth))} · 优先级 ${w.order ?? w.insertion_order ?? 100} · ${esc(ellipsize((w.keys || []).join("、") || "无关键词", 42))}</div>
            <div style="font-size:12px;color:var(--tx2);line-height:1.45;">${esc(ellipsize(w.content || "（空内容）", 110))}</div>
          </div>
        `;
      }).join("");

      const pagerHtml = totalPages > 1 ? `
        <div class="pi2-head-row" style="padding:4px 2px;font-size:12px;color:var(--tx2);">
          <button type="button" class="pi2-mini" data-pi-wi-page="${state.wiPage - 1}" ${state.wiPage <= 1 ? "disabled style=\"opacity:0.4;pointer-events:none;\"" : ""}>上一页</button>
          <span>第 ${state.wiPage} / ${totalPages} 页（共 ${total} 条）</span>
          <button type="button" class="pi2-mini" data-pi-wi-page="${state.wiPage + 1}" ${state.wiPage >= totalPages ? "disabled style=\"opacity:0.4;pointer-events:none;\"" : ""}>下一页</button>
        </div>
      ` : `<div style="text-align:center;font-size:11px;color:var(--tx3);padding:2px 0;">共 ${total} 条</div>`;

      return cardsHtml + pagerHtml;
    }

    function renderCardHtml() {
      const d = state.card?.data || {};
      const tags = Array.isArray(d.tags) ? d.tags : [];
      const wi = Array.isArray(d.worldInfo) ? d.worldInfo : [];
      const rx = Array.isArray(d.regexScripts) ? d.regexScripts : [];
      const ui = Array.isArray(d.uiTemplates) ? d.uiTemplates : [];

      let bodyHtml = "";
      if (state.cardSubTab === "profile" || state.cardSubTab === "prompts") {
        const list = state.cardSubTab === "profile" ? PROFILE_FIELDS : PROMPT_FIELDS;
        const dp = d.depth_prompt || { depth: 4, role: "system", prompt: "" };
        const dpOpen = state.expandedField === "depth_prompt";
        const dpHtml = state.cardSubTab === "prompts" ? `
          <div class="pi2-content-card">
            <div class="pi2-content-head" data-pi-toggle-field="depth_prompt">
              <div class="pi2-head-row">
                <span style="font-size:13px;font-weight:700;">深度提示词</span>
                <span class="pi2-pill accent">深度 ${dp.depth ?? 4} · ${esc(dp.role || "system")}</span>
              </div>
              ${!dpOpen ? `<div class="pi2-excerpt">${esc(dp.prompt || "（未填写，点击编辑）")}</div>` : ""}
            </div>
            ${dpOpen ? `
              <div class="pi2-editor">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                  <div>
                    <div style="font-size:11px;color:var(--tx3);margin-bottom:3px;">注入深度</div>
                    <input type="number" id="pi2-dp-depth" value="${dp.depth ?? 4}" min="0" max="99" />
                  </div>
                  <div>
                    <div style="font-size:11px;color:var(--tx3);margin-bottom:3px;">角色身份</div>
                    <select id="pi2-dp-role">
                      <option value="system" ${(dp.role || "system") === "system" ? "selected" : ""}>system</option>
                      <option value="user" ${dp.role === "user" ? "selected" : ""}>user</option>
                      <option value="assistant" ${dp.role === "assistant" ? "selected" : ""}>assistant</option>
                    </select>
                  </div>
                </div>
                <textarea id="pi2-dp-prompt" rows="3">${esc(dp.prompt || "")}</textarea>
                <div style="display:flex;justify-content:flex-end;gap:6px;">
                  <button type="button" class="pi2-mini" data-pi-toggle-field="depth_prompt">收起</button>
                  <button type="button" class="pi2-send" data-pi-act="save-dp">保存并同步 Pi</button>
                </div>
              </div>
            ` : ""}
          </div>
        ` : "";

        bodyHtml = dpHtml + list.map((f) => {
          const val = String(d[f.key] || "");
          const open = state.expandedField === f.key;
          return `
            <div class="pi2-content-card">
              <div class="pi2-content-head" data-pi-toggle-field="${f.key}">
                <div class="pi2-head-row">
                  <span style="font-size:13px;font-weight:700;">${esc(f.label)}</span>
                  <span style="font-size:11px;color:var(--tx3);">${val.length} 字 · ${open ? "编辑中" : "点击编辑"}</span>
                </div>
                ${!open ? `<div class="pi2-excerpt">${esc(val || "（未填写，点击编辑）")}</div>` : ""}
              </div>
              ${open ? `
                <div class="pi2-editor">
                  ${f.multiline
                    ? `<textarea id="pi2-edit-${f.key}" rows="${f.rows || 4}">${esc(val)}</textarea>`
                    : `<input type="text" id="pi2-edit-${f.key}" value="${esc(val)}" />`}
                  <div style="display:flex;justify-content:flex-end;gap:6px;">
                    <button type="button" class="pi2-mini" data-pi-toggle-field="${f.key}">收起</button>
                    <button type="button" class="pi2-send" data-pi-save-field="${f.key}">保存并同步 Pi</button>
                  </div>
                </div>
              ` : ""}
            </div>
          `;
        }).join("");
      } else if (state.cardSubTab === "worldbook") {
        bodyHtml = `
          <div style="display:flex;gap:6px;align-items:center;">
            <input type="search" class="pi2-search" id="pi2-wi-search" value="${esc(state.wiQuery)}" placeholder="搜索标题、关键词或正文..." style="flex:1;" />
            <button type="button" class="pi2-pill click ${state.wiOnlyEnabled ? "accent" : ""}" data-pi-act="wi-filter-enabled" style="flex-shrink:0;">仅启用</button>
            <button type="button" class="pi2-send" data-pi-act="wi-add" style="flex-shrink:0;">+ 新增</button>
          </div>
          <div id="pi2-wi-list" style="display:flex;flex-direction:column;gap:8px;">${renderWorldbookListHtml(wi)}</div>
        `;
      } else {
        bodyHtml = `
          <div class="pi2-sec"><span>RP-Hub UI 模板</span><span>${ui.length} 套</span></div>
          ${ui.length ? ui.map((u, i) => `
            <div class="pi2-card" style="gap:6px;">
              <div class="pi2-head-row">
                <strong style="font-size:13px;">${esc(u.name || `模板 #${i + 1}`)}</strong>
                <button type="button" class="pi2-pill click ${u.enabled !== false ? "ok" : ""}" data-pi-ui-toggle="${i}">${u.enabled !== false ? "已启用" : "已禁用"}</button>
              </div>
              <div style="font-size:11px;color:var(--tx3);">${u.placement === "top" ? "顶部挂载" : "底部挂载"} · 更新模式 ${esc(u.updateMode || "merge")}</div>
            </div>
          `).join("") : '<div style="font-size:12px;color:var(--tx3);padding:6px 0;">当前角色卡暂无 UI 模板</div>'}

          <div class="pi2-sec" style="margin-top:6px;"><span>正则脚本</span><span>${rx.length} 条</span></div>
          ${rx.length ? rx.map((r, i) => `
            <div class="pi2-card" style="gap:5px;">
              <div class="pi2-head-row">
                <strong style="font-size:13px;">${esc(r.scriptName || `脚本 #${i + 1}`)}</strong>
                <button type="button" class="pi2-pill click ${!r.disabled ? "ok" : ""}" data-pi-rx-toggle="${i}">${!r.disabled ? "已启用" : "已禁用"}</button>
              </div>
              <div style="font-size:11px;color:var(--tx3);">${(r.placement || [2]).map((p) => (p === 1 ? "用户输入" : "AI输出")).join(" + ")}${r.markdownOnly ? " · 仅渲染层" : ""}</div>
              <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--tx2);word-break:break-all;">${esc(r.findRegex || "")}</div>
            </div>
          `).join("") : '<div style="font-size:12px;color:var(--tx3);padding:6px 0;">当前角色卡暂无正则脚本</div>'}
        `;
      }

      return `
        <div class="pi2-head">
          <div class="pi2-head-row">
            <div class="pi2-head-left">
              ${!isDesktop() ? '<button type="button" class="pi2-back" data-pi-jump="chat">‹</button>' : ""}
              <div style="min-width:0;">
                <div class="pi2-title">${esc(d.name || "未命名角色")}</div>
                <div class="pi2-sub">v${state.card?.rev ?? 1}${tags.length ? ` · ${tags.slice(0, 4).map((t) => "#" + t).join(" ")}` : ""}</div>
              </div>
            </div>
            <button type="button" class="pi2-mini" data-pi-cmd="/form">完整表单</button>
          </div>
          <div class="pi2-subtabs" role="tablist">
            <button type="button" class="pi2-subtab ${state.cardSubTab === "profile" ? "active" : ""}" data-pi-card-sub="profile">设定</button>
            <button type="button" class="pi2-subtab ${state.cardSubTab === "prompts" ? "active" : ""}" data-pi-card-sub="prompts">提示词</button>
            <button type="button" class="pi2-subtab ${state.cardSubTab === "worldbook" ? "active" : ""}" data-pi-card-sub="worldbook">世界书 ${wi.length}</button>
            <button type="button" class="pi2-subtab ${state.cardSubTab === "scripts" ? "active" : ""}" data-pi-card-sub="scripts">UI/正则</button>
          </div>
        </div>
        <div class="pi2-scroll">${bodyHtml}</div>
      `;
    }

    function renderSessionHtml() {
      const activeIds = new Set(getActivePath().map((n) => n.id));
      const childrenMap = getTreeChildrenMap();
      const rows = [];
      function walk(nodeId, depth) {
        const n = state.tree?.nodes?.[nodeId];
        if (!n) return;
        if (n.silentToolCall) {
          for (const ch of childrenMap.get(nodeId) || []) walk(ch.id, depth);
          return;
        }
        const isCur = nodeId === state.tree.activeId;
        const onPath = activeIds.has(nodeId);
        rows.push(`
          <div class="pi2-tree-node ${isCur ? "active" : ""} ${onPath ? "on-path" : ""}" style="margin-left:${Math.min(depth, 5) * 12}px;">
            <div class="pi2-head-row">
              <span><strong>${esc(n.role)}</strong>${n.label ? ` · ${esc(n.label)}` : ""}${isCur ? "（当前）" : ""}</span>
              <div style="display:flex;gap:4px;">
                ${!isCur ? `<button type="button" class="pi2-mini" data-pi-checkout="${esc(n.id)}">切换</button>` : ""}
                <button type="button" class="pi2-mini" data-pi-fork="${esc(n.id)}">分叉</button>
                ${n.id !== state.tree.rootId ? `<button type="button" class="pi2-mini" style="color:var(--err);" data-pi-del-node="${esc(n.id)}">删除</button>` : ""}
              </div>
            </div>
            <div style="font-size:11.5px;color:var(--tx2);">${esc(ellipsize(n.text || "", 76))}</div>
          </div>
        `);
        for (const ch of childrenMap.get(nodeId) || []) walk(ch.id, depth + 1);
      }
      if (state.tree?.rootId) walk(state.tree.rootId, 0);

      return `
        <div class="pi2-head">
          <div class="pi2-head-row">
            <div class="pi2-head-left">
              ${!isDesktop() ? '<button type="button" class="pi2-back" data-pi-jump="chat">‹</button>' : ""}
              <div>
                <div class="pi2-title">会话分支树</div>
                <div class="pi2-sub">Pi Tree DAG · 支持原地切换与平行分叉</div>
              </div>
            </div>
            <button type="button" class="pi2-send" data-pi-cmd="/clear">+ 新会话</button>
          </div>
        </div>
        <div class="pi2-scroll">
          <div class="pi2-sec"><span>当前角色分支树</span><span>${getBranchCount()} 分支</span></div>
          ${rows.join("")}
        </div>
      `;
    }

    function renderPatchSheet() {
      if (!refs.sheet || !refs.sheetBody) return;
      refs.sheet.classList.toggle("open", state.stagedSheetOpen);
      if (!state.stagedSheetOpen) return;
      const list = getCardStaged(state.cardId);
      if (!list.length) {
        refs.sheetBody.innerHTML = `<div style="text-align:center;color:var(--tx3);padding:24px 0;font-size:12.5px;">当前角色卡暂无待确认的暂存修改。</div>`;
        return;
      }
      refs.sheetBody.innerHTML = list.map((p) => `
        <div class="pi2-card">
          <label style="display:flex;align-items:center;gap:8px;font-weight:650;font-size:12.5px;cursor:pointer;">
            <input type="checkbox" data-pi-patch-check="${esc(p.id)}" ${p.selected ? "checked" : ""} />
            <span>${esc(p.label)}</span>
          </label>
          <div class="pi2-diff">
            ${(p.diff && p.diff.length ? p.diff : [{ type: "del", text: p.before }, { type: "add", text: p.after }])
              .map((d) => `<div class="pi2-diff-${d.type}">${d.type === "del" ? "- " : "+ "}${esc(d.text)}</div>`)
              .join("")}
          </div>
        </div>
      `).join("");
    }

    function renderAll() {
      if (!refs.primary || !refs.secondary) return;
      const desk = isDesktop();
      state.lastIsDesktop = desk;
      if (desk) {
        refs.primary.innerHTML = renderChatHtml();
        const rightHtml =
          state.deskRightTab === "context" ? renderContextHtml()
          : state.deskRightTab === "card" ? renderCardHtml()
          : renderSessionHtml();
        refs.secondary.innerHTML = `
          <div class="pi2-desk-tabs">
            <button type="button" class="pi2-desk-tab ${state.deskRightTab === "context" ? "active" : ""}" data-pi-desk="context">上下文</button>
            <button type="button" class="pi2-desk-tab ${state.deskRightTab === "card" ? "active" : ""}" data-pi-desk="card">角色卡</button>
            <button type="button" class="pi2-desk-tab ${state.deskRightTab === "session" ? "active" : ""}" data-pi-desk="session">会话</button>
          </div>
          <div style="flex:1;min-height:0;display:flex;flex-direction:column;">${rightHtml}</div>
        `;
      } else {
        refs.primary.innerHTML =
          state.mobileTab === "chat" ? renderChatHtml()
          : state.mobileTab === "context" ? renderContextHtml()
          : state.mobileTab === "card" ? renderCardHtml()
          : renderSessionHtml();
        refs.secondary.innerHTML = "";
      }

      refs.root?.querySelectorAll("[data-pi-nav]").forEach((b) => {
        b.classList.toggle("active", b.dataset.piNav === state.mobileTab);
      });

      const chatScroll = refs.container?.querySelector("#pi2-chat-scroll");
      if (chatScroll) chatScroll.scrollTop = chatScroll.scrollHeight;
      renderPatchSheet();
      renderSessionsDrawer();
      if (state.piSettingsOpen) renderPiSettingsDrawer().catch(() => {});
    }

    function renderSessionsDrawer() {
      if (!refs.sessionsDrawer || !refs.sessionsBody) return;
      refs.sessionsDrawer.classList.toggle("open", !!state.piSessionsOpen);
      if (!state.piSessionsOpen) return;
      const childrenMap = getTreeChildrenMap();
      const leaves = Object.values(state.tree?.nodes || {}).filter((n) => !(childrenMap.get(n.id)?.length));
      refs.sessionsBody.innerHTML = `
        <div class="pi2-scard">
          <div class="pi2-scard-title">切换角色卡与快捷入口</div>
          <div class="pi2-row">
            <select class="pi2-inp" id="pi2-drawer-card-select">
              ${state.cardList.map((m) => `<option value="${esc(m.id)}" ${m.id === state.cardId ? "selected" : ""}>${esc(m.name || "未命名")} (v${m.rev})</option>`).join("")}
            </select>
            <button type="button" class="pi2-mini" data-pi-act="fork-from-drawer">新建分支</button>
          </div>
          <div class="pi2-row">
            <button type="button" class="pi2-seg-btn" data-pi-cmd="/clear">开启新对话</button>
            <button type="button" class="pi2-seg-btn" data-pi-cmd="/form">返回传统表单工坊</button>
          </div>
        </div>
        <div class="pi2-scard">
          <div class="pi2-scard-title">当前角色会话分支（${leaves.length}）</div>
          ${leaves.map((leaf) => {
            const p = getActivePath(leaf.id);
            const label = getCurrentBranchLabel(p);
            const isCur = leaf.id === state.tree?.activeId;
            return `
              <div class="pi2-list-item">
                <div class="pi2-list-main">
                  <div class="pi2-list-name">${esc(label)}${isCur ? "（当前）" : ""}</div>
                  <div class="pi2-list-sub">${p.length} 条记录 · ${esc(ellipsize(leaf.text || "", 42))}</div>
                </div>
                <button type="button" class="pi2-mini" data-pi-switch-node="${esc(leaf.id)}">${isCur ? "当前" : "切换"}</button>
              </div>
            `;
          }).join("")}
        </div>
      `;
    }

    async function renderPiSettingsDrawer() {
      if (!refs.settingsDrawer || !refs.settingsBody) return;
      refs.settingsDrawer.classList.toggle("open", !!state.piSettingsOpen);
      if (!state.piSettingsOpen) return;

      const [nsList, activeNs, skills, rphStatus] = await Promise.all([
        ctx.workspaces?.list ? ctx.workspaces.list() : Promise.resolve([]),
        ctx.workspaces?.getActive ? ctx.workspaces.getActive() : Promise.resolve(null),
        ctx.skills?.list ? ctx.skills.list() : Promise.resolve([]),
        ctx.rphubSource?.status ? ctx.rphubSource.status() : Promise.resolve(null),
      ]);

      const refsList = activeNs?.refs || [];


      refs.settingsBody.innerHTML = `
        <div class="pi2-scard">
          <div class="pi2-scard-title">执行策略与多模态选项</div>
          <div class="pi2-seg">
            ${["suggest", "auto-edit", "plan"].map((m) => `<button type="button" class="pi2-seg-btn ${state.approvalMode === m ? "active" : ""}" data-pi-set-mode="${m}">${m === "suggest" ? "暂存审阅" : m === "auto-edit" ? "自动写入" : "只读规划"}</button>`).join("")}
          </div>
          <div class="pi2-row" style="justify-content:space-between;">
            <span class="pi2-list-sub">多模态截图回传 (Vision · 供支持图像的模型)</span>
            <button type="button" class="pi2-mini ${state.visionEnabled ? "active" : ""}" data-pi-act="toggle-vision">${state.visionEnabled ? "已开启" : "已关闭"}</button>
          </div>
          <button type="button" class="pi2-seg-btn" data-pi-cmd="/form">退出 Pi 工作台，返回传统表单工坊</button>
        </div>

        <div class="pi2-scard">
          <div class="pi2-row" style="justify-content:space-between;">
            <div class="pi2-scard-title">分层 AGENTS.md（全局 / 命名空间 / 单卡）</div>
            <button type="button" class="pi2-mini" data-pi-act="agents-toggle-settings">${state.agentsSettingsOpen ? "收起" : "展开编辑"}</button>
          </div>
          <div class="pi2-list-sub">全局 ${state.agentsGlobal.length} 字 · 命名空间「${esc(state.activeNsName)}」${state.agentsNs.length} 字 · 当前卡 ${state.agentsCard.length} 字</div>
          ${state.agentsSettingsOpen ? `
            <div class="pi2-seg">
              <button type="button" class="pi2-seg-btn ${state.agentsScope === "global" ? "active" : ""}" data-pi-agents-scope="global">全局</button>
              <button type="button" class="pi2-seg-btn ${state.agentsScope === "ns" ? "active" : ""}" data-pi-agents-scope="ns">命名空间</button>
              <button type="button" class="pi2-seg-btn ${state.agentsScope === "card" ? "active" : ""}" data-pi-agents-scope="card">当前卡</button>
            </div>
            <textarea class="pi2-ta" id="pi2-settings-agents-md" placeholder="编写当前层级的 AGENTS.md 规范（将按 全局 → 命名空间 → 单卡 顺序注入）...">${esc(state.agentsScope === "global" ? state.agentsDraftGlobal : state.agentsScope === "ns" ? state.agentsDraftNs : state.agentsDraftCard)}</textarea>
            <button type="button" class="pi2-seg-btn active" data-pi-act="save-agents-settings">保存当前层级规范</button>
          ` : ""}
        </div>

        <div class="pi2-scard">
          <div class="pi2-scard-title">Prompt 栈剖析（0 成本本地反汇编）</div>
          <div class="pi2-row">
            <input class="pi2-inp" id="pi2-pstack-sample" value="${esc(state.promptStackSample)}" placeholder="输入测试触发文本（可留空）..." />
            <button type="button" class="pi2-mini" data-pi-act="run-prompt-stack">一键剖析</button>
          </div>
          ${state.promptStackResult ? `
            <div class="pi2-list-sub">共 ${state.promptStackResult.blockCount} 块 · 约 ${state.promptStackResult.totalApproxTokens} tok · 静态前缀 ${Math.round((state.promptStackResult.staticPrefixRatio || 0) * 100)}%</div>
            ${(state.promptStackResult.cacheBustWarnings || []).length ? `<div style="font-size:11.5px;color:var(--err);">${state.promptStackResult.cacheBustWarnings.map((w) => `⚠ ${esc(w)}`).join("<br/>")}</div>` : ""}
            ${(state.promptStackResult.blocks || []).map((b) => `
              <div class="pi2-list-item">
                <div class="pi2-list-main">
                  <div class="pi2-list-name">${esc(b.label || b.kind)} <span class="pi2-list-sub">(${esc(b.position || "static")})</span></div>
                  <div class="pi2-list-sub">~${b.approxTokens || 0} tok · ${state.promptStackResult.totalApproxTokens ? Math.round(((b.approxTokens || 0) / state.promptStackResult.totalApproxTokens) * 100) : 0}%</div>
                </div>
              </div>
            `).join("")}
          ` : `<div class="pi2-list-sub">本地模拟完整提示词栈、世界书触发与缓存前缀比例，不消耗任何 API 额度。</div>`}
        </div>

        <div class="pi2-scard">
          <div class="pi2-scard-title">命名空间与参考资料</div>
          <div class="pi2-row">
            <select class="pi2-inp" id="pi2-ns-select">
              ${nsList.map((ns) => `<option value="${esc(ns.id)}" ${ns.id === activeNs?.id ? "selected" : ""}>${esc(ns.name)} (${ns.refCount} 资料)</option>`).join("")}
            </select>
            ${activeNs && activeNs.id !== "default" ? `<button type="button" class="pi2-mini" style="color:var(--err);" data-pi-act="ns-del">删除</button>` : ""}
          </div>
          <div class="pi2-row">
            <input class="pi2-inp" id="pi2-ns-new" placeholder="新建命名空间名..." />
            <button type="button" class="pi2-mini" data-pi-act="ns-create">新建</button>
            <button type="button" class="pi2-mini" data-pi-act="ns-add-ref">挂载文件</button>
          </div>
          ${refsList.length ? refsList.map((r) => `
            <div class="pi2-list-item">
              <div class="pi2-list-main">
                <div class="pi2-list-name">${esc(r.name)}</div>
                <div class="pi2-list-sub">${esc(r.kind)} · ${r.chars} 字</div>
              </div>
              <button type="button" class="pi2-mini" style="color:var(--err);" data-pi-rm-ref="${esc(r.id)}">移除</button>
            </div>
          `).join("") : `<div class="pi2-list-sub">当前命名空间暂无挂载资料（支持 .txt / .md / .json）。</div>`}
        </div>

        <div class="pi2-scard">
          <div class="pi2-row" style="justify-content:space-between;">
            <div class="pi2-scard-title">Agent Skills（按需加载 · /skill:名）</div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="pi2-mini" data-pi-act="skill-import">导入 .md</button>
              <button type="button" class="pi2-mini" data-pi-act="skill-toggle-composer">${state.skillComposerOpen ? "收起" : "+ 新建"}</button>
            </div>
          </div>
          ${state.skillComposerOpen ? `
            <input class="pi2-inp" id="pi2-skill-name" placeholder="技能标识 name（如 opening-rhythm）" />
            <input class="pi2-inp" id="pi2-skill-desc" placeholder="触发说明 description（决定何时自动 load_skill）" />
            <textarea class="pi2-ta" id="pi2-skill-body" placeholder="SKILL.md 完整指令正文"></textarea>
            <button type="button" class="pi2-seg-btn active" data-pi-act="skill-save">保存并启用</button>
          ` : ""}
          ${skills.length ? skills.map((sk) => `
            <div class="pi2-list-item">
              <div class="pi2-list-main">
                <div class="pi2-list-name">/${esc(sk.name)} <span class="pi2-list-sub">(${sk.chars} 字 · ${sk.enabled ? "已启用" : "已停用"})</span></div>
                <div class="pi2-list-sub">${esc(sk.description || "无触发说明")}</div>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                <button type="button" class="pi2-mini" data-pi-tog-skill="${esc(sk.id)}">${sk.enabled ? "停用" : "启用"}</button>
                <button type="button" class="pi2-mini" style="color:var(--err);" data-pi-rm-skill="${esc(sk.id)}">删</button>
              </div>
            </div>
          `).join("") : `<div class="pi2-list-sub">尚未安装 Skill。系统仅将 name + description 注入极轻索引，零上下文膨胀。</div>`}
        </div>

        <div class="pi2-scard">
          <div class="pi2-scard-title">RP-Hub 源码索引（CDN 探针，免 403 限流）</div>
          <div class="pi2-list-sub" id="pi2-rph-stat">${rphStatus?.cached ? `已缓存：${esc(rphStatus.repo)}@${esc(rphStatus.branch)}（${rphStatus.version ? `v${esc(rphStatus.version)} · ` : ""}#${esc((rphStatus.sha || "").slice(0, 8))} · ${rphStatus.chunkCount} 块 · ${Math.round((rphStatus.totalChars || 0) / 1024)} KB）` : "尚未缓存 RP-Hub 源码索引。"}</div>
          <div class="pi2-seg">
            <button type="button" class="pi2-seg-btn" data-pi-act="rph-probe">版本探针</button>
            <button type="button" class="pi2-seg-btn active" data-pi-act="rph-sync">下载/更新索引</button>
            <button type="button" class="pi2-seg-btn" data-pi-act="rph-import">本地导入</button>
          </div>
        </div>
      `;
    }

    // --- Kernel Event Subscriptions ---
    async function syncFromKernel(reloadTree = false) {
      state.cardList = await ctx.cards.listMeta();
      const uiActive = ctx.ui?.getActiveCard?.();
      const targetId = uiActive?.id || state.cardId || state.cardList[0]?.id || null;
      const switched = targetId !== state.cardId;
      state.cardId = targetId;
      state.card = targetId ? await ctx.cards.read(targetId) : null;
      if (state.card) state.lastKnownData = structuredClone(state.card.data);

      const activeNs = ctx.workspaces?.getActive ? await ctx.workspaces.getActive().catch(() => null) : null;
      const nextNsId = activeNs?.id || "default";
      const nsChanged = nextNsId !== state.activeNsId;
      state.activeNsId = nextNsId;
      state.activeNsName = activeNs?.name || "默认工作区";
      if (nsChanged || reloadTree) {
        const nsAgents = await ctx.kv.get(`agents_md:ns:${state.activeNsId}`);
        state.agentsNs = typeof nsAgents === "string" ? nsAgents : "";
        state.agentsDraftNs = state.agentsNs;
      }
      if ((switched || reloadTree || !state.tree) && state.card) {
        const [tree, cardAgents] = await Promise.all([
          loadTree(state.card.id, state.card.data?.name),
          ctx.kv.get(`agents_md:card:${state.card.id}`),
        ]);
        state.tree = tree;
        state.agentsCard = typeof cardAgents === "string" ? cardAgents : "";
        state.agentsDraftCard = state.agentsCard;
        state.editingWiIndex = null;
        state.expandedField = null;
        state.wiPage = 1;
        state.stagedSheetOpen = false;
        state.promptStackResult = null;
      }
      renderAll();
    }

    ctx.on("card:selected", ({ id }) => {
      if (id && id !== state.cardId) {
        state.cardId = id;
        syncFromKernel(true).catch(() => {});
      }
    });

    ctx.on("card:created", () => { syncFromKernel(false).catch(() => {}); });
    ctx.on("card:deleted", ({ id }) => {
      if (id) {
        delete state.stagedByCard[id];
        delete state.humanDeltasByCard[id];
      }
      if (id === state.cardId) {
        state.cardId = null;
        state.tree = null;
      }
      syncFromKernel(true).catch(() => {});
    });

    ctx.on("card:committed", async ({ id, reason }) => {
      if (id !== state.cardId) {
        state.cardList = await ctx.cards.listMeta();
        return;
      }
      const prev = state.lastKnownData;
      const fresh = await ctx.cards.read(id);
      if (!fresh) return;
      state.card = fresh;
      state.cardList = await ctx.cards.listMeta();

      const isAgent = state.aiMutating || /^harness-agent|^rollback:/.test(String(reason || ""));
      if (!isAgent && prev) {
        const deltas = summarizeDiffFields(prev, fresh.data);
        const bucket = getCardDeltas(id);
        for (const d of deltas) {
          const idx = bucket.findIndex((x) => x.field === d.field);
          if (idx >= 0) bucket[idx] = d;
          else bucket.push(d);
        }
      }
      state.lastKnownData = structuredClone(fresh.data);
      const ae = document.activeElement;
      if (!(ae && refs.root?.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName))) {
        renderAll();
      }
    });

    function renderSlashMenu() {
      const menu = refs.container?.querySelector("#pi-slash-menu");
      const inp = refs.container?.querySelector("#pi-input");
      if (!menu || !inp) return;
      const val = inp.value || "";
      const list = getFilteredSlashCommands(val);
      if (!val.startsWith("/") || !list.length || val.includes(" ")) {
        state.slashMenuOpen = false;
        menu.style.display = "none";
        menu.innerHTML = "";
        return;
      }
      state.slashMenuOpen = true;
      if (state.slashMenuIdx >= list.length) state.slashMenuIdx = 0;
      if (state.slashMenuIdx < 0) state.slashMenuIdx = list.length - 1;
      menu.style.display = "block";
      menu.innerHTML = list.map((item, i) => `
        <div class="pi2-slash-item" data-pi-slash-pick="${i}" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border-radius:8px;cursor:pointer;font-size:12px;background:${i === state.slashMenuIdx ? "var(--accent-soft)" : "transparent"};color:${i === state.slashMenuIdx ? "var(--accent)" : "var(--tx)"};">
          <span class="mono" style="font-weight:700;min-width:84px;">${i === state.slashMenuIdx ? "› " : "  "}${esc(item.cmd)}</span>
          <span style="flex:1;color:var(--tx2);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.desc)}</span>
        </div>
      `).join("") + `<div class="mono" style="padding:3px 10px;font-size:10.5px;color:var(--tx3);">(${state.slashMenuIdx + 1}/${list.length}) · ↑↓ 选择 · Enter/点击 执行 · Esc 关闭</div>`;
    }

    async function pickSlashCommand(idx) {
      const inp = refs.container?.querySelector("#pi-input");
      if (!inp) return;
      const list = getFilteredSlashCommands(inp.value);
      const item = list[idx];
      if (!item) return;
      state.slashMenuOpen = false;
      const menu = refs.container?.querySelector("#pi-slash-menu");
      if (menu) menu.style.display = "none";
      if (item.view) {
        inp.value = "";
        state.inputDraft = "";
        switchView(item.view);
        return;
      }
      if (item.run) {
        inp.value = "";
        state.inputDraft = "";
        await handleSlashCommand(item.run);
        return;
      }
      if (item.insert) {
        inp.value = item.insert;
        state.inputDraft = item.insert;
        inp.focus();
      }
    }

    const onPiSlashInput = (ev) => {
      if (ev.target?.id === "pi-input") {
        state.slashMenuIdx = 0;
        renderSlashMenu();
      }
    };
    const onPiSlashKeydown = (ev) => {
      if (ev.target?.id !== "pi-input" || !state.slashMenuOpen) return;
      const list = getFilteredSlashCommands(ev.target.value);
      if (!list.length) return;
      if (ev.key === "ArrowDown") { ev.preventDefault(); state.slashMenuIdx = (state.slashMenuIdx + 1) % list.length; renderSlashMenu(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); state.slashMenuIdx = (state.slashMenuIdx - 1 + list.length) % list.length; renderSlashMenu(); }
      else if (ev.key === "Escape") { ev.preventDefault(); state.slashMenuOpen = false; const m = refs.container?.querySelector("#pi-slash-menu"); if (m) m.style.display = "none"; }
      else if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey && !ev.altKey)) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        pickSlashCommand(state.slashMenuIdx);
      }
    };
    document.addEventListener("input", onPiSlashInput);
    document.addEventListener("keydown", onPiSlashKeydown, true);
    ctx.registerDisposable(() => {
      document.removeEventListener("input", onPiSlashInput);
      document.removeEventListener("keydown", onPiSlashKeydown, true);
    });

    // --- Delegated UI Events ---
    const onPiModeClick = (ev) => {
      const sPick = ev.target.closest?.("[data-pi-slash-pick]");
      if (sPick) {
        pickSlashCommand(Number(sPick.dataset.piSlashPick));
        return;
      }
      const sToggle = ev.target.closest?.("[data-pi-slash-toggle]");
      if (sToggle) {
        const inp = refs.container?.querySelector("#pi-input");
        if (inp) {
          if (state.slashMenuOpen && inp.value === "/") {
            inp.value = "";
            state.inputDraft = "";
          } else {
            inp.value = "/";
            state.inputDraft = "/";
          }
          state.slashMenuIdx = 0;
          inp.focus();
          renderSlashMenu();
        }
        return;
      }
      const qBtn = ev.target.closest?.("[data-pi-quick]");
      if (qBtn) {
        const promptText = qBtn.dataset.piQuick || "";
        if (promptText) runTurn(promptText);
        return;
      }
      const cBtn = ev.target.closest?.("[data-pi-cycle-mode]");
      if (cBtn) {
        const order = ["suggest", "auto-edit", "plan"];
        const labels = { suggest: "先审后改", "auto-edit": "自动写入（自动留快照）", plan: "只聊不改" };
        const next = order[(order.indexOf(state.approvalMode) + 1) % order.length];
        state.approvalMode = next;
        ctx.ui?.toast?.(`协作方式：${labels[next]}`);
        renderAll();
        return;
      }
      const tBtn = ev.target.closest?.("[data-pi-toggle]");
      if (tBtn) {
        if (tBtn.dataset.piToggle === "exec") {
          state.toolExecutionMode = state.toolExecutionMode === "parallel" ? "sequential" : "parallel";
          ctx.ui?.toast?.(state.toolExecutionMode === "parallel" ? "已切换为并行加速" : "已切换为顺序执行");
          renderAll();
        } else if (tBtn.dataset.piToggle === "queue") {
          state.queueMode = state.queueMode === "all" ? "one-at-a-time" : "all";
          ctx.ui?.toast?.(state.queueMode === "all" ? "已切换为合并注入" : "已切换为逐条注入");
          renderAll();
        }
        return;
      }
    };
    document.addEventListener("click", onPiModeClick);
    ctx.registerDisposable(() => document.removeEventListener("click", onPiModeClick));
    const onClick = async (e) => {
      const t = e.target;
      if (!t || !refs.root?.contains(t)) return;

      const nav = t.closest("[data-pi-nav]");
      if (nav) { state.mobileTab = nav.dataset.piNav; renderAll(); return; }

      const desk = t.closest("[data-pi-desk]");
      if (desk) { state.deskRightTab = desk.dataset.piDesk; renderAll(); return; }

      const jump = t.closest("[data-pi-jump]");
      if (jump) { switchView(jump.dataset.piJump); return; }

      const cardSub = t.closest("[data-pi-card-sub]");
      if (cardSub) { state.cardSubTab = cardSub.dataset.piCardSub; state.expandedField = null; state.editingWiIndex = null; renderAll(); return; }

      const agScope = t.closest("[data-pi-agents-scope]");
      if (agScope) { state.agentsScope = agScope.dataset.piAgentsScope; renderAll(); return; }

      const togShot = t.closest("[data-pi-toggle-shot]");
      if (togShot) {
        const sid = togShot.getAttribute("data-pi-toggle-shot");
        state.expandedShotId = state.expandedShotId === sid ? null : sid;
        renderAll();
        return;
      }

      if (t === refs.sessionsDrawer) {
        state.piSessionsOpen = false;
        renderSessionsDrawer();
        return;
      }
      const swNode = t.closest("[data-pi-switch-node]");
      if (swNode) {
        const nid = swNode.getAttribute("data-pi-switch-node");
        if (nid && state.tree?.nodes?.[nid]) {
          state.tree.activeId = nid;
          state.piSessionsOpen = false;
          await saveTree();
          renderAll();
        }
        return;
      }
      const modeBtn = t.closest("[data-pi-set-mode]");
      if (modeBtn) {
        const m = modeBtn.getAttribute("data-pi-set-mode");
        if (["plan", "suggest", "auto-edit"].includes(m)) {
          state.approvalMode = m;
          await renderPiSettingsDrawer();
          renderAll();
        }
        return;
      }
      const rmRefBtn = t.closest("[data-pi-rm-ref]");
      if (rmRefBtn && ctx.workspaces) {
        await ctx.workspaces.removeRef(null, rmRefBtn.getAttribute("data-pi-rm-ref"));
        await renderPiSettingsDrawer();
        return;
      }
      const togSkBtn = t.closest("[data-pi-tog-skill]");
      if (togSkBtn && ctx.skills) {
        await ctx.skills.toggle(togSkBtn.getAttribute("data-pi-tog-skill"));
        await renderPiSettingsDrawer();
        return;
      }
      const rmSkBtn = t.closest("[data-pi-rm-skill]");
      if (rmSkBtn && ctx.skills) {
        await ctx.skills.remove(rmSkBtn.getAttribute("data-pi-rm-skill"));
        await renderPiSettingsDrawer();
        return;
      }
      const cmd = t.closest("[data-pi-cmd]");
      if (cmd) { await handleSlashCommand(cmd.dataset.piCmd); return; }

      const ins = t.closest("[data-pi-insert]");
      if (ins) {
        state.inputDraft = ins.dataset.piInsert;
        const inp = refs.container?.querySelector("#pi-input");
        if (inp) { inp.value = state.inputDraft; inp.focus(); }
        return;
      }

      const fork = t.closest("[data-pi-fork]");
      if (fork) { await handleSlashCommand(`/fork ${fork.dataset.piFork}`); return; }

      const checkout = t.closest("[data-pi-checkout]");
      if (checkout) { await handleSlashCommand(`/tree ${checkout.dataset.piCheckout}`); return; }

      const delNode = t.closest("[data-pi-del-node]");
      if (delNode) {
        const removed = deleteSubtree(delNode.dataset.piDelNode);
        if (removed > 0) {
          ctx.ui?.toast?.(`已删除分支（共清理 ${removed} 个节点）`);
          renderAll();
        }
        return;
      }

      const rb = t.closest("[data-pi-rollback]");
      if (rb) { await handleSlashCommand(`/rollback ${rb.dataset.piRollback}`); return; }

      const tf = t.closest("[data-pi-toggle-field]");
      if (tf) {
        const k = tf.dataset.piToggleField;
        state.expandedField = state.expandedField === k ? null : k;
        renderAll();
        return;
      }

      const sf = t.closest("[data-pi-save-field]");
      if (sf) {
        const k = sf.dataset.piSaveField;
        const val = refs.container?.querySelector(`#pi2-edit-${k}`)?.value ?? "";
        const fresh = await ensureFreshCard();
        if (fresh) {
          const next = structuredClone(fresh.data);
          next[k] = val;
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: `pi-coedit:${k}`, skipSnapshot: true });
          state.expandedField = null;
          ctx.ui?.toast?.(`已保存「${fieldLabel(k)}」并同步至 Pi`);
          renderAll();
        }
        return;
      }

      const wiEdit = t.closest("[data-pi-wi-edit]");
      if (wiEdit) { state.editingWiIndex = Number(wiEdit.dataset.piWiEdit); renderAll(); return; }

      const wiSave = t.closest("[data-pi-wi-save]");
      if (wiSave) {
        const idx = Number(wiSave.dataset.piWiSave);
        const fresh = await ensureFreshCard();
        if (fresh && fresh.data.worldInfo?.[idx]) {
          const next = structuredClone(fresh.data);
          next.worldInfo[idx] = {
            ...next.worldInfo[idx],
            comment: refs.container.querySelector(`#pi2-wi-comment-${idx}`)?.value ?? "",
            keys: String(refs.container.querySelector(`#pi2-wi-keys-${idx}`)?.value ?? "").split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean),
            content: refs.container.querySelector(`#pi2-wi-content-${idx}`)?.value ?? "",
          };
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:worldbook", skipSnapshot: true });
          state.editingWiIndex = null;
          ctx.ui?.toast?.("已保存世界书并同步至 Pi");
          renderAll();
        }
        return;
      }

      const wiToggle = t.closest("[data-pi-wi-toggle]");
      if (wiToggle) {
        const idx = Number(wiToggle.dataset.piWiToggle);
        const fresh = await ensureFreshCard();
        if (fresh && fresh.data.worldInfo?.[idx]) {
          const next = structuredClone(fresh.data);
          next.worldInfo[idx].enabled = next.worldInfo[idx].enabled === false;
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:worldbook-toggle", skipSnapshot: true });
          renderAll();
        }
        return;
      }

      const uiToggle = t.closest("[data-pi-ui-toggle]");
      if (uiToggle) {
        const idx = Number(uiToggle.dataset.piUiToggle);
        const fresh = await ensureFreshCard();
        if (fresh && fresh.data.uiTemplates?.[idx]) {
          const next = structuredClone(fresh.data);
          next.uiTemplates[idx].enabled = next.uiTemplates[idx].enabled === false;
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:ui-toggle", skipSnapshot: true });
          renderAll();
        }
        return;
      }

      const rxToggle = t.closest("[data-pi-rx-toggle]");
      if (rxToggle) {
        const idx = Number(rxToggle.dataset.piRxToggle);
        const fresh = await ensureFreshCard();
        if (fresh && fresh.data.regexScripts?.[idx]) {
          const next = structuredClone(fresh.data);
          next.regexScripts[idx].disabled = !next.regexScripts[idx].disabled;
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:rx-toggle", skipSnapshot: true });
          renderAll();
        }
        return;
      }

      const patchCb = t.closest("[data-pi-patch-check]");
      if (patchCb) {
        const p = getCardStaged(state.cardId).find((x) => x.id === patchCb.dataset.piPatchCheck);
        if (p) p.selected = patchCb.checked;
        return;
      }

      if (t === refs.sheet) { state.stagedSheetOpen = false; renderPatchSheet(); return; }

      const act = t.closest("[data-pi-act]")?.dataset.piAct;
      if (act === "open-sessions") {
        state.piSessionsOpen = true;
        renderSessionsDrawer();
        return;
      }
      if (act === "close-sessions") {
        state.piSessionsOpen = false;
        renderSessionsDrawer();
        return;
      }
      if (act === "fork-from-drawer") {
        state.piSessionsOpen = false;
        await handleSlashCommand("/fork");
        return;
      }
      if (act === "open-pi-settings") {
        state.piSettingsOpen = true;
        await renderPiSettingsDrawer();
        return;
      }
      if (act === "close-pi-settings") {
        state.piSettingsOpen = false;
        refs.settingsDrawer?.classList.remove("open");
        return;
      }
      if (act === "ns-create" && ctx.workspaces) {
        const inp = refs.settingsBody?.querySelector("#pi2-ns-new");
        const name = String(inp?.value || "").trim();
        if (!name) { ctx.ui?.toast?.("请输入命名空间名称", "error"); return; }
        await ctx.workspaces.create(name);
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(`已切换至命名空间：${name}`, "success");
        return;
      }
      if (act === "ns-del" && ctx.workspaces) {
        const sel = refs.settingsBody?.querySelector("#pi2-ns-select");
        if (sel?.value && sel.value !== "default") {
          await ctx.workspaces.remove(sel.value);
          await renderPiSettingsDrawer();
          ctx.ui?.toast?.("已删除命名空间", "success");
        }
        return;
      }
      if (act === "ns-add-ref") {
        refs.container?.querySelector("#pi2-f-ref")?.click();
        return;
      }
      if (act === "skill-toggle-composer") {
        state.skillComposerOpen = !state.skillComposerOpen;
        await renderPiSettingsDrawer();
        return;
      }
      if (act === "skill-save" && ctx.skills) {
        const name = String(refs.settingsBody?.querySelector("#pi2-skill-name")?.value || "").trim();
        const description = String(refs.settingsBody?.querySelector("#pi2-skill-desc")?.value || "").trim();
        const body = String(refs.settingsBody?.querySelector("#pi2-skill-body")?.value || "").trim();
        if (!name || !body) { ctx.ui?.toast?.("请填写技能标识 name 与指令正文", "error"); return; }
        const saved = await ctx.skills.upsert({ name, description, enabled: true, content: body });
        state.skillComposerOpen = false;
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(`已保存 Skill：/${saved.name}`, "success");
        return;
      }
      if (act === "skill-import") {
        refs.container?.querySelector("#pi2-f-skill")?.click();
        return;
      }
      if (act === "rph-probe" && ctx.rphubSource) {
        try {
          const res = await ctx.rphubSource.probeUpdate();
          ctx.ui?.toast?.(res.hasUpdate ? `检测到 RP-Hub 更新 (#${res.remoteShortSha} · ${res.remoteMsg})` : `RP-Hub 源码已是最新 (#${res.remoteShortSha})`, "info");
        } catch (err) {
          ctx.ui?.toast?.(`探针失败: ${err.message}`, "error");
        }
        return;
      }
      if (act === "rph-sync" && ctx.rphubSource) {
        const statEl = refs.settingsBody?.querySelector("#pi2-rph-stat");
        if (statEl) statEl.textContent = "正在通过 CDN 拉取并分块索引 RP-Hub 源码...";
        try {
          const res = await ctx.rphubSource.sync();
          await renderPiSettingsDrawer();
          ctx.ui?.toast?.(`已缓存 RP-Hub 源码（#${res.shortSha} · ${res.chunkCount} 块）`, "success");
        } catch (err) {
          await renderPiSettingsDrawer();
          ctx.ui?.toast?.(`同步失败: ${err.message}`, "error");
        }
        return;
      }
      if (act === "rph-import") {
        refs.container?.querySelector("#pi2-f-rphub")?.click();
        return;
      }
      if (act === "open-sheet") { state.stagedSheetOpen = true; renderPatchSheet(); return; }
      if (act === "close-sheet") { state.stagedSheetOpen = false; renderPatchSheet(); return; }
      if (act === "open-settings") { ctx.ui?.openModal?.("modal-settings"); return; }
      if (act === "discard-staged") {
        setCardStaged([], state.cardId);
        if (state.tree?.nodes) {
          for (const n of Object.values(state.tree.nodes)) {
            if (n.isStagePatch && n.statusText === "待确认") {
              n.statusText = "已丢弃";
              n.statusCls = "";
              n.text = "用户已丢弃此批暂存修改，原角色卡未改动";
            }
          }
          saveTree().catch(() => {});
        }
        state.stagedSheetOpen = false;
        ctx.ui?.toast?.("已丢弃暂存修改，原角色卡未改动");
        renderAll();
        return;
      }
      if (act === "apply-staged") {
        const res = await tools.apply_staged_patches();
        state.stagedSheetOpen = false;
        ctx.ui?.toast?.(res.ok ? `已写入 ${res.appliedCount} 项修改（v${res.rev}）` : `写入失败：${res.error}`);
        renderAll();
        return;
      }
      if (act === "send") {
        const inp = refs.container?.querySelector("#pi-input");
        const val = (inp?.value ?? state.inputDraft).trim();
        if (val) {
          state.inputDraft = "";
          if (inp) inp.value = "";
          await runTurn(val);
        }
        return;
      }
      if (act === "abort") { abortCurrentRun(); return; }
      if (act === "toggle-compact") {
        state.autoCompact = !state.autoCompact;
        await ctx.kv.set("auto_compact", state.autoCompact);
        renderAll();
        return;
      }
      if (act === "save-dp") {
        const fresh = await ensureFreshCard();
        if (fresh) {
          const next = structuredClone(fresh.data);
          next.depth_prompt = {
            depth: Number(refs.container.querySelector("#pi2-dp-depth")?.value || 4),
            role: refs.container.querySelector("#pi2-dp-role")?.value || "system",
            prompt: refs.container.querySelector("#pi2-dp-prompt")?.value || "",
          };
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:depth_prompt", skipSnapshot: true });
          state.expandedField = null;
          ctx.ui?.toast?.("已保存深度提示词并同步至 Pi");
          renderAll();
        }
        return;
      }
      if (act === "wi-add") {
        const fresh = await ensureFreshCard();
        if (fresh) {
          const next = structuredClone(fresh.data);
          if (!Array.isArray(next.worldInfo)) next.worldInfo = [];
          next.worldInfo.push({ id: Date.now(), comment: "新世界书条目", keys: ["关键词"], content: "", enabled: true, order: 100, position: "before_char" });
          await ctx.cards.commit(fresh.id, fresh.rev, next, { reason: "pi-coedit:worldbook-add", skipSnapshot: true });
          state.editingWiIndex = next.worldInfo.length - 1;
          renderAll();
        }
        return;
      }
      const wiPageBtn = t.closest("[data-pi-wi-page]");
      if (wiPageBtn) {
        state.wiPage = Number(wiPageBtn.dataset.piWiPage) || 1;
        state.editingWiIndex = null;
        const listEl = refs.container?.querySelector("#pi2-wi-list");
        if (listEl) listEl.innerHTML = renderWorldbookListHtml(state.card?.data?.worldInfo || []);
        else renderAll();
        return;
      }
      if (act === "wi-filter-enabled") {
        state.wiOnlyEnabled = !state.wiOnlyEnabled;
        state.wiPage = 1;
        renderAll();
        return;
      }
      if (act === "wi-cancel") { state.editingWiIndex = null; renderAll(); return; }
      if (act === "toggle-vision") {
        state.visionEnabled = !state.visionEnabled;
        await ctx.kv.set("vision_enabled", state.visionEnabled);
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(state.visionEnabled ? "已开启多模态截图回传 (Vision)" : "已关闭多模态截图回传");
        return;
      }
      if (act === "agents-toggle-settings") {
        state.agentsSettingsOpen = !state.agentsSettingsOpen;
        await renderPiSettingsDrawer();
        return;
      }
      if (act === "run-prompt-stack") {
        const sample = refs.settingsBody?.querySelector("#pi2-pstack-sample")?.value ?? state.promptStackSample ?? "";
        state.promptStackSample = sample;
        if (!state.cardId || typeof ctx.verify?.promptStack !== "function") {
          ctx.ui?.toast?.("当前无活跃角色卡或内核不支持 Prompt 剖析", "error");
          return;
        }
        state.promptStackResult = await ctx.verify.promptStack(state.cardId, sample);
        await renderPiSettingsDrawer();
        return;
      }
      if (act === "save-agents" || act === "save-agents-settings") {
        const val = act === "save-agents-settings"
          ? (refs.settingsBody?.querySelector("#pi2-settings-agents-md")?.value ?? "")
          : (refs.container?.querySelector("#pi2-agents-md")?.value ?? "");
        if (state.agentsScope === "global") {
          state.agentsGlobal = val;
          state.agentsDraftGlobal = val;
          await ctx.kv.set("agents_md:global", val);
          ctx.ui?.toast?.("已保存全局创作规范");
        } else if (state.agentsScope === "ns") {
          state.agentsNs = val;
          state.agentsDraftNs = val;
          await ctx.kv.set(`agents_md:ns:${state.activeNsId}`, val);
          ctx.ui?.toast?.(`已保存命名空间「${state.activeNsName}」规范`);
        } else if (state.cardId) {
          state.agentsCard = val;
          state.agentsDraftCard = val;
          await ctx.kv.set(`agents_md:card:${state.cardId}`, val);
          ctx.ui?.toast?.("已保存当前角色卡专属规范");
        }
        renderAll();
      }
    };

    const onInput = (e) => {
      const id = e.target?.id;
      if (id === "pi-input") {
        state.inputDraft = e.target.value;
        return;
      }
      if (id === "pi2-pstack-sample") {
        state.promptStackSample = e.target.value;
        return;
      }
      if (id === "pi2-agents-md" || id === "pi2-settings-agents-md") {
        const val = e.target.value;
        if (state.agentsScope === "global") state.agentsDraftGlobal = val;
        else if (state.agentsScope === "ns") state.agentsDraftNs = val;
        else state.agentsDraftCard = val;
        const meta = refs.container?.querySelector("#pi2-agents-meta");
        if (meta) {
          const saved = state.agentsScope === "global" ? state.agentsGlobal : state.agentsScope === "ns" ? state.agentsNs : state.agentsCard;
          const over = val.length > AGENTS_MAX_CHARS;
          const dirty = val !== saved;
          meta.style.color = over ? "var(--err)" : dirty ? "var(--warn)" : "var(--tx3)";
          meta.textContent = `${val.length}/${AGENTS_MAX_CHARS} 字${over ? "（超出部分不注入）" : dirty ? " · 未保存" : " · 已生效"}`;
        }
        return;
      }
      if (id === "pi2-wi-search") {
        state.wiQuery = e.target.value;
        state.wiPage = 1;
        clearTimeout(state.wiSearchTimer);
        state.wiSearchTimer = setTimeout(() => {
          const listEl = refs.container?.querySelector("#pi2-wi-list");
          if (listEl) listEl.innerHTML = renderWorldbookListHtml(state.card?.data?.worldInfo || []);
        }, 160);
      }
    };

    const onChange = async (e) => {
      if (e.target?.id === "pi2-drawer-card-select" || e.target?.id === "pi2-card-select") {
        state.piSessionsOpen = false;
        const nextId = e.target.value;
        if (nextId) {
          await ctx.ui?.selectCard?.(nextId);
          await syncFromKernel(true);
        }
        return;
      }
      if (e.target?.id === "pi2-ns-select" && ctx.workspaces) {
        await ctx.workspaces.setActive(e.target.value);
        await syncFromKernel(true);
        await renderPiSettingsDrawer();
        return;
      }
      if (e.target?.id === "pi2-f-ref" && e.target.files?.[0] && ctx.workspaces) {
        const f = e.target.files[0];
        const text = await f.text();
        const kind = f.name.endsWith(".json") ? "card" : (f.name.endsWith(".html") || f.name.endsWith(".js") ? "source" : "text");
        await ctx.workspaces.addRef(null, { name: f.name, kind, content: text });
        e.target.value = "";
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(`已挂载参考资料：${f.name}`, "success");
        return;
      }
      if (e.target?.id === "pi2-f-skill" && e.target.files?.[0] && ctx.skills) {
        const f = e.target.files[0];
        const text = await f.text();
        const saved = await ctx.skills.importMarkdown(text, { fallbackName: f.name.replace(/\.(md|txt)$/i, "") });
        e.target.value = "";
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(`已导入技能：${saved.name}`, "success");
        return;
      }
      if (e.target?.id === "pi2-f-rphub" && e.target.files?.[0] && ctx.rphubSource) {
        const f = e.target.files[0];
        const text = await f.text();
        const res = await ctx.rphubSource.importLocal(f.name, text);
        e.target.value = "";
        await renderPiSettingsDrawer();
        ctx.ui?.toast?.(`已导入本地源码：${f.name} (+${res.addedChunks} 块)`, "success");
        return;
      }

    };

    const onKeyDown = async (e) => {
      if (!wsCtrl.isActive()) return;
      if (e.key === "Escape" && state.running) { e.preventDefault(); abortCurrentRun(); return; }
      if (e.target?.id !== "pi-input") return;
      if (e.altKey && e.key === "ArrowUp") {
        const pulled = state.followupQueue.pop() || state.steeringQueue.pop();
        if (pulled) {
          e.preventDefault();
          state.inputDraft = pulled;
          e.target.value = pulled;
          renderAll();
        }
        return;
      }
      if (e.key === "Enter" && e.altKey) {
        e.preventDefault();
        const val = e.target.value.trim();
        if (!val) return;
        state.inputDraft = "";
        e.target.value = "";
        if (state.running) { state.followupQueue.push(val); renderAll(); }
        else await runTurn(val);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const val = e.target.value.trim();
        if (!val) return;
        state.inputDraft = "";
        e.target.value = "";
        await runTurn(val);
      }
    };

    // Only re-render on breakpoint cross (never on mobile soft-keyboard vertical resize!)
    const onResize = () => {
      if (!wsCtrl.isActive()) return;
      const nextDesk = isDesktop();
      if (nextDesk !== state.lastIsDesktop) {
        state.lastIsDesktop = nextDesk;
        renderAll();
      }
    };

    document.addEventListener("click", onClick);
    document.addEventListener("input", onInput);
    document.addEventListener("change", onChange);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);

    ctx.registerDisposable(() => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("input", onInput);
      document.removeEventListener("change", onChange);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      state.abortCtrl?.abort();
      clearTimeout(state.wiSearchTimer);
    });

    Promise.all([ctx.kv.get("agents_md:global"), ctx.kv.get("agents_md"), ctx.kv.get("auto_compact"), ctx.kv.get("vision_enabled"), syncFromKernel(true)])
      .then(([savedGlobal, legacyAgents, savedAutoCompact, savedVision]) => {
        const g = typeof savedGlobal === "string" ? savedGlobal : (typeof legacyAgents === "string" ? legacyAgents : "");
        state.agentsGlobal = g;
        state.agentsDraftGlobal = g;
        if (typeof savedAutoCompact === "boolean") state.autoCompact = savedAutoCompact;
        if (typeof savedVision === "boolean") state.visionEnabled = savedVision;
        renderAll();
      })
      .catch(() => {});

    return {
      workspace: wsCtrl,
      tools,
      runTurn,
      handleSlashCommand,
      steer: (m) => { state.steeringQueue.push(String(m)); renderAll(); },
      followup: (m) => { state.followupQueue.push(String(m)); renderAll(); },
      getState: () => ({
        cardId: state.cardId,
        activeNodeId: state.tree?.activeId || null,
        nodeCount: Object.keys(state.tree?.nodes || {}).length,
        branchCount: getBranchCount(),
        stagedCount: getCardStaged(state.cardId).length,
        steeringCount: state.steeringQueue.length,
        followupCount: state.followupQueue.length,
        pendingHumanDeltas: getCardDeltas(state.cardId).slice(),
        agentsGlobalLen: state.agentsGlobal.length,
        agentsNsLen: state.agentsNs.length,
        agentsCardLen: state.agentsCard.length,
        activeNsId: state.activeNsId,
        visionEnabled: state.visionEnabled,
        inputDraft: state.inputDraft,
      }),
    };
  });
})();
