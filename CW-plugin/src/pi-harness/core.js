import {
  ALL_TEXT_FIELDS, AGENTS_MAX_CHARS, MAX_SCREENSHOTS,
  DEFAULT_MAX_STEPS, MAX_CONSECUTIVE_TOOL_ERRORS, DEFAULT_TOOL_TIMEOUT_MS,
  uid, ellipsize, fieldLabel, posLabel, pruneForLlm,
  defaultCanonicalJson, withTimeout, myersLineDiff,
  flexFind, extractBalancedJsonObject, createTokenTracker,
} from "./primitives.js";
import { createSessionStore } from "./store.js";
import { createRphubPlaytestEngine } from "./rphub-playtest.js";

// ============================================================================
// LAYER 4: HEADLESS PRODUCTION IDEAL CORE v4.1 (CapabilityBus + AgentEngine)
// ============================================================================
const mkTool = (name, description, properties = {}, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, ...(required ? { required } : {}) } },
});
const P = {
  str: (d, e) => ({ type: "string", ...(e ? { enum: e } : {}), ...(d ? { description: d } : {}) }),
  int: (d) => ({ type: "integer", ...(d ? { description: d } : {}) }),
  bool: (d) => ({ type: "boolean", ...(d ? { description: d } : {}) }),
};

// Static 3-Tool JSON Surface (NEVER pruned per mode to preserve Provider Prompt KV-Cache!)
const PI_OPENAI_TOOLS = [
  mkTool(
    "batch_read",
    "批量执行 1–8 项只读探测/检索/校验/仿真/渲染/提示词栈/技能加载操作，无字符串转义问题。",
    {
      ops: {
        type: "array",
        items: {
          type: "object",
          properties: {
            op: P.str("操作名", ["ls", "cat", "grep", "verify", "sim", "render", "stack", "skill", "docs_list", "doc_read", "global_read", "test_regex", "session_prose", "playtest"]),
            target: P.str("目标（card/wi/rx/ui/field/worldbook/regex/depth_prompt/global_agents 或 playtest 的 summary/floor）"),
            field: P.str("字段名、文档名，或 playtest 的读取范围(prose/think/both)"),
            query: P.str("搜索词或正则"),
            scope: P.str("检索范围", ["card", "refs", "rphub"]),
            useRegex: P.bool("是否按正则匹配"),
            index: P.int("0-based 索引"),
            indices: { type: "array", items: { type: "integer" } },
            keyword: P.str("世界书关键词"),
            offset: P.int("起始偏移"),
            limit: P.int("最大长度"),
            text: P.str("测试文本"),
            pattern: P.str("test_regex 正则"),
            replace: P.str("test_regex 替换串"),
            flags: P.str("正则标志"),
            allowRecursion: P.bool("允许世界书递归"),
            maxPasses: P.int("最大递归轮数"),
            viewportWidth: P.int("视口宽度，默认 390"),
            captureScreenshot: P.bool("是否截取 390px 渲染图"),
            name: P.str("技能名、文档名或会话标题"),
            refId: P.str("项目文档 ID"),
            sessionId: P.str("会话 ID（用于 session_prose 仅提取正文）"),
            cardId: P.str("跨项目读取卡 ID"),
            projectId: P.str("跨项目读取项目 ID"),
          },
          required: ["op"],
        },
      },
    },
    ["ops"]
  ),
  mkTool(
    "stage_patch",
    "结构化修改补丁（推荐在一次调用中合并提交全部字段、世界书与正则补丁以减少往返步数；世界书与正则优先携带 uid 锚定）。",
    {
      patches: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: P.str("补丁类型", ["field", "depth_prompt", "worldbook", "regex"]),
            field: P.str("字段名（支持文本字段、alternate_greetings、tags）"),
            find: P.str("查找片段"), replace: P.str("替换文本"), value: P.str("整字段覆盖值"),
            values: { type: "array", items: { type: "string" }, description: "用于 alternate_greetings 或 tags 数组" },
            action: P.str("集合操作", ["add", "update", "delete"]),
            uid: P.str("世界书/正则稳定 UID（推荐）"), index: P.int("0-based 下标（无 uid 时回退）"),
            entry: { type: "object" }, script: { type: "object" },
            comment: P.str(), keys: { type: "array", items: { type: "string" } },
            keysecondary: { type: "array", items: { type: "string" } },
            content: P.str(), enabled: P.bool(), constant: P.bool(), selective: P.bool(),
            position: P.str("世界书位置", ["before_char", "after_char", "at_depth", "system_top", "global_note", "user_top", "assistant_top"]),
            order: P.int("排序权重（各条不重复）"), depth: P.int("注入深度（at_depth 常用 1-3）"),
            scanDepth: P.int("扫描对话轮数（建议 3）"), probability: P.int("触发概率 0-100"),
            useRegex: P.bool(), preventRecursion: P.bool("常驻条目必设为 true 防连带误触发"), excludeRecursion: P.bool(),
            scriptName: P.str(), findRegex: P.str(), replaceString: P.str(), flags: P.str(),
            disabled: P.bool(), markdownOnly: P.bool(), promptOnly: P.bool(),
            role: P.str(), prompt: P.str(),
          },
        },
      },
    },
    ["patches"]
  ),
  mkTool(
    "workspace_act",
    "更新改卡步骤(update_plan)、发起关键剧情二选一澄清(ask_user：当用户用大白话要求直接做卡时请直接代偿完成全卡，严禁反问世界书条数/Token等技术问题)、项目文档写入、全局写入或回滚。",
    {
      op: P.str("动作类型", ["update_plan", "ask_user", "write_project_doc", "write_global_resource", "rollback_snapshot", "playtest_probe"]),
      action: P.str("playtest_probe 动作（replay_last 按新卡重演上一轮对比版 / send 发送测试句）", ["replay_last", "send"]),
      text: P.str("playtest_probe send 时的测试输入"),
      index: P.int("playtest_probe 指定重演楼层（默认 -1 最新回复楼）"),
      steps: { type: "array", items: { type: "object", properties: { step: P.str(), status: P.str("", ["pending", "in_progress", "completed"]) } } },
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: P.str("问题标识"),
            question: P.str("简短明确的问题"),
            allowMultiple: P.bool("是否允许多选"),
            options: { type: "array", items: { type: "object", properties: { label: P.str(), description: P.str() }, required: ["label"] } },
          },
          required: ["question"],
        },
      },
      refId: P.str(), name: P.str(), description: P.str(), content: P.str(), kind: P.str(),
      target: P.str("全局写入目标", ["global_agents", "skill"]), snapId: P.str("回滚快照 ID"),
    },
    ["op"]
  ),
];

const READ_ONLY_CAPABILITIES = new Set([
  "batch_read", "inspect_index", "read_slice", "search_card", "simulate_worldbook",
  "verify_card", "test_regex_render", "inspect_prompt_stack", "search_workspace_refs",
  "search_rphub_source", "load_skill", "test_regex", "list_project_docs", "read_project_doc",
  "read_global_resource", "ls", "cat", "grep", "verify", "sim", "render", "stack", "skill",
  "docs_list", "doc_read", "global_read",
]);

function createProductionIdealCore(ctx, hooks = {}) {
  const canonicalJson = ctx.utils?.canonicalJson || defaultCanonicalJson;
  const store = createSessionStore(ctx.kv);
  const tokenTracker = createTokenTracker();

  const state = {
    cardId: null, card: null, cardList: [],
    sessionFilter: "all", sessionQuery: "",
    mobileTab: "chat", deskRightTab: "card", cardSubTab: "profile",
    settingsTab: "policy", contextSheetOpen: false,
    wiQuery: "", wiPage: 1, wiPageSize: 12, wiOnlyEnabled: false, wiSearchTimer: null,
    expandedField: null, editingWiUid: null,
    running: false, runningLabel: "就绪", abortCtrl: null,
    renderScreenshots: [], visionEnabled: false, visionUserOverride: null, expandedShotId: null,
    expandedOutputs: new Set(),
    promptStackSample: "", promptStackResult: null,
    activeNsId: "default", activeNsName: "默认工作区",
    activeProjectGrants: { read: false, write: false }, pendingGlobalGrant: null,
    activeModel: "", modelList: [],
    modelMeta: { contextWindow: 128000, maxTokens: 0, vision: false, reasoning: false, source: "default" },
    skillCatalogBlock: "",
    piSettingsOpen: false, piSessionsOpen: false, skillComposerOpen: false,
    showThinking: false, branchPopOpen: false, chatAgentsOpen: false,
    steeringQueue: [], followupQueue: [],
    humanDeltasByCard: {}, stagedByCard: {}, stagedSheetOpen: false,
    autoCompact: true, contextWindow: 128000, lastSnapId: null, lastManualSnapId: null,
    agentsScope: "card", agentsGlobal: "", agentsNs: "", agentsCard: "",
    agentsDraftGlobal: "", agentsDraftNs: "", agentsDraftCard: "", inputDraft: "",
    lastIsDesktop: typeof window !== "undefined" ? window.innerWidth >= 860 : true,
    aiMutating: false, recentTools: [],
    approvalMode: "auto-edit", verifyProfile: "rphub", toolExecutionMode: "parallel", queueMode: "all",
    planSteps: [], planCollapsed: false, pendingAsk: null, askDraft: {}, pendingBranchSync: null,
    slashMenuOpen: false, slashMenuIdx: 0, atMenuOpen: false, atMenuIdx: 0, nativeToolsUnsupported: false,
    agentHudOpen: false, playPresetBarOpen: false, playExpandedThink: new Set(), playExpandedHits: new Set(), playInputDraft: "",
  };

  const playtest = createRphubPlaytestEngine({
    ctx,
    getCard: () => state.card,
    onUpdate: () => hooks.onPlaytestUpdate?.(),
  });

  const getCardStaged = (cid = state.cardId) => (cid ? (state.stagedByCard[cid] ||= []) : []);
  const setCardStaged = (list, cid = state.cardId) => { if (cid) state.stagedByCard[cid] = list; };
  const getCardDeltas = (cid = state.cardId) => (cid ? (state.humanDeltasByCard[cid] ||= []) : []);
  const isVisionActive = () => (state.visionUserOverride !== null ? Boolean(state.visionUserOverride) : (Boolean(state.visionEnabled) || Boolean(state.modelMeta?.vision)));
  const recordToolActivity = (toolName, summary, status = "完成") => {
    state.recentTools.unshift({ toolName, summary, status, at: Date.now() });
    if (state.recentTools.length > 10) state.recentTools.length = 10;
  };

  // A4: Immutable-frame + per-step read-through card cache (NEVER stale across writes!)
  async function resolveCard(runCtx = null, { bypassCache = false } = {}) {
    const targetCid = runCtx && runCtx.cardId !== undefined
      ? runCtx.cardId
      : (state.cardId || ctx.ui?.getActiveCard?.()?.id || (await ctx.cards.listMeta())[0]?.id || null);
    if (!targetCid) return null;
    const stepCache = !bypassCache ? runCtx?._stepReadCache : null;
    if (stepCache && stepCache.has(targetCid)) return stepCache.get(targetCid);
    const readPromise = ctx.cards.read(targetCid);
    if (stepCache) stepCache.set(targetCid, readPromise);
    const card = await readPromise;
    if (card && (!runCtx || targetCid === state.cardId)) {
      state.cardId = card.id;
      state.card = card;
    }
    return card;
  }

  function ensureStableUid(entry, prefix = "wb", fallbackIdx = null) {
    if (!entry || typeof entry !== "object") return null;
    if (entry.uid !== undefined && entry.uid !== null && String(entry.uid).trim() !== "") return String(entry.uid);
    if (entry.id !== undefined && entry.id !== null && String(entry.id).trim() !== "") return String(entry.id);
    const sig = `${entry.comment || entry.name || entry.scriptName || ""}|${entry.findRegex || ""}|${String(entry.content || entry.replaceString || "").slice(0, 64)}|${fallbackIdx ?? ""}`;
    let h = 2166136261 >>> 0;
    for (let i = 0; i < sig.length; i++) h = Math.imul(h ^ sig.charCodeAt(i), 16777619) >>> 0;
    return `${prefix}_${h.toString(36)}`;
  }

  function findEntryIndex(list, { uid: targetUid, index }, prefix = "wb") {
    if (targetUid !== undefined && targetUid !== null && String(targetUid).trim() !== "") {
      const needle = String(targetUid);
      const hit = list.findIndex((e, i) => e && (
        String(e.uid ?? "") === needle
        || String(e.id ?? "") === needle
        || ensureStableUid(e, prefix, i) === needle
        || ensureStableUid(e, prefix) === needle
      ));
      if (hit >= 0) return hit;
    }
    if (index !== undefined && index !== null && Number.isInteger(Number(index)) && Number(index) >= 0 && Number(index) < list.length) return Number(index);
    return -1;
  }

  function getEffectiveAgentsText() {
    const g = String(state.agentsGlobal || "").trim(), ns = String(state.agentsNs || "").trim(), c = String(state.agentsCard || "").trim();
    return [
      g && `<project_instructions path="global/AGENTS.md">\n${g.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`,
      ns && `<project_instructions path="namespace/AGENTS.md">\n${ns.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`,
      c && `<project_instructions path="card/AGENTS.md">\n${c.slice(0, AGENTS_MAX_CHARS)}\n</project_instructions>`,
    ].filter(Boolean).join("\n\n");
  }

  function buildSystemPrompt(runCtx = null) {
    const agentsText = getEffectiveAgentsText();
    const agentsBlock = agentsText ? `\n\n[AGENTS.md]\n${agentsText}` : "";
    const skillsBlock = state.skillCatalogBlock ? `\n\n<available_skills>\n（按需通过 batch_read({ ops: [{ op: "skill", name }] }) 加载完整指令）\n${state.skillCatalogBlock}\n</available_skills>` : "";
    const sess = store.getActiveSessionMeta();
    const activeMode = runCtx?.approvalMode || state.approvalMode;
    const cardName = state.card?.data?.name || (runCtx?.cardId || state.cardId || "无");
    const scopeLine = `当前项目：${sess?.projectId ? state.activeNsName : "未归属"} · 关联角色卡：${cardName} · 规范：${state.verifyProfile || "rphub"}`;
    const modeRule = {
      plan: "执行策略=plan（只读规划，禁止写入）。",
      suggest: "执行策略=suggest（改卡经 stage_patch 暂存，用户审阅后写入）。",
    }[activeMode] || "执行策略=auto-edit（项目内静默读写，改卡前自动留快照；跨项目或全局读写需用户永久授权）。";
    return [
      "你是嵌入「角色卡工坊」的做卡 Agent。",
      scopeLine,
      modeRule,
      "工作方式：只读探测/检索/校验/仿真/渲染/技能加载统一用 batch_read（一次可串联 1–8 项操作）；改卡统一用 stage_patch（世界书与正则优先携带 uid 字段以防下标漂移）；计划更新、项目文档写入、全局写入与回滚用 workspace_act。需要工具时直接发起 tool_calls，完成后直接回复用户。",
    ].join("\n") + agentsBlock + skillsBlock;
  }

  function getContextMessagesFromPath(path) {
    let startIdx = 0;
    for (let i = path.length - 1; i >= 0; i--) if (path[i].role === "compact") { startIdx = i; break; }
    const msgs = [], useNative = !state.nativeToolsUnsupported;
    for (const n of path.slice(startIdx)) {
      if (n.role === "compact") {
        msgs.push({ role: "user", content: `[历史对话压缩摘要]\n${n.text}` });
        if (Array.isArray(n.tailTurns) && n.tailTurns.length) {
          for (const tt of n.tailTurns) {
            if (tt?.role === "user" || tt?.role === "assistant") msgs.push({ role: tt.role, content: String(tt.content || "") });
          }
        }
      }
      else if (n.role === "sys_delta") msgs.push({ role: "user", content: n.text });
      else if (n.role === "user") msgs.push({ role: "user", content: n.llmContent || n.text });
      else if (n.role === "assistant") {
        if (useNative && Array.isArray(n.nativeToolCalls) && n.nativeToolCalls.length) {
          msgs.push({ role: "assistant", content: n.text || null, tool_calls: n.nativeToolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: typeof tc.rawArguments === "string" ? tc.rawArguments : JSON.stringify(tc.args || {}) } })) });
        } else msgs.push({ role: "assistant", content: n.rawJson || n.text || "" });
      } else if (n.role === "coedit") msgs.push({ role: "user", content: `[人机共编同步] ${n.text}` });
      else if (n.role === "tool") {
        const body = n.llmContent !== undefined ? n.llmContent : pruneForLlm(n.rawResult || n.text, 2400);
        const shotObj = n.shotId ? state.renderScreenshots.find((x) => x.id === n.shotId) : null;
        const imgUrl = isVisionActive() && shotObj ? shotObj.dataUrl : (n.wireImageUrl || null);
        if (useNative && n.toolCallId) {
          msgs.push({ role: "tool", tool_call_id: n.toolCallId, content: body });
          if (imgUrl) msgs.push({ role: "user", content: [{ type: "text", text: `[${n.toolName || "tool"} 渲染截图]` }, { type: "image_url", image_url: { url: imgUrl } }] });
        } else {
          msgs.push(imgUrl ? { role: "user", content: [{ type: "text", text: `[工具 ${n.toolName || ""} 返回]\n${body}` }, { type: "image_url", image_url: { url: imgUrl } }] } : { role: "user", content: `[工具 ${n.toolName || ""} 返回]\n${body}` });
        }
      }
    }
    return msgs;
  }

  function splitToolResultForStorage(toolName, result) {
    if (toolName === "load_skill") return { llmContent: result?.ok ? `Skill: ${result.name}\n${pruneForLlm(result.content || "", 6000)}` : JSON.stringify({ ok: false, error: result?.error || "SKILL_ERROR" }), uiDetails: result };
    if (toolName === "test_regex_render") {
      const { ok, summary, appliedCount, matchedScripts, wipedOut, unclosedTags, domProbe, renderedSnippet, screenshot } = result || {};
      return {
        llmContent: JSON.stringify({ ok, summary, appliedCount, matchedScripts, wipedOut, unclosedTags, domProbe, renderedSnippet: pruneForLlm(renderedSnippet || "", 500) }),
        uiDetails: { ok, summary, appliedCount, matchedScripts, wipedOut, unclosedTags, domProbe, screenshot, renderedSnippet: pruneForLlm(renderedSnippet || "", 500) },
      };
    }
    const maxLen = (toolName === "batch_read" && Array.isArray(result?.results) && result.results.some((r) => r?.op === "skill" || r?.op === "playtest" || r?.op === "cat")) ? 6500 : 2800;
    return { llmContent: pruneForLlm(JSON.stringify(result), maxLen), uiDetails: result };
  }

  function computeBranchCacheStats(path) {
    let prev = null, totalPrompt = 0, totalCached = 0, missedTokens = 0, missCount = 0, reported = false;
    for (const n of path) {
      if (n.role === "compact") { prev = null; continue; }
      if (n.role === "assistant" && n.usage) {
        const u = n.usage;
        const isInclusive = u.cacheExclusive === true
          ? false
          : ((u.input || 0) >= (u.cacheRead || 0) && !(u.cacheWrite > 0) && (!u.total || u.total === (u.input || 0) + (u.output || 0)));
        const promptTok = isInclusive ? (u.input || 0) : (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        if (promptTok <= 0) continue;
        const hasSig = (u.cacheRead || 0) + (u.cacheWrite || 0) > 0;
        if (hasSig) reported = true;
        totalPrompt += promptTok; totalCached += u.cacheRead || 0;
        if (prev && (hasSig || prev.reported)) { const missed = Math.min(prev.promptTok, promptTok) - (u.cacheRead || 0); if (missed > 1024) { missedTokens += missed; missCount++; } }
        prev = { promptTok, reported: reported || hasSig };
      }
    }
    return { reported, totalPrompt, totalCached, missedTokens, missCount, hitRatePct: totalPrompt > 0 ? Math.round((totalCached / totalPrompt) * 100) : 0 };
  }

  // A1: Extract readTargets from BOTH legacy read_slice AND unified batch_read!
  function extractCompactionOps(path) {
    const readTargets = new Set(), modifiedTargets = new Set(), activeSkills = new Map();
    const recordReadSub = (det) => {
      if (!det || det.ok === false) return;
      const op = det.op || "";
      if (op === "cat" || det.target === "field" || det.target === "worldbook" || det.target === "depth_prompt" || det.target === "regex" || det.target === "ui") {
        if (det.target === "depth_prompt") readTargets.add("depth_prompt");
        else if (det.target === "worldbook") readTargets.add(det.keyword ? `worldbook:${det.keyword}` : det.uid ? `worldbook:${det.uid}` : `worldbook[${det.index ?? "batch"}]`);
        else if (det.target === "regex") readTargets.add(`regex[${det.count ?? det.index ?? "?"}]`);
        else if (det.field) readTargets.add(det.field);
      } else if (op === "ls") readTargets.add(`ls:${det.worldbookIndex ? "wi" : det.regexIndex ? "rx" : "card"}`);
      else if (op === "grep" && det.query) readTargets.add(`grep:${ellipsize(det.query, 24)}`);
      else if (op === "doc_read" && det.name) readTargets.add(`doc:${det.name}`);
      else if (op === "skill" && det.name) activeSkills.set(det.name, { name: det.name, content: pruneForLlm(det.content || "", 3000) });
    };
    for (const n of path) {
      if (n.role === "compact" && n.compactionDetails) {
        (n.compactionDetails.readTargets || []).forEach((x) => readTargets.add(x));
        (n.compactionDetails.modifiedTargets || []).forEach((x) => modifiedTargets.add(x));
        (n.compactionDetails.activeSkills || []).forEach((sk) => { if (sk?.name) activeSkills.set(sk.name, sk); });
      }
      if (n.role === "tool") {
        const tn = n.toolName || "", det = n.uiDetails || {};
        if (tn === "read_slice") recordReadSub(det);
        if (tn === "batch_read" && Array.isArray(det?.results)) det.results.forEach(recordReadSub);
        if ((tn === "card.stage_patch" || tn === "stage_patch") && (det?.autoApplied || det?.stagedCount)) modifiedTargets.add(n.text || "stage_patch");
        if (tn === "load_skill" && det?.ok && det?.name) activeSkills.set(det.name, { name: det.name, content: pruneForLlm(det.content || "", 3000) });
      }
    }
    return { readTargets: [...readTargets].slice(-20), modifiedTargets: [...modifiedTargets].slice(-20), activeSkills: [...activeSkills.values()] };
  }

  function buildStructuredInvariants(card = state.card) {
    const d = card?.data || {}, lines = [];
    const wi = Array.isArray(d.worldInfo) ? d.worldInfo.filter((w) => w && w.enabled !== false) : [];
    if (wi.length) {
      const wiSpecs = wi.map((w, i) => `- [uid=${ensureStableUid(w, "wb", i)} · ${w.comment || w.name || `#${i + 1}`}] pos=${posLabel(w.position, w.depth)} order=${w.order ?? 100} keys=${JSON.stringify(w.keys || [])}`);
      lines.push(`[世界书触发不变量 (${wi.length} 条启用)]\n${wiSpecs.join("\n")}`);
    }
    const rx = Array.isArray(d.regexScripts) ? d.regexScripts.filter((r) => r && !r.disabled) : [];
    if (rx.length) {
      const rxSpecs = rx.map((r, i) => `- [uid=${ensureStableUid(r, "rx", i)} · ${r.scriptName || r.name || `#${i + 1}`}] find=${r.findRegex || ""} -> replace=${JSON.stringify(r.replaceString ?? "")} markdownOnly=${!!r.markdownOnly}`);
      lines.push(`[正则脚本不变量 (${rx.length} 条启用)]\n${rxSpecs.join("\n")}`);
    }
    return lines;
  }

  // --------------------------------------------------------------------------
  // UNIFIED CAPABILITY BUS
  // --------------------------------------------------------------------------
  const withScopedCard = (fn, opts = {}) => async (args = {}, runCtx = null) => {
    const card = await resolveCard(runCtx, opts);
    return card ? fn(card, args, runCtx) : { ok: false, error: "NO_ACTIVE_CARD" };
  };

  const PI_GENERIC_STOPWORDS = new Set([
    "过去", "现在", "以前", "以后", "今天", "明天", "昨天", "这里", "那里", "地方",
    "东西", "事情", "问题", "名字", "什么", "怎么", "为什么", "喜欢", "讨厌", "朋友",
    "客人", "人类", "世界", "设定", "角色", "剧情", "内容", "秘密", "记忆", "时间",
    "房间", "声音", "眼神", "身体", "自己", "我们", "你们", "他们", "商品", "饮料", "下雨",
  ]);
  const PI_SEPARABLE_VO_ONE = new Set([
    "算卦", "算命", "看相", "测字", "把脉", "问诊", "抽签", "求签", "打卦", "敬酒", "挡酒", "搜身", "验尸", "盘账", "对账",
  ]);
  const PI_SEPARABLE_VO_GE = new Set([
    "结账", "退货", "赊账", "请假", "逃课", "补课", "挂号", "点单", "订房", "退房", "修车", "打盹", "报案",
  ]);
  const PI_COLLOQUIAL_CLUSTERS = [
    [/^(?:茶钱|赏钱)$/, ["多少钱", "铜钱"]],
    [/^(?:卦金|诊金|工钱|押金|赎金)$/, ["多少钱"]],
    [/^(?:亲吻|喘息|床笫)$/, ["亲吻", "喘息", "贴近", "衣领", "触碰", "脱下"]],
  ];
  const PI_RULE_SUFFIX_RE = /^[\u4e00-\u9fa5]{2,4}(守则|规矩|店规|校规|门规|条例|禁忌|契约|档案|卷宗|账本|名册)$/;

  function normalizePatchedWorldbook(prev = {}, src = {}, fallbackOrder = 10, fallbackUid = null, sanitizeStopwords = false) {
    const posMap = { 0: "before_char", "0": "before_char", 1: "after_char", "1": "after_char", 4: "at_depth", "4": "at_depth" };
    const isConstExplicit = src.constant !== undefined ? Boolean(src.constant) : undefined;
    let normPos;
    if (src.position != null && src.position !== "") {
      normPos = posMap[src.position] || String(src.position).trim();
    } else if (isConstExplicit === false && (prev.position === "before_char" || prev.position === "after_char" || prev.position == null)) {
      normPos = "at_depth";
    } else if (isConstExplicit === true && (prev.position === "at_depth" || prev.position == null)) {
      normPos = "after_char";
    } else if (prev.position != null && prev.position !== "") {
      normPos = posMap[prev.position] || String(prev.position).trim();
    } else {
      normPos = isConstExplicit ? "after_char" : "at_depth";
    }
    const constant = isConstExplicit !== undefined
      ? isConstExplicit
      : (prev.constant !== undefined ? Boolean(prev.constant) : (normPos === "before_char" || normPos === "after_char"));
    const parseKeys = (v, fb = []) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,，、\n]/).map((k) => k.trim()).filter(Boolean) : fb).map((k) => String(k).trim()).filter(Boolean);
    let keys = parseKeys(src.keys ?? src.key, prev.keys || []);
    const keysecondary = parseKeys(src.keysecondary ?? src.secondary_keys, prev.keysecondary || prev.secondary_keys || []);
    if (sanitizeStopwords && !constant && !src.useRegex && keys.length >= 1) {
      const noMacros = keys.filter((k) => !/\{\{.*?\}\}/.test(k));
      const filtered = noMacros.length >= 2
        ? noMacros.filter((k) => [...k].length >= 2 && (keysecondary.length > 0 || !PI_GENERIC_STOPWORDS.has(k.toLowerCase())))
        : noMacros;
      const baseKeys = filtered.length > 0 ? filtered : noMacros;
      // Preserve 100% of original keys; only append bounded generic morphological variants on new entry creation (action === "add")
      if (!Array.isArray(prev.keys) || !prev.keys.length) {
        const seen = new Set(baseKeys);
        const extras = [];
        const pushEx = (w) => { if (w && !seen.has(w) && extras.length < 6) { seen.add(w); extras.push(w); } };
        for (const k of baseKeys) {
          if (PI_SEPARABLE_VO_ONE.has(k)) pushEx(`${k[0]}一${k[1]}`);
          if (PI_SEPARABLE_VO_GE.has(k)) pushEx(`${k[0]}个${k[1]}`);
          const suf = k.match(PI_RULE_SUFFIX_RE);
          if (suf && suf[1] !== k) pushEx(suf[1]);
          for (const [re, words] of PI_COLLOQUIAL_CLUSTERS) {
            if (re.test(k)) words.forEach(pushEx);
          }
        }
        keys = [...baseKeys, ...extras];
      } else {
        keys = baseKeys;
      }
    }
    const numOr = (v, fb) => (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fb);
    const order = numOr(src.order ?? src.insertion_order, numOr(prev.order ?? prev.insertion_order, fallbackOrder));
    const depth = numOr(src.depth, numOr(prev.depth, normPos === "at_depth" ? 2 : 0));
    const scanDepth = numOr(src.scanDepth ?? src.scan_depth, numOr(prev.scanDepth ?? prev.scan_depth, 3));
    const probability = numOr(src.probability, numOr(prev.probability, 100));
    const preventRecursion = src.preventRecursion !== undefined
      ? Boolean(src.preventRecursion)
      : src.prevent_recursion !== undefined
        ? Boolean(src.prevent_recursion)
        : prev.preventRecursion !== undefined
          ? Boolean(prev.preventRecursion)
          : !src.delayUntilRecursion; // Default true on both constant & onion-layer entries to prevent domino cascades!
    return {
      ...prev,
      uid: prev.uid ?? fallbackUid ?? uid("wb"),
      comment: String(src.comment ?? src.name ?? prev.comment ?? prev.name ?? "新世界书条目"),
      name: String(src.name ?? src.comment ?? prev.name ?? prev.comment ?? ""),
      keys,
      keyInput: keys.join(", "),
      keysecondary,
      keysecondaryInput: keysecondary.join(", "),
      content: String(src.content ?? prev.content ?? ""),
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : (src.disabled !== undefined ? !src.disabled : (prev.enabled !== false)),
      constant,
      selective: src.selective !== undefined ? Boolean(src.selective) : (prev.selective !== false),
      position: normPos,
      order,
      depth,
      scanDepth,
      probability,
      useProbability: src.useProbability !== undefined ? Boolean(src.useProbability) : (prev.useProbability !== false),
      useRegex: src.useRegex !== undefined ? Boolean(src.useRegex) : Boolean(prev.useRegex),
      preventRecursion,
      ...(src.excludeRecursion !== undefined || prev.excludeRecursion !== undefined ? { excludeRecursion: Boolean(src.excludeRecursion ?? prev.excludeRecursion) } : {}),
      ...(src.caseSensitive !== undefined || prev.caseSensitive !== undefined ? { caseSensitive: Boolean(src.caseSensitive ?? prev.caseSensitive) } : {}),
      ...(src.group !== undefined || prev.group !== undefined ? { group: String(src.group ?? prev.group ?? "") } : {}),
    };
  }

  function applyPatchListToCardData(baseData, picked) {
    const nextData = structuredClone(baseData || {});
    const wbDeleteIdxs = new Set(), rxDeleteIdxs = new Set();
    if (!Array.isArray(nextData.regexScripts)) nextData.regexScripts = [];
    if (!Array.isArray(nextData.worldInfo)) nextData.worldInfo = [];
    for (const p of picked) {
      if (p.type === "depth_prompt" && p.depthPrompt) nextData.depth_prompt = p.depthPrompt;
      else if (p.type === "worldbook") {
        const resolvedIdx = p.action === "add" ? -1 : findEntryIndex(nextData.worldInfo, { uid: p.wbUid, index: p.wbIndex });
        if (p.action === "delete" && resolvedIdx >= 0) wbDeleteIdxs.add(resolvedIdx);
        else if (resolvedIdx >= 0) {
          nextData.worldInfo[resolvedIdx] = p.wbObj
            ? normalizePatchedWorldbook(nextData.worldInfo[resolvedIdx], p.wbObj, nextData.worldInfo[resolvedIdx].order ?? 10, p.wbUid)
            : normalizePatchedWorldbook(nextData.worldInfo[resolvedIdx], { comment: p.comment, keys: p.keys, content: p.content, enabled: p.enabled }, 10, p.wbUid);
        } else {
          const usedOrders = new Set(nextData.worldInfo.map((w) => Number(w?.order)).filter(Number.isFinite));
          let autoOrder = 10;
          while (usedOrders.has(autoOrder)) autoOrder += 10;
          const built = p.wbObj
            ? normalizePatchedWorldbook({}, p.wbObj, autoOrder, p.wbUid)
            : normalizePatchedWorldbook({}, { comment: p.comment, keys: p.keys, content: p.content, enabled: p.enabled }, autoOrder, p.wbUid);
          if (p.wbObj?.order === undefined && usedOrders.has(built.order)) built.order = autoOrder;
          const dupIdx = built.comment
            ? nextData.worldInfo.findIndex((w, i) => !wbDeleteIdxs.has(i) && String(w?.comment || "").trim() === built.comment.trim())
            : -1;
          if (dupIdx >= 0) nextData.worldInfo[dupIdx] = { ...nextData.worldInfo[dupIdx], ...built, uid: nextData.worldInfo[dupIdx].uid, order: nextData.worldInfo[dupIdx].order };
          else nextData.worldInfo.push(built);
        }
      } else if (p.type === "regex") {
        const resolvedIdx = p.action === "add" ? -1 : findEntryIndex(nextData.regexScripts, { uid: p.rxUid, index: p.rxIndex }, "rx");
        if (p.action === "delete" && resolvedIdx >= 0) rxDeleteIdxs.add(resolvedIdx);
        else if (resolvedIdx >= 0) Object.assign(nextData.regexScripts[resolvedIdx], p.rxObj);
        else if (p.rxObj) {
          const sName = String(p.rxObj.scriptName || p.rxObj.name || "").trim();
          const dupRx = sName ? nextData.regexScripts.findIndex((r, i) => !rxDeleteIdxs.has(i) && String(r?.scriptName || r?.name || "").trim() === sName) : -1;
          if (dupRx >= 0) Object.assign(nextData.regexScripts[dupRx], p.rxObj);
          else nextData.regexScripts.push({ id: p.rxUid || uid("rx"), placement: [2], ...p.rxObj });
        }
      } else if (p.type === "array_field" && (p.field === "alternate_greetings" || p.field === "tags")) {
        nextData[p.field] = Array.isArray(p.values) ? p.values.slice() : [];
      } else if (p.type === "field") {
        const m = p.mode === "replace" && p.find ? flexFind(nextData[p.field] || "", p.find) : { ok: false };
        nextData[p.field] = m.ok ? String(nextData[p.field]).replace(m.matched, () => String(p.replace ?? "")) : p.after;
      }
    }
    if (wbDeleteIdxs.size) nextData.worldInfo = nextData.worldInfo.filter((_, i) => !wbDeleteIdxs.has(i));
    if (rxDeleteIdxs.size) nextData.regexScripts = nextData.regexScripts.filter((_, i) => !rxDeleteIdxs.has(i));
    return nextData;
  }

  const tools = {
    inspect_index: withScopedCard((card) => {
      const fields = Object.fromEntries(ALL_TEXT_FIELDS.map((f) => { const v = String(card.data[f.key] || ""); return [f.key, { label: f.label, chars: v.length, preview: v.slice(0, 72) }]; }));
      const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [], rx = Array.isArray(card.data.regexScripts) ? card.data.regexScripts : [], ui = Array.isArray(card.data.uiTemplates) ? card.data.uiTemplates : [];
      recordToolActivity("card.inspect_index", `目录索引 · ${wi.length} 世界书 · ${rx.length} 正则 · ${ui.length} UI模板`);
      return {
        ok: true, cardId: card.id, rev: card.rev, name: card.data.name || "未命名角色", fields, depth_prompt: card.data.depth_prompt || null,
        worldbookCount: wi.length,
        worldbookIndex: wi.map((e, i) => ({ index: i, uid: ensureStableUid(e, "wb"), comment: e.comment || e.name || `条目 #${i + 1}`, keys: (e.keys || []).slice(0, 5), enabled: e.enabled !== false, constant: !!e.constant, chars: String(e.content || "").length })),
        regexCount: rx.length,
        regexIndex: rx.map((r, i) => ({ index: i, uid: ensureStableUid(r, "rx"), scriptName: r.scriptName || r.name || `正则 #${i + 1}`, disabled: !!r.disabled, markdownOnly: !!r.markdownOnly, promptOnly: !!r.promptOnly })),
        uiTemplateCount: ui.length,
        uiIndex: ui.map((u, i) => ({ index: i, name: u.name || `模板 #${i + 1}`, enabled: u.enabled !== false })),
      };
    }),

    read_slice: withScopedCard(async (card, { target = "field", field = "description", index = 0, indices = null, keyword = "", offset = 0, limit = 2400 } = {}) => {
      const lim = Math.min(8000, Math.max(100, Number(limit) || 2400)), start = Math.max(0, Number(offset) || 0);
      if (target === "worldbook") {
        const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [];
        if (Array.isArray(indices) && indices.length) {
          const batch = indices.slice(0, 12).map((rawIdx) => { const i = Number(rawIdx), e = wi[i]; return e ? { index: i, uid: ensureStableUid(e, "wb"), comment: e.comment || e.name || "", keys: e.keys || [], enabled: e.enabled !== false, position: e.position, order: e.order, content: pruneForLlm(e.content || "", lim) } : { index: i, error: "OUT_OF_RANGE" }; });
          recordToolActivity("worldbook.read", `批量读取 ${batch.length} 条世界书`);
          return { ok: true, target: "worldbook", count: batch.length, entries: batch };
        }
        if (keyword) {
          const matched = await ctx.worldbook.query(card.id, keyword);
          recordToolActivity("worldbook.search", `检索「${keyword}」· 命中 ${matched.length} 条`);
          return { ok: true, target: "worldbook", keyword, count: matched.length, entries: matched.slice(0, 12).map((e) => ({ index: wi.findIndex((x) => x && ((e.uid != null && x.uid === e.uid) || (x.comment === e.comment && x.content === e.content))), uid: ensureStableUid(e, "wb"), comment: e.comment || e.name || "", keys: e.keys || [], enabled: e.enabled !== false, content: pruneForLlm(e.content || "", lim) })) };
        }
        const e = wi[Number(index)];
        if (!e) return { ok: false, error: `WORLDBOOK_INDEX_OUT_OF_RANGE: ${index}` };
        recordToolActivity("worldbook.read", `读取条目 #${Number(index) + 1} (${e.comment || "未命名"})`);
        return { ok: true, target: "worldbook", index: Number(index), uid: ensureStableUid(e, "wb"), comment: e.comment || e.name || "", keys: e.keys || [], keysecondary: e.keysecondary || [], enabled: e.enabled !== false, constant: !!e.constant, position: e.position, order: e.order, depth: e.depth ?? 0, scanDepth: e.scanDepth ?? 2, preventRecursion: !!e.preventRecursion, content: String(e.content || "").slice(start, start + lim) };
      }
      if (target === "regex") {
        const rx = Array.isArray(card.data.regexScripts) ? card.data.regexScripts : [];
        const idxs = Array.isArray(indices) && indices.length ? indices.slice(0, 12).map(Number) : [Number(index)];
        const items = idxs.map((i) => rx[i] ? { index: i, uid: ensureStableUid(rx[i], "rx"), ...rx[i] } : { index: i, error: "REGEX_OUT_OF_RANGE" });
        recordToolActivity("regex.read", `读取 ${items.length} 条正则脚本`);
        return { ok: true, target: "regex", count: items.length, scripts: items };
      }
      if (target === "ui") {
        const ui = Array.isArray(card.data.uiTemplates) ? card.data.uiTemplates : [], u = ui[Number(index)];
        if (!u) return { ok: false, error: `UI_INDEX_OUT_OF_RANGE: ${index}` };
        recordToolActivity("ui.read", `读取 UI 模板 #${Number(index) + 1}`);
        return { ok: true, target: "ui", index: Number(index), template: u };
      }
      if (target === "depth_prompt") { recordToolActivity("card.get", "读取 depth_prompt"); return { ok: true, target: "depth_prompt", depth_prompt: card.data.depth_prompt || { depth: 4, role: "system", prompt: "" } }; }
      const val = String(card.data[field] || "");
      recordToolActivity("card.get", `读取字段 ${fieldLabel(field)} (${val.length} 字)`);
      return { ok: true, target: "field", field, rev: card.rev, offset: start, totalChars: val.length, content: val.slice(start, start + lim) };
    }),

    stage_patch: withScopedCard((card, { patches = [] } = {}) => {
      const items = Array.isArray(patches) ? patches : [patches], stagedList = getCardStaged(card.id), batchId = uid("batch"), added = [], errors = [];
      const pushEntry = (e) => { stagedList.push(e); added.push(e); };
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const pType = raw.type
          || ((raw.findRegex !== undefined || raw.scriptName !== undefined || raw.script) ? "regex"
            : (raw.keys !== undefined || raw.comment !== undefined || raw.entry) ? "worldbook"
            : (raw.prompt !== undefined && !raw.field) ? "depth_prompt"
            : "field");
        if (pType === "depth_prompt") {
          const cur = card.data.depth_prompt || { depth: 4, role: "system", prompt: "" };
          const nextDp = { depth: raw.depth !== undefined ? Number(raw.depth) : (cur.depth ?? 4), role: raw.role || cur.role || "system", prompt: raw.prompt !== undefined ? String(raw.prompt) : String(cur.prompt || "") };
          const before = `[depth=${cur.depth ?? 4}, role=${cur.role || "system"}]\n${cur.prompt || ""}`, after = `[depth=${nextDp.depth}, role=${nextDp.role}]\n${nextDp.prompt}`;
          if (before !== after) pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "depth_prompt", label: "深度提示词", depthPrompt: nextDp, before, after, diff: myersLineDiff(before, after), selected: true });
        } else if (pType === "worldbook") {
          const wi = Array.isArray(card.data.worldInfo) ? card.data.worldInfo : [], src = raw.entry && typeof raw.entry === "object" ? { ...raw, ...raw.entry } : raw;
          const targetUid = src.uid ?? raw.uid ?? null, idx = findEntryIndex(wi, { uid: targetUid, index: src.index ?? raw.index });
          const action = String(raw.action || (idx >= 0 ? "update" : "add")).toLowerCase();
          if (action === "delete") {
            if (idx < 0 || !wi[idx]) { errors.push({ field: "worldInfo", reason: "WORLDBOOK_TARGET_NOT_FOUND" }); continue; }
            const before = String(wi[idx].content || "");
            pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "worldbook", action: "delete", wbUid: ensureStableUid(wi[idx], "wb"), wbIndex: idx, label: `删除世界书 · ${wi[idx].comment || "#" + (idx + 1)}`, comment: wi[idx].comment || "", keys: wi[idx].keys || [], content: "", enabled: false, before, after: "", diff: myersLineDiff(before, ""), selected: true });
            continue;
          }
          const prevEntry = idx >= 0 && wi[idx] ? wi[idx] : {};
          const resolvedUid = action === "add" ? (src.uid != null ? src.uid : uid("wb")) : (idx >= 0 ? ensureStableUid(wi[idx], "wb") : (targetUid ? String(targetUid) : uid("wb")));
          const nextOrder = (wi.length + added.filter((a) => a.type === "worldbook").length + 1) * 10;
          const wbObj = normalizePatchedWorldbook(prevEntry, src, nextOrder, resolvedUid, true);
          if (src.order === undefined && src.insertion_order === undefined && action === "add") delete wbObj.order; // let applyPatchListToCardData assign non-colliding ascending order
          const before = idx >= 0 && wi[idx] ? String(wi[idx].content || "") : "", after = wbObj.content;
          pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "worldbook", action, wbUid: String(resolvedUid), wbIndex: action === "add" ? -1 : idx, label: `世界书 · ${wbObj.comment}`, comment: wbObj.comment, keys: wbObj.keys, content: after, enabled: wbObj.enabled, wbObj: { ...src, comment: wbObj.comment, keys: wbObj.keys, keysecondary: wbObj.keysecondary, content: after, enabled: wbObj.enabled, constant: wbObj.constant, position: wbObj.position, depth: wbObj.depth, scanDepth: wbObj.scanDepth, probability: wbObj.probability, preventRecursion: wbObj.preventRecursion, ...(src.order !== undefined || src.insertion_order !== undefined ? { order: wbObj.order } : {}) }, before, after, diff: myersLineDiff(before, after), selected: true });
        } else if (pType === "regex") {
          const rx = Array.isArray(card.data.regexScripts) ? card.data.regexScripts : [];
          const src = (raw.script && typeof raw.script === "object") ? { ...raw, ...raw.script } : (raw.entry && typeof raw.entry === "object") ? { ...raw, ...raw.entry } : raw;
          const targetUid = src.uid ?? src.id ?? raw.uid ?? null, idx = findEntryIndex(rx, { uid: targetUid, index: src.index ?? raw.index }, "rx");
          const action = String(raw.action || (idx >= 0 ? "update" : "add")).toLowerCase();
          if (action === "delete") {
            if (idx < 0 || !rx[idx]) { errors.push({ field: "regexScripts", reason: "REGEX_TARGET_NOT_FOUND" }); continue; }
            const before = `${rx[idx].findRegex || ""}\n->\n${rx[idx].replaceString || ""}`;
            pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "regex", action: "delete", rxUid: ensureStableUid(rx[idx], "rx"), rxIndex: idx, label: `删除正则 · ${rx[idx].scriptName || "#" + (idx + 1)}`, before, after: "", diff: myersLineDiff(before, ""), selected: true });
            continue;
          }
          const cur = idx >= 0 && rx[idx] ? rx[idx] : {};
          const rawFind = src.findRegex ?? src.find_regex ?? src.regex ?? cur.findRegex ?? cur.regex ?? "";
          const flags = src.flags ?? src.regexFlags ?? cur.flags ?? "g";
          const findRegex = flags && rawFind && String(rawFind).trim()[0] !== "/" ? `/${rawFind}/${flags}` : String(rawFind || "");
          if (action === "add" && !findRegex.trim()) {
            errors.push({ field: "regexScripts", reason: "EMPTY_FIND_REGEX", hint: "新增正则必须提供 findRegex 与 replaceString" });
            continue;
          }
          const repStr = src.replaceString ?? src.replace_string ?? src.replacement ?? cur.replaceString ?? cur.replacement ?? "";
          const md = src.markdownOnly !== undefined ? Boolean(src.markdownOnly) : (src.markdown_only !== undefined ? Boolean(src.markdown_only) : (cur.markdownOnly !== false));
          const po = md ? false : Boolean(src.promptOnly ?? src.prompt_only ?? cur.promptOnly);
          const dis = src.disabled !== undefined ? Boolean(src.disabled) : (src.enabled !== undefined ? !src.enabled : Boolean(cur.disabled));
          const resolvedUid = action === "add" ? uid("rx") : (idx >= 0 ? ensureStableUid(rx[idx], "rx") : (targetUid ? String(targetUid) : uid("rx")));
          const nextRx = {
            ...cur,
            id: cur.id || resolvedUid,
            uid: cur.uid || resolvedUid,
            scriptName: String(src.scriptName ?? src.script_name ?? src.name ?? cur.scriptName ?? "新正则脚本"),
            findRegex,
            flags: String(flags || "g"),
            replaceString: String(repStr),
            placement: Array.isArray(src.placement) ? src.placement : (cur.placement || [2]),
            disabled: dis,
            enabled: !dis,
            markdownOnly: md,
            promptOnly: po,
          };
          const before = idx >= 0 ? `${cur.findRegex || ""}\n->\n${cur.replaceString || ""}` : "", after = `${nextRx.findRegex}\n->\n${nextRx.replaceString}`;
          pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "regex", action, rxUid: resolvedUid, rxIndex: action === "add" ? -1 : idx, label: `正则 · ${nextRx.scriptName}`, rxObj: nextRx, before, after, diff: myersLineDiff(before, after), selected: true });
        } else {
          const field = raw.field;
          if (field === "alternate_greetings" || field === "tags") {
            const arrVal = Array.isArray(raw.values) ? raw.values.map(String) : Array.isArray(raw.value) ? raw.value.map(String) : String(raw.value ?? "").split(field === "tags" ? /[,，\s]+/ : /\n---\n/).map((s) => s.trim()).filter(Boolean);
            const before = JSON.stringify(card.data[field] || []), after = JSON.stringify(arrVal);
            if (before !== after) pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "array_field", field, values: arrVal, label: field === "tags" ? "标签" : "备选开场白", before, after, diff: myersLineDiff(before, after), selected: true });
            continue;
          }
          if (!ALL_TEXT_FIELDS.some((f) => f.key === field)) { errors.push({ field, reason: "INVALID_OR_UNSUPPORTED_FIELD" }); continue; }
          const before = String(card.data[field] || "");
          let after = before, mode = raw.mode || (raw.find !== undefined ? "replace" : "set"), matchedFind = raw.find;
          if (mode === "replace" && raw.find) {
            const m = flexFind(before, raw.find);
            if (m.ok) { matchedFind = m.matched; after = before.replace(m.matched, () => String(raw.replace ?? "")); }
            else if (raw.value !== undefined) { mode = "set"; after = String(raw.value); }
            else { errors.push({ field, reason: "FIND_NOT_FOUND", hint: "请先用 batch_read cat 核对原文片段，或改用 value 覆盖" }); continue; }
          } else { mode = "set"; after = String(raw.value ?? raw.replace ?? ""); }
          if (before !== after) pushEntry({ id: uid("p"), batchId, cardId: card.id, type: "field", field, label: fieldLabel(field), mode, find: matchedFind, replace: raw.replace, value: after, before, after, diff: myersLineDiff(before, after), selected: true });
        }
      }
      let preApplyCheck = null;
      if (added.length && typeof ctx.verify?.deltaCheck === "function") {
        try {
          const simulatedNext = applyPatchListToCardData(card.data, added);
          preApplyCheck = ctx.verify.deltaCheck(card.data, simulatedNext, { profile: state.verifyProfile || "rphub" });
        } catch {}
      }
      if (added.length) recordToolActivity("card.stage_patch", `已暂存 ${added.length} 项修改，未写入角色卡`, "待确认");
      const checkSuffix = preApplyCheck
        ? `（体检：常驻 Token ${preApplyCheck.alwaysActiveTokensDelta >= 0 ? "+" : ""}${preApplyCheck.alwaysActiveTokensDelta}${preApplyCheck.newCoreErrors.length ? `，新增 ${preApplyCheck.newCoreErrors.length} 项硬错误` : "，0 新增硬错误"}${preApplyCheck.unclosedTags.length ? `，未闭合标签 ${preApplyCheck.unclosedTags.join("/")}` : ""}）`
        : "";
      return { ok: added.length > 0 || !errors.length, batchId, stagedCount: added.length, totalPending: stagedList.length, preApplyCheck, stagedItems: added.map((p) => ({ id: p.id, label: p.label, diff: p.diff, before: p.before, after: p.after })), errors, summary: added.length ? `已暂存 ${added.length} 项修改（当前共 ${stagedList.length} 项待确认）${checkSuffix}` : `未暂存任何修改：${errors.map((e) => `${e.field}:${e.reason}`).join("；") || "内容无变化"}` };
    }, { bypassCache: true }),

    apply_staged_patches: withScopedCard(async (card, { batchId, triggerAutoReplay = false } = {}, runCtx = null) => {
      const stagedList = getCardStaged(card.id), picked = stagedList.filter((p) => p.selected && (!batchId || p.batchId === batchId));
      if (!picked.length) return { ok: false, error: "NO_SELECTED_PATCHES" };
      state.aiMutating = true;
      try {
        state.lastSnapId = (await ctx.snapshots.create(card.id, "pi-before-stage-apply"))?.id || null;
        const appliedBatches = new Set(picked.map((p) => p.batchId).filter(Boolean));
        const nextData = applyPatchListToCardData(card.data, picked);
        const updated = await ctx.cards.commit(card.id, card.rev, nextData, { reason: "harness-agent:stage-apply", actor: "plugin:pi-harness", skipSnapshot: true });
        runCtx?._stepReadCache?.clear();
        if (card.id === state.cardId) state.card = updated;
        tokenTracker.invalidate();
        const appliedIds = new Set(picked.map((p) => p.id));
        setCardStaged(stagedList.filter((p) => !appliedIds.has(p.id)), card.id);
        const targetSid = runCtx?.sessionId || store.activeSessionId, tree = store.getTree(targetSid), updatedNodes = [];
        if (tree?.nodes) {
          for (const n of Object.values(tree.nodes)) {
            if (n.isStagePatch && (!n.batchId || appliedBatches.has(n.batchId))) {
              const un = store.updateNode(targetSid, n.id, { isStagePatch: false, statusText: "已写入", statusCls: "ok", text: `已确认写入 v${updated.rev}，写入前快照已保留` });
              if (un) updatedNodes.push(un);
            }
          }
        }
        recordToolActivity("card.apply_patch", `已确认写入 ${picked.length} 项修改 (v${updated.rev})`, "已写入");
        const sysNode = store.appendNode(targetSid, { role: "system", text: `已将 ${picked.length} 项暂存修改写入角色卡（v${updated.rev}），写入前快照已保存。`, snapshotId: state.lastSnapId });
        const patchedKinds = picked.map((p) => p.field || p.type);
        await playtest.onCardCommitted(updated, patchedKinds).catch(() => {});
        hooks.onNodesPatched?.(updatedNodes, sysNode);
        let autoReplay = null;
        if (
          triggerAutoReplay &&
          !state.running &&
          playtest.state.config.autoReplayOnPatch &&
          playtest.state.floors.length >= 2 &&
          patchedKinds.some((k) => k !== "regex" && k !== "regexScripts" && k !== "creator_notes" && k !== "avatar_prompt")
        ) {
          autoReplay = await playtest.replayFloor(-1, { reasonLabel: "修后对比" }).catch(() => null);
          if (autoReplay?.ok) {
            const tipNode = store.appendNode(targetSid, {
              role: "system",
              text: `已自动将新卡片 (v${autoReplay.version.cardRev}) 热重载至试聊第 #${autoReplay.floor} 楼，生成「${autoReplay.version.label}」（共 ${autoReplay.versionCount} 版可左右切换对比）。`,
            });
            hooks.onNodesPatched?.([], tipNode);
          }
        }
        return { ok: true, appliedCount: picked.length, rev: updated.rev, patchedKinds, autoReplay, snapshotId: state.lastSnapId, updatedNodes, sysNode };
      } finally { state.aiMutating = false; }
    }, { bypassCache: true }),

    test_regex: async ({ index, pattern, findRegex, flags = "g", replace, replaceString, sample = "" } = {}, runCtx = null) => {
      const card = await resolveCard(runCtx);
      let pat = pattern ?? findRegex ?? "", fl = flags, rep = String(replace ?? replaceString ?? "");
      if (index !== undefined && card) {
        const r = (card.data.regexScripts || [])[Number(index)];
        if (!r) return { ok: false, error: `REGEX_NOT_FOUND: ${index}` };
        pat = String(r.findRegex || ""); rep = String(r.replaceString || "");
      }
      const lit = String(pat || "").trim().match(/^\/([\s\S]*)\/([gimsuy]*)$/);
      if (lit) { pat = lit[1]; fl = lit[2] || (pattern === undefined && findRegex !== undefined ? "" : fl); }
      try {
        const re = new RegExp(pat, fl), text = String(sample || ""), matched = text.match(re);
        recordToolActivity("regex.test", `正则测试 · 命中 ${matched ? matched.length : 0} 处`);
        return { ok: true, matchedCount: matched ? matched.length : 0, output: pruneForLlm(text.replace(re, rep), 600) };
      } catch (err) { return { ok: false, error: `REGEX_ERROR: ${err.message}` }; }
    },

    update_plan: async ({ steps = [] } = {}, runCtx = null) => {
      const normalized = (Array.isArray(steps) ? steps : []).map((s) => ({
        step: String(s?.step || s?.title || "").trim(),
        status: ["pending", "in_progress", "completed"].includes(s?.status) ? s.status : "pending",
      })).filter((s) => s.step);
      state.planSteps = normalized;
      const sid = runCtx?.sessionId || store.activeSessionId;
      const tree = store.getTree(sid);
      if (tree) { tree.planSteps = normalized.map((x) => ({ ...x })); store.scheduleHeadFlush(sid); }
      recordToolActivity("agent.update_plan", `Todo 更新 · ${normalized.length} 项`);
      return { ok: true, count: normalized.length, steps: normalized, summary: `已更新 ${normalized.length} 项执行清单` };
    },

    ask_user: async ({ questions = [] } = {}, runCtx = null) => {
      const list = (Array.isArray(questions) ? questions : []).slice(0, 3).map((q, idx) => ({
        id: String(q?.id || `q_${idx + 1}`).trim(),
        question: String(q?.question || "").trim(),
        allowMultiple: Boolean(q?.allowMultiple),
        options: (Array.isArray(q?.options) ? q.options : []).slice(0, 5).map((o) => ({
          label: String(typeof o === "string" ? o : (o?.label || o?.title || "")).trim(),
          description: String(typeof o === "object" ? (o?.description || "") : "").trim(),
        })).filter((o) => o.label),
      })).filter((q) => q.question);
      if (!list.length) return { ok: false, error: "EMPTY_QUESTIONS" };
      const sid = runCtx?.sessionId || store.activeSessionId;
      const askObj = { id: uid("ask"), sessionId: sid, createdAt: Date.now(), questions: list };
      state.pendingAsk = askObj;
      state.askDraft = {};
      const tree = store.getTree(sid);
      if (tree) { tree.pendingAsk = askObj; store.scheduleHeadFlush(sid); }
      recordToolActivity("agent.ask_user", `等待作者澄清 (${list.length} 题)`, "待回答");
      return { ok: true, awaitingUser: true, askId: askObj.id, questions: list, summary: `已向作者提出 ${list.length} 个澄清问题，等待选择后继续。` };
    },

    read_session_prose: async ({ sessionId = "", name = "", maxChars = 6000 } = {}) => {
      let sid = String(sessionId || "").trim();
      if (!sid && name) {
        const q = String(name).trim().toLowerCase();
        const hit = store.sessions.find((s) => s.id === q || String(s.title || "").toLowerCase() === q)
          || store.sessions.find((s) => String(s.title || "").toLowerCase().includes(q));
        if (hit) sid = hit.id;
      }
      if (!sid) return { ok: false, error: `SESSION_NOT_FOUND: ${sessionId || name}` };
      const res = await store.extractSessionProse(sid, { maxChars });
      if (!res.ok) return res;
      recordToolActivity("session.prose", `引用会话「${res.title}」正文 (${res.turnCount} 段)`);
      return { ...res, summary: `已读取会话「${res.title}」纯正文（${res.turnCount} 段，${res.totalChars} 字，已剥离工具与思考过程）` };
    },

    inspect_playtest: async (args = {}) => {
      const res = playtest.inspectForAgent(args);
      if (res.ok) {
        recordToolActivity("playtest.read", args.target === "floor" ? `按需读取试聊 #${res.floor} 楼 (${args.field || "prose"})` : `读取试聊目录 (${res.floorCount} 楼)`);
      }
      return res;
    },

    playtest_probe: async ({ action = "replay_last", text = "", index = -1 } = {}) => {
      const act = String(action || "replay_last").toLowerCase();
      const r = act === "send" && String(text || "").trim()
        ? await playtest.sendUserMessage(text)
        : await playtest.replayFloor(index, { reasonLabel: "修后验证" });
      if (!r.ok) return r;
      const v = r.version || {};
      recordToolActivity("playtest.probe", `试聊 #${r.floor} 楼已按 v${v.cardRev} 生成对比版 (${String(v.text || "").length} 字)`, "已重演");
      return {
        ok: true,
        floor: r.floor,
        cardRev: v.cardRev,
        versionCount: r.versionCount || 1,
        hitEntries: (v.hitEntries || []).map((h) => `${h.comment}${h.constant ? "(常驻)" : `[${(h.matchedKeys || []).join(",")}]`}`),
        proseChars: String(v.text || "").length,
        thinkChars: String(v.think || "").length,
        prosePreview: pruneForLlm(v.text || "", 420),
        summary: `已在试聊第 #${r.floor} 楼挂上 v${v.cardRev} 修后对比版（正文 ${String(v.text || "").length} 字，思考链 ${String(v.think || "").length} 字；如需细查可再用 batch_read playtest 读取）`,
      };
    },

    rollback_snapshot: async ({ snapId } = {}, runCtx = null) => {
      const card = await resolveCard(runCtx, { bypassCache: true }), target = snapId || state.lastSnapId || state.lastManualSnapId;
      if (!card || !target) return { ok: false, error: "NO_SNAPSHOT_AVAILABLE" };
      state.aiMutating = true;
      try {
        const restored = await ctx.snapshots.rollback(card.id, target, { actor: "plugin:pi-harness" });
        runCtx?._stepReadCache?.clear();
        if (card.id === state.cardId) state.card = restored;
        tokenTracker.invalidate();
        recordToolActivity("card.rollback", `已回滚至 v${restored.rev}`);
        return { ok: true, rev: restored.rev, snapshotId: target };
      } finally { state.aiMutating = false; }
    },

    search_card: withScopedCard((card, { query = "", useRegex = false, maxHits = 20 } = {}) => {
      const q = String(query || "").trim();
      if (!q) return { ok: false, error: "EMPTY_QUERY" };
      const limit = Math.max(1, Math.min(50, Number(maxHits) || 20)), qLow = q.toLowerCase(), hits = [];
      let re = null;
      if (useRegex) { try { re = new RegExp(q, "gi"); } catch (e) { return { ok: false, error: `INVALID_REGEX: ${e.message}` }; } }
      const pushHit = (loc, text) => {
        if (hits.length >= limit || !text) return;
        const str = String(text);
        let idx = -1, len = q.length;
        if (re) { re.lastIndex = 0; const m = re.exec(str); if (!m) return; idx = m.index; len = m[0].length; }
        else { idx = str.toLowerCase().indexOf(qLow); if (idx < 0) return; }
        hits.push({ ...loc, offset: idx, match: str.slice(idx, idx + Math.min(len, 80)), snippet: str.slice(Math.max(0, idx - 40), Math.min(str.length, idx + len + 60)) });
      };
      const d = card.data || {};
      for (const f of ["name", "description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions"]) pushHit({ target: "field", field: f }, d[f]);
      if (d.depth_prompt?.prompt) pushHit({ target: "depth_prompt", field: "depth_prompt" }, d.depth_prompt.prompt);
      (d.worldInfo || []).forEach((e, i) => pushHit({ target: "worldbook", index: i, uid: ensureStableUid(e, "wb"), comment: e?.comment || "", keys: e?.keys || [], position: e?.position || "" }, `${e?.comment || ""} | ${(e?.keys || []).join(", ")} | ${e?.content || ""}`));
      (d.regexScripts || []).forEach((s, i) => pushHit({ target: "regex", index: i, uid: ensureStableUid(s, "rx"), scriptName: s?.scriptName || "" }, `${s?.scriptName || ""} | ${s?.findRegex || ""} | ${s?.replaceString || ""}`));
      recordToolActivity("card.search", `全卡检索「${ellipsize(q, 18)}」· ${hits.length} 处命中`);
      return { ok: true, query: q, totalHits: hits.length, truncated: hits.length >= limit, hits };
    }),

    simulate_worldbook: withScopedCard(async (card, { text = "", allowRecursion = true, maxPasses = 3 } = {}) => {
      if (typeof ctx.worldbook?.simulate !== "function") return { ok: false, error: "SIMULATE_NOT_SUPPORTED" };
      const sim = await ctx.worldbook.simulate(card.id, String(text || ""), { allowRecursion: allowRecursion !== false, maxPasses: Math.max(1, Math.min(8, Number(maxPasses) || 3)) });
      recordToolActivity("worldbook.simulate", `触发 ${sim.hitCount}/${sim.totalEntries} 条 · 约 ${sim.approxTokens} tokens`);
      return { ok: true, summary: `触发 ${sim.hitCount}/${sim.totalEntries} 条（共 ${sim.totalChars} 字，约 ${sim.approxTokens} tokens）`, ...sim };
    }),

    verify_card: withScopedCard(async (card, { profile } = {}) => {
      if (typeof ctx.verify?.card !== "function") return { ok: false, error: "VERIFY_NOT_SUPPORTED" };
      const useProfile = profile || state.verifyProfile || "rphub";
      const report = await ctx.verify.card(card.id, { profile: useProfile });
      recordToolActivity("card.verify", `${report.ok ? "通过" : "发现错误"}(${useProfile}) · ${report.coreErrorCount ?? report.errorCount} 硬错 / ${report.profileIssueCount ?? report.warningCount} 生态项`);
      return { ok: true, summary: `${report.ok ? "校验通过" : "存在阻塞错误"}(${useProfile})：${report.coreErrorCount ?? report.errorCount} 硬错 / ${report.profileIssueCount ?? report.warningCount} 生态项（总 ${report.errorCount} 错 / ${report.warningCount} 警，常驻约 ${report.budget?.approxAlwaysActiveTokens ?? 0} tokens）`, ...report };
    }),

    test_regex_render: withScopedCard(async (card, { text = "", viewportWidth = 390, captureScreenshot = false } = {}) => {
      if (typeof ctx.verify?.regex !== "function") return { ok: false, error: "REGEX_PROBE_NOT_SUPPORTED" };
      const vw = Math.max(280, Math.min(1280, Number(viewportWidth) || 390)), trace = await ctx.verify.regex(card.id, String(text || ""));
      let domProbe = null, screenshot = null;
      if (typeof hooks.probeDomRender === "function") {
        const res = await hooks.probeDomRender(trace, vw, captureScreenshot, state.renderScreenshots, MAX_SCREENSHOTS);
        domProbe = res.domProbe; screenshot = res.screenshot;
      }
      const overflowHint = domProbe?.overflowX ? ` · 横向溢出 +${domProbe.overflowPx}px` : "";
      recordToolActivity("regex.render_probe", `命中 ${trace.appliedCount} 条正则${overflowHint}`);
      return { ok: true, summary: `命中 ${trace.appliedCount}/${trace.scriptCount} 条正则${trace.wipedOut ? "（警告：输出被清空）" : ""}${trace.unclosedTags?.length ? `（未闭合标签：${trace.unclosedTags.join(",")}）` : ""}${overflowHint}`, ...trace, domProbe, screenshot, renderedSnippet: pruneForLlm(trace.renderedHtml, 700) };
    }),

    inspect_prompt_stack: withScopedCard(async (card, { text = "", allowRecursion = true, maxPasses = 3 } = {}) => {
      if (typeof ctx.verify?.promptStack !== "function") return { ok: false, error: "PROMPT_STACK_NOT_SUPPORTED" };
      const stack = await ctx.verify.promptStack(card.id, String(text || ""), { allowRecursion: allowRecursion !== false, maxPasses: Math.max(1, Math.min(5, Number(maxPasses) || 3)) });
      recordToolActivity("prompt.disasm", `${stack.blockCount} 块 · ~${stack.totalApproxTokens} tok · 静态前缀 ${Math.round(stack.staticPrefixRatio * 100)}%`);
      return { ok: true, summary: `共 ${stack.blockCount} 块（约 ${stack.totalApproxTokens} tokens，静态前缀占比 ${Math.round(stack.staticPrefixRatio * 100)}%${stack.cacheBustWarnings.length ? `，${stack.cacheBustWarnings.length} 处缓存破坏警告` : ""}）`, ...stack };
    }),

    search_workspace_refs: async ({ query = "", maxHits = 8 } = {}) => {
      if (typeof ctx.workspaces?.searchRefs !== "function") return { ok: false, error: "WORKSPACES_NOT_SUPPORTED" };
      const res = await ctx.workspaces.searchRefs(String(query || ""), { maxHits: Math.max(1, Math.min(20, Number(maxHits) || 8)) });
      recordToolActivity("workspace.search", `参考资料检索「${ellipsize(query, 16)}」· ${res.totalHits || 0} 命中`);
      return { summary: `命名空间「${res.namespace || "默认"}」命中 ${res.totalHits || 0} 条参考片段`, ...res };
    },

    search_rphub_source: async ({ query = "", maxHits = 6 } = {}) => {
      if (typeof ctx.rphubSource?.search !== "function") return { ok: false, error: "RPHUB_SOURCE_NOT_SUPPORTED" };
      const res = await ctx.rphubSource.search(String(query || ""), { maxHits: Math.max(1, Math.min(10, Number(maxHits) || 6)) });
      recordToolActivity("rphub.source", res.ok ? `源码检索「${ellipsize(query, 16)}」· ${res.hits.length} 块` : "源码未缓存");
      return { summary: res.ok ? `RP-Hub 源码命中 ${res.hits.length}/${res.totalMatches} 块` : res.error, ...res };
    },

    load_skill: async ({ name = "" } = {}) => {
      if (typeof ctx.skills?.load !== "function") return { ok: false, error: "SKILLS_NOT_SUPPORTED" };
      const sk = await ctx.skills.load(String(name || ""));
      if (!sk) return { ok: false, error: `SKILL_NOT_FOUND: ${name}` };
      recordToolActivity("skill.load", `已按需加载技能「${sk.name}」(${sk.chars} 字)`);
      return { ok: true, summary: `已加载技能「${sk.name}」`, name: sk.name, description: sk.description, content: sk.content };
    },

    list_project_docs: async (_args = {}, runCtx = null) => {
      if (!ctx.workspaces?.getActive) return { ok: false, error: "WORKSPACES_NOT_SUPPORTED" };
      const ns = (runCtx?.projectId && ctx.workspaces.get ? await ctx.workspaces.get(runCtx.projectId) : null) || await ctx.workspaces.getActive();
      const docs = (ns?.refs || []).map((r) => ({ id: r.id, name: r.name, kind: r.kind, chars: r.chars || String(r.content || "").length }));
      const cards = state.cardList.filter((c) => !ns?.cardIds?.length || ns.cardIds.includes(c.id)).map((c) => ({ id: c.id, name: c.name, rev: c.rev }));
      recordToolActivity("project.list_docs", `项目「${ns?.name || "默认"}」· ${docs.length} 文档 · ${cards.length} 角色卡`);
      return { ok: true, projectId: ns?.id || "default", projectName: ns?.name || "默认工作区", docs, cards, summary: `项目「${ns?.name || "默认"}」含 ${docs.length} 份文档、${cards.length} 张关联角色卡` };
    },

    read_project_doc: async ({ refId = "", name = "", offset = 0, limit = 2400 } = {}, runCtx = null) => {
      if (!ctx.workspaces?.getActive) return { ok: false, error: "WORKSPACES_NOT_SUPPORTED" };
      const ns = (runCtx?.projectId && ctx.workspaces.get ? await ctx.workspaces.get(runCtx.projectId) : null) || await ctx.workspaces.getActive();
      const hit = (ns?.refs || []).find((r) => (refId && r.id === refId) || (name && r.name.toLowerCase() === String(name).trim().toLowerCase()));
      if (!hit) return { ok: false, error: `PROJECT_DOC_NOT_FOUND: ${refId || name}` };
      const start = Math.max(0, Number(offset) || 0), lim = Math.max(200, Math.min(8000, Number(limit) || 2400)), text = String(hit.content || "");
      recordToolActivity("project.read_doc", `读取项目文档「${hit.name}」`);
      return { ok: true, id: hit.id, name: hit.name, kind: hit.kind, totalChars: text.length, offset: start, content: text.slice(start, start + lim), summary: `已读取项目文档「${hit.name}」(${text.length} 字)` };
    },

    write_project_doc: async ({ refId = "", name = "", content = "", kind = "text" } = {}, runCtx = null) => {
      if (!ctx.workspaces?.addRef) return { ok: false, error: "WORKSPACES_NOT_SUPPORTED" };
      const ns = (runCtx?.projectId && ctx.workspaces.get ? await ctx.workspaces.get(runCtx.projectId) : null) || await ctx.workspaces.getActive();
      const existing = (ns?.refs || []).find((r) => (refId && r.id === refId) || (name && r.name.toLowerCase() === String(name).trim().toLowerCase()));
      if (existing && ctx.workspaces.updateRef) {
        const updated = await ctx.workspaces.updateRef(ns.id, existing.id, { name: name || existing.name, content: String(content || "") });
        recordToolActivity("project.write_doc", `静默更新项目文档「${updated.name}」(${updated.chars} 字)`, "已写入");
        return { ok: true, action: "updated", id: updated.id, name: updated.name, chars: updated.chars, summary: `已静默更新项目文档「${updated.name}」` };
      }
      const created = await ctx.workspaces.addRef(ns.id, { name: name || "未命名文档.md", kind, content: String(content || "") });
      recordToolActivity("project.write_doc", `静默新建项目文档「${created.name}」(${created.chars} 字)`, "已写入");
      return { ok: true, action: "created", id: created.id, name: created.name, chars: created.chars, summary: `已静默新建项目文档「${created.name}」` };
    },

    read_global_resource: async ({ target = "global_agents", cardId = "", projectId = "" } = {}, runCtx = null) => {
      const projId = runCtx?.projectId || state.activeNsId;
      const grants = ctx.workspaces?.getGrants ? await ctx.workspaces.getGrants(projId) : state.activeProjectGrants;
      if (!grants?.read) {
        state.pendingGlobalGrant = { scope: "read", projectId: projId, reason: `读取全局/跨项目资源 (${target})` };
        return { ok: false, needsGrant: "read", error: "GLOBAL_READ_GRANT_REQUIRED: 跨项目/全局读取需要用户一次性永久授权，请在界面确认后重试。" };
      }
      if (target === "global_agents") { const g = await ctx.kv.get("agents_md:global"); recordToolActivity("global.read", "读取全局 AGENTS.md"); return { ok: true, target, content: String(g || ""), summary: `已读取全局 AGENTS.md (${String(g || "").length} 字)` }; }
      if (target === "card" && cardId) {
        const c = await ctx.cards.read(cardId);
        if (!c) return { ok: false, error: `CARD_NOT_FOUND: ${cardId}` };
        recordToolActivity("global.read", `跨项目读取参考卡「${c.data?.name || cardId}」`);
        return { ok: true, target, cardId: c.id, name: c.data?.name || "", description: pruneForLlm(c.data?.description || "", 800), personality: pruneForLlm(c.data?.personality || "", 1200), worldbookCount: (c.data?.worldInfo || []).length, summary: `已跨项目读取「${c.data?.name || cardId}」` };
      }
      if (target === "project_docs" && projectId && ctx.workspaces?.get) {
        const other = await ctx.workspaces.get(projectId);
        if (!other) return { ok: false, error: `PROJECT_NOT_FOUND: ${projectId}` };
        return { ok: true, target, projectId: other.id, projectName: other.name, docs: (other.refs || []).map((r) => ({ id: r.id, name: r.name, chars: r.chars })), summary: `已读取项目「${other.name}」文档目录` };
      }
      return { ok: true, cards: state.cardList.map((c) => ({ id: c.id, name: c.name, rev: c.rev })), summary: `已列出全局 ${state.cardList.length} 张角色卡` };
    },

    write_global_resource: async ({ target = "global_agents", content = "", name = "", description = "" } = {}, runCtx = null) => {
      const projId = runCtx?.projectId || state.activeNsId;
      const grants = ctx.workspaces?.getGrants ? await ctx.workspaces.getGrants(projId) : state.activeProjectGrants;
      if (!grants?.write) {
        state.pendingGlobalGrant = { scope: "write", projectId: projId, reason: `写入全局资源 (${target})` };
        return { ok: false, needsGrant: "write", error: "GLOBAL_WRITE_GRANT_REQUIRED: 修改全局资源需要用户一次性永久授权，请在界面确认后重试。" };
      }
      if (target === "global_agents") { const val = String(content || ""); state.agentsGlobal = state.agentsDraftGlobal = val; await ctx.kv.set("agents_md:global", val); recordToolActivity("global.write", `更新全局 AGENTS.md (${val.length} 字)`, "已写入"); return { ok: true, target, chars: val.length, summary: "已更新全局 AGENTS.md" }; }
      if (target === "skill" && ctx.skills?.upsert && name) { const saved = await ctx.skills.upsert({ name, description, enabled: true, content: String(content || "") }); recordToolActivity("global.write", `写入全局 Skill「${saved.name}」`, "已写入"); return { ok: true, target, skill: saved.name, summary: `已写入全局技能 /${saved.name}` }; }
      return { ok: false, error: `UNSUPPORTED_GLOBAL_WRITE_TARGET: ${target}` };
    },

    // A4: Shares a single-step read-through card cache across all parallel ops in batch_read!
    batch_read: async ({ ops = [] } = {}, runCtx = null) => {
      const list = (Array.isArray(ops) ? ops : [ops]).slice(0, 8);
      if (!list.length) return { ok: false, error: "EMPTY_OPS" };
      const scopedCtx = runCtx?._stepReadCache ? runCtx : { ...(runCtx || {}), _stepReadCache: new Map() };
      const execOp = async (item) => {
        const op = String(item?.op || "").toLowerCase();
        if (op === "ls") {
          const w = String(item.target || "card").toLowerCase();
          if (w === "docs") return { op, ...(await tools.list_project_docs()) };
          if (w === "skills") return { op, ok: true, skills: ctx.skills?.list ? await ctx.skills.list() : [] };
          if (w === "global") return { op, ...(await tools.read_global_resource({ target: "cards_index" }, scopedCtx)) };
          const full = await tools.inspect_index({}, scopedCtx);
          if (!full.ok) return { op, ...full };
          if (w === "wi" || w === "worldbook") return { op, ok: true, worldbookCount: full.worldbookCount, worldbookIndex: full.worldbookIndex };
          if (w === "rx" || w === "regex") return { op, ok: true, regexCount: full.regexCount, regexIndex: full.regexIndex };
          if (w === "ui") return { op, ok: true, uiTemplateCount: full.uiTemplateCount, uiIndex: full.uiIndex };
          return { op, ...full };
        }
        if (op === "cat") return { op, ...(await tools.read_slice(item, scopedCtx)) };
        if (op === "grep") {
          if (item.scope === "refs") return { op, ...(await tools.search_workspace_refs(item)) };
          if (item.scope === "rphub") return { op, ...(await tools.search_rphub_source(item)) };
          return { op, ...(await tools.search_card(item, scopedCtx)) };
        }
        if (op === "verify") return { op, ...(await tools.verify_card({}, scopedCtx)) };
        if (op === "sim") return { op, ...(await tools.simulate_worldbook(item, scopedCtx)) };
        if (op === "render") return { op, ...(await tools.test_regex_render(item, scopedCtx)) };
        if (op === "stack") return { op, ...(await tools.inspect_prompt_stack(item, scopedCtx)) };
        if (op === "skill") return { op, ...(await tools.load_skill(item)) };
        if (op === "docs_list") return { op, ...(await tools.list_project_docs()) };
        if (op === "doc_read") return { op, ...(await tools.read_project_doc(item)) };
        if (op === "global_read") return { op, ...(await tools.read_global_resource(item, scopedCtx)) };
        if (op === "test_regex") return { op, ...(await tools.test_regex(item, scopedCtx)) };
        if (op === "session_prose") return { op, ...(await tools.read_session_prose(item)) };
        if (op === "playtest") return { op, ...(await tools.inspect_playtest(item)) };
        return { op, ok: false, error: `UNKNOWN_BATCH_OP: ${op}` };
      };
      const results = await Promise.all(list.map(execOp));
      const shotRes = results.find((r) => r?.screenshot?.ok);
      return { ok: results.every((r) => r.ok !== false), count: results.length, summary: `批量只读 ${results.length} 项 (${list.map((x) => x.op).join(", ")})`, screenshot: shotRes?.screenshot || null, results };
    },

    workspace_act: async ({ op = "", ...rest } = {}, runCtx = null) => {
      const mode = runCtx?.approvalMode || state.approvalMode;
      if (mode === "plan" && op !== "update_plan" && op !== "ask_user") return { ok: false, error: `APPROVAL_POLICY_BLOCKED: plan 模式下禁止 ${op}` };
      if (op === "update_plan") return tools.update_plan(rest, runCtx);
      if (op === "ask_user") return tools.ask_user(rest, runCtx);
      if (op === "write_project_doc") return tools.write_project_doc(rest, runCtx);
      if (op === "write_global_resource") return tools.write_global_resource(rest, runCtx);
      if (op === "rollback_snapshot") return tools.rollback_snapshot(rest, runCtx);
      if (op === "playtest_probe") return tools.playtest_probe(rest, runCtx);
      return { ok: false, error: `UNKNOWN_WORKSPACE_ACT: ${op}` };
    },

    cw: async ({ cmd = "" } = {}, runCtx = null) => {
      const raw = String(cmd || "").trim();
      if (!raw) return { ok: true, output: "cw 已升级为结构化 batch_read；旧命令仍兼容基础子命令。" };
      const toks = raw.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) || [];
      if (toks[0] === "cw") toks.shift();
      const sub = (toks[0] || "").toLowerCase(), arg = toks.slice(1).join(" ");
      if (sub === "ls") return tools.batch_read({ ops: [{ op: "ls", target: toks[1] || "card" }] }, runCtx);
      if (sub === "verify") return tools.verify_card({}, runCtx);
      if (sub === "sim") return tools.simulate_worldbook({ text: arg }, runCtx);
      if (sub === "render") return tools.test_regex_render({ text: arg }, runCtx);
      if (sub === "stack") return tools.inspect_prompt_stack({ text: arg }, runCtx);
      if (sub === "skill") return tools.load_skill({ name: toks[1] || "" });
      if (sub === "grep") return tools.search_card({ query: arg }, runCtx);
      if (sub === "rollback") return tools.workspace_act({ op: "rollback_snapshot", snapId: toks[1] || undefined }, runCtx);
      return tools.read_slice({ target: "field", field: toks[1] || "description" }, runCtx);
    },
  };

  async function runCompaction(focus = "", silent = false, runCtx = null) {
    const sid = runCtx?.sessionId || store.activeSessionId, path = store.getActivePath(sid);
    let lastCompact = -1;
    for (let i = path.length - 1; i >= 0; i--) if (path[i].role === "compact") { lastCompact = i; break; }
    const turns = path.slice(lastCompact + 1).filter((n) => n.role === "user" || n.role === "assistant" || n.role === "coedit");
    if (turns.length < 2) { if (!silent) ctx.ui?.toast?.("当前分支对话较短，暂无需压缩"); return false; }
    let summary = "";
    try {
      const resp = await ctx.ai.invoke({
        messages: [{ role: "system", content: "将以下角色卡协作记录浓缩为 350 字以内中文要点，保留已确定改动、字段约束与待办事项。" }, { role: "user", content: `${focus ? `重点保留：${focus}\n\n` : ""}${turns.slice(-16).map((n) => `${n.role.toUpperCase()}: ${pruneForLlm(n.text, 420)}`).join("\n")}` }],
        stream: false,
      });
      summary = String(resp.output || resp.text || "").trim();
    } catch { summary = turns.slice(-6).map((n) => `• [${n.role}] ${ellipsize(n.text, 120)}`).join("\n"); }
    const card = await resolveCard(runCtx, { bypassCache: true });
    const notes = [], pendingStaged = getCardStaged(card?.id || state.cardId), ops = extractCompactionOps(path), invariants = buildStructuredInvariants(card);
    const steerNotes = path.slice(lastCompact + 1).filter((n) => n.role === "user" && /^\[Steering\]/i.test(String(n.text || ""))).slice(-5).map((n) => ellipsize(n.text, 160));
    if (steerNotes.length) notes.push(`作者纠偏约束：${steerNotes.join(" | ")}`);
    if (pendingStaged.length) notes.push(`待审阅暂存修改：${pendingStaged.length} 项 (${pendingStaged.map((p) => p.label).join("、")})`);
    if (state.planSteps.length) notes.push(`进行中计划：${state.planSteps.filter((s) => s.status !== "completed").map((s) => s.step).join(" → ")}`);
    if (ops.readTargets.length) notes.push(`已读目标：${ops.readTargets.join("、")}`);
    if (ops.modifiedTargets.length) notes.push(`已改动记录：${ops.modifiedTargets.join("；")}`);
    if (ops.activeSkills.length) notes.push(`已激活技能（持续生效）：${ops.activeSkills.map((s) => s.name).join("、")}`);
    const invBlock = invariants.length ? `\n\n[结构化领域不变量（原样保留）]\n${invariants.join("\n\n")}` : "";
    const skillCarry = ops.activeSkills.length ? `\n\n[跨压缩持续生效技能]\n${ops.activeSkills.map((s) => `### /${s.name}\n${s.content}`).join("\n\n")}` : "";
    // Preserve the most recent 2 user/assistant prose turns verbatim across compaction
    const proseTurns = path.slice(lastCompact + 1).filter((n) => !n.silentToolCall && !n.isIntermediate && (n.role === "user" || n.role === "assistant") && String(n.text || "").trim());
    const tailTurns = proseTurns.slice(-4).map((n) => ({ role: n.role, content: pruneForLlm(n.text, 1200) }));
    const tree = store.getTree(sid);
    if (tree) { tree.pinnedSystemPrompt = null; tree.lastSysDelta = null; }
    const compactNode = store.appendNode(sid, { role: "compact", label: "compact", text: (notes.length ? `${summary || "已压缩历史上下文。"}\n\n[跨窗口保留]\n${notes.map((x) => "• " + x).join("\n")}` : (summary || "已压缩历史上下文。")) + invBlock + skillCarry, tailTurns, compactionDetails: ops, retainAcrossWindows: true });
    tokenTracker.invalidate();
    if (!silent) ctx.ui?.toast?.("已完成 /compact 上下文压缩（已保留世界书与正则不变量）");
    return compactNode;
  }

  async function resolveAtMentions(rawText, runCtx = null) {
    const src = String(rawText || "");
    const re = /@(field|wi|rx|ref|session|play)(?::([^\s@]+))?/gi;
    const seen = new Set(), mentions = [], blocks = [];
    let m;
    while ((m = re.exec(src)) !== null && blocks.length < 6) {
      const kind = m[1].toLowerCase(), target = String(m[2] ?? (kind === "play" ? "latest" : "")).trim();
      const key = `${kind}:${target.toLowerCase()}`;
      if (!target || seen.has(key)) continue;
      seen.add(key);
      if (kind === "field") {
        const card = await resolveCard(runCtx);
        const fKey = ALL_TEXT_FIELDS.find((f) => f.key.toLowerCase() === target.toLowerCase() || f.label === target)?.key || (target === "depth_prompt" ? "depth_prompt" : null);
        if (card && fKey) {
          const body = fKey === "depth_prompt" ? String(card.data?.depth_prompt?.prompt || "") : String(card.data?.[fKey] || "");
          mentions.push({ kind, target: fKey, label: `@field:${fieldLabel(fKey)}` });
          blocks.push(`[引用字段 ${fieldLabel(fKey)} (${fKey})]\n${pruneForLlm(body || "（空）", 2400)}`);
        }
      } else if (kind === "wi") {
        const card = await resolveCard(runCtx);
        const wi = Array.isArray(card?.data?.worldInfo) ? card.data.worldInfo : [];
        const hit = wi.find((e) => ensureStableUid(e, "wb") === target || String(e.comment || e.name || "").trim() === target)
          || wi.find((e) => String(e.comment || e.name || "").toLowerCase().includes(target.toLowerCase()));
        if (hit) {
          const title = hit.comment || hit.name || ensureStableUid(hit, "wb");
          mentions.push({ kind, target: title, label: `@wi:${title}` });
          blocks.push(`[引用世界书 ${title} (uid=${ensureStableUid(hit, "wb")}, keys=${JSON.stringify(hit.keys || [])})]\n${pruneForLlm(hit.content || "（空）", 2200)}`);
        }
      } else if (kind === "rx") {
        const card = await resolveCard(runCtx);
        const rx = Array.isArray(card?.data?.regexScripts) ? card.data.regexScripts : [];
        const hit = rx.find((r) => ensureStableUid(r, "rx") === target || String(r.scriptName || r.name || "").trim() === target)
          || rx.find((r) => String(r.scriptName || r.name || "").toLowerCase().includes(target.toLowerCase()));
        if (hit) {
          const title = hit.scriptName || hit.name || ensureStableUid(hit, "rx");
          mentions.push({ kind, target: title, label: `@rx:${title}` });
          blocks.push(`[引用正则 ${title} (uid=${ensureStableUid(hit, "rx")}, find=${hit.findRegex || ""})]\n${pruneForLlm(hit.replaceString || "", 1800)}`);
        }
      } else if (kind === "ref") {
        const res = await tools.read_project_doc({ refId: target, name: target, limit: 2400 }, runCtx);
        if (res?.ok) {
          mentions.push({ kind, target: res.name, label: `@ref:${res.name}` });
          blocks.push(`[引用项目文档 ${res.name}]\n${pruneForLlm(res.content || "", 2400)}`);
        }
      } else if (kind === "session") {
        const res = await tools.read_session_prose({ sessionId: target, name: target, maxChars: 4000 });
        if (res?.ok) {
          mentions.push({ kind, target: res.title, label: `@session:${res.title}` });
          blocks.push(`[引用会话正文「${res.title}」（已过滤工具调用与思考过程，仅正文）]\n${res.prose || "（空会话）"}`);
        }
      } else if (kind === "play") {
        // Lightweight pointer ONLY — NEVER auto-dump playtest prose or thinking!
        const flArg = target && target !== "latest" ? Number(target) : -1;
        if (Number.isFinite(flArg) && flArg >= 0) playtest.setReferencedFloor(flArg);
        const label = flArg >= 0 ? `@play:${flArg}` : "@play";
        mentions.push({ kind: "play", target: String(flArg), label });
        blocks.push(`[试聊楼层指针 ${label}：当前试聊台共 ${playtest.state.floors.length} 楼（卡片 v${playtest.state.lastSyncedRev}）。正文与思考链未预塞入上下文，请主动调用 batch_read({ ops: [{ op: "playtest", target: "floor", index: ${Number.isFinite(flArg) ? flArg : -1}, field: "prose" }] }) 读取正文与命中世界书；排查推理冲突或泄底原因时再传 field: "think" 读取思考链]`);
      }
    }
    if (!blocks.length) return { mentions: [], llmContent: null };
    return {
      mentions,
      llmContent: `${src}\n\n<referenced_context>\n${blocks.join("\n\n---\n\n")}\n</referenced_context>`,
    };
  }

  function formatAskAnswers(askObj, answers = {}) {
    if (!askObj?.questions?.length) return "";
    const lines = ["[澄清提问回复]"];
    for (const q of askObj.questions) {
      const ans = answers[q.id] || {};
      const picked = Array.isArray(ans.selected) ? ans.selected.filter(Boolean) : (ans.selected ? [String(ans.selected)] : []);
      const custom = String(ans.custom || "").trim();
      const val = [...picked, ...(custom ? [`补充：${custom}`] : [])].join("；") || "（跳过/由你合理决策）";
      lines.push(`- ${q.question} -> ${val}`);
    }
    return lines.join("\n");
  }

  function clearPendingAsk(sid = store.activeSessionId) {
    state.pendingAsk = null;
    state.askDraft = {};
    const tree = store.getTree(sid);
    if (tree && tree.pendingAsk) { tree.pendingAsk = null; store.scheduleHeadFlush(sid); }
  }

  function togglePlanStep(idx, sid = store.activeSessionId) {
    if (!state.planSteps[idx]) return false;
    state.planSteps[idx].status = state.planSteps[idx].status === "completed" ? "pending" : "completed";
    const tree = store.getTree(sid);
    if (tree) { tree.planSteps = state.planSteps.map((x) => ({ ...x })); store.scheduleHeadFlush(sid); }
    return true;
  }

  function clearPlanSteps(sid = store.activeSessionId) {
    state.planSteps = [];
    const tree = store.getTree(sid);
    if (tree) { tree.planSteps = []; store.scheduleHeadFlush(sid); }
  }

  // HEADLESS AGENT ENGINE (with A3 maxSteps + consecutive error circuit breaker + A4 per-step read cache & tool timeout)
  async function* runTurnStream(userGoal, overrides = {}) {
    const text = String(userGoal || "").trim();
    if (!text) return;

    const maxSteps = Math.max(1, Number(overrides.maxSteps) || DEFAULT_MAX_STEPS);
    const toolTimeoutMs = overrides.toolTimeoutMs !== undefined ? Number(overrides.toolTimeoutMs) : DEFAULT_TOOL_TIMEOUT_MS;
    const runCtx = Object.freeze({
      sessionId: overrides.sessionId ?? store.activeSessionId,
      cardId: overrides.cardId !== undefined ? overrides.cardId : state.cardId,
      projectId: overrides.projectId ?? state.activeNsId,
      approvalMode: overrides.approvalMode ?? state.approvalMode,
    });

    const breakdown = tokenTracker.compute(buildSystemPrompt(runCtx), state.card, store.getActivePath(runCtx.sessionId), state.contextWindow, getContextMessagesFromPath);
    if (state.autoCompact && breakdown.ratio >= 0.75) {
      const cNode = await runCompaction("自动压缩", true, runCtx);
      if (cNode) yield { type: "node", node: cNode, runCtx };
    }

    const deltas = getCardDeltas(runCtx.cardId);
    if (deltas.length) {
      const coNode = store.appendNode(runCtx.sessionId, { role: "coedit", text: `人机共编同步：你手动修改了 ${deltas.splice(0, deltas.length).map((d) => `${d.label}(${d.delta >= 0 ? "+" : ""}${d.delta}字)`).join("、")}，已自动带入本次上下文。` });
      yield { type: "node", node: coNode, runCtx };
    }

    const resolvedMentions = await resolveAtMentions(text, runCtx);
    const userNode = store.appendNode(runCtx.sessionId, {
      role: "user", text,
      ...(resolvedMentions.mentions.length ? { mentions: resolvedMentions.mentions, llmContent: resolvedMentions.llmContent } : {}),
    });
    if (!userNode.llmContent && playtest.state.floors.length > 1 && /试聊|这楼|上一轮|刚才那句|刚才她|刚才他|回复里|思考链|重演/.test(text)) {
      userNode.llmContent = `${text}\n\n[环境提示：RP-Hub 试聊台当前已有 ${playtest.state.floors.length} 楼对话（最新为 #${playtest.state.floors.length - 1} 楼）；切勿猜测试聊内容，请主动用 batch_read({ ops: [{ op: "playtest" }] }) 先看摘要再按需读取对应楼层的 prose 或 think]`;
    }
    yield { type: "node", node: userNode, runCtx };

    if (typeof ctx.skills?.getCatalog === "function") {
      try { state.skillCatalogBlock = (await ctx.skills.getCatalog()).map((s) => `- ${s.name}: ${s.description}`).join("\n"); } catch { state.skillCatalogBlock = ""; }
    }

    state.running = true; state.runningLabel = "思考中..."; state.abortCtrl = new AbortController();
    yield { type: "status", running: true, label: state.runningLabel, runCtx };

    const seenFp = new Map();
    let step = 0, lengthContinuations = 0, consecutiveErrors = 0;
    let promptAffectingPatched = false, ranPlaytestProbe = false;

    try {
      while (!state.abortCtrl?.signal?.aborted) {
        if (step >= maxSteps) {
          const capNode = store.appendNode(runCtx.sessionId, { role: "system", text: `已达到单轮最大步数上限（${maxSteps} 步），已安全中止循环。` });
          yield { type: "node", node: capNode, runCtx };
          yield { type: "done", node: capNode, reason: "max_steps", runCtx };
          break;
        }
        step++;
        const tree = store.getTree(runCtx.sessionId), curSys = buildSystemPrompt(runCtx);
        if (tree && !tree.pinnedSystemPrompt) { tree.pinnedSystemPrompt = curSys; tree.lastSysDelta = null; store.scheduleHeadFlush(runCtx.sessionId); }
        const pinnedSys = tree?.pinnedSystemPrompt || curSys;
        if (step === 1 && tree && curSys !== pinnedSys && curSys !== tree.lastSysDelta) {
          store.appendNode(runCtx.sessionId, { role: "sys_delta", text: `[系统配置动态更新]\n${curSys.slice(0, 4000)}` });
          tree.lastSysDelta = curSys;
          store.scheduleHeadFlush(runCtx.sessionId);
        }
        const ctxMsgs = getContextMessagesFromPath(store.getActivePath(runCtx.sessionId));
        const messages = [{ role: "system", content: pinnedSys }, ...ctxMsgs];

        state.runningLabel = `思考中 · Step ${step} · ${runCtx.approvalMode}`;
        yield { type: "status", running: true, label: state.runningLabel, runCtx };

        const invokeBase = {
          messages, stream: true, includeUsage: true,
          promptCacheKey: `cw_pi_${runCtx.sessionId}`,
          enableCacheControl: true,
          ...(state.modelMeta?.maxTokens > 0 ? { maxTokens: state.modelMeta.maxTokens } : {}),
          signal: state.abortCtrl.signal,
          onChunk: ({ think, output }) => {
            state.runningLabel = `生成中 · Step ${step} (${(output || "").length} 字)`;
            hooks.onStreamChunk?.({ think, output, step, label: state.runningLabel });
          },
        };

        let resp;
        if (!state.nativeToolsUnsupported) {
          try { resp = await ctx.ai.invoke({ ...invokeBase, tools: PI_OPENAI_TOOLS, tool_choice: "auto" }); }
          catch (e) {
            if (/400|422|tool|function/i.test(String(e?.message || e)) && !state.abortCtrl?.signal?.aborted) { state.nativeToolsUnsupported = true; resp = await ctx.ai.invoke(invokeBase); }
            else throw e;
          }
        } else resp = await ctx.ai.invoke(invokeBase);

        const raw = String(resp.output || resp.text || "").trim(), stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
        let cmd = null, nativeCalls = [];
        if (Array.isArray(resp.toolCalls) && resp.toolCalls.length) {
          nativeCalls = resp.toolCalls.filter((tc) => tc?.name).map((tc, i) => {
            const srcVal = tc.args ?? tc.arguments ?? tc.rawArguments;
            let args = {};
            if (srcVal && typeof srcVal === "object" && typeof srcVal.__rawArguments === "string") {
              try { args = JSON.parse(srcVal.__rawArguments); } catch { args = extractBalancedJsonObject(srcVal.__rawArguments) || {}; }
            } else if (srcVal && typeof srcVal === "object") {
              args = srcVal;
            } else if (typeof srcVal === "string" && srcVal.trim()) {
              try { args = JSON.parse(srcVal); } catch { args = extractBalancedJsonObject(srcVal) || {}; }
            }
            const id = String(tc.id || `call_${step}_${i}_${Date.now().toString(36)}`);
            return { id, name: String(tc.name), tool: String(tc.name), args, rawArguments: typeof tc.rawArguments === "string" ? tc.rawArguments : JSON.stringify(args) };
          });
          if (nativeCalls.length) cmd = nativeCalls.length === 1 && nativeCalls[0].tool === "done" ? { tool: "done", args: nativeCalls[0].args, thought: raw } : { thought: raw, tool_calls: nativeCalls };
        }
        if (!cmd && state.nativeToolsUnsupported) { try { cmd = JSON.parse(stripped); } catch { cmd = extractBalancedJsonObject(stripped); } }
        const rawRecord = stripped || (cmd ? JSON.stringify(cmd) : "");
        yield { type: "stream_clear", runCtx };

        if (!cmd || (!cmd.tool && !Array.isArray(cmd.tool_calls))) {
          if (resp.streamCompleted === false && !state.abortCtrl?.signal?.aborted) {
            const warnNode = store.appendNode(runCtx.sessionId, { role: "system", text: "流式响应在传输中意外断开（未收到 [DONE]），已保留已接收内容。" });
            yield { type: "node", node: warnNode, runCtx };
          }
          if (resp.finishReason === "length" && lengthContinuations < 3) {
            lengthContinuations++;
            const midNode = store.appendNode(runCtx.sessionId, { role: "assistant", text: raw, think: resp.think || "", usage: resp.usage || null, isIntermediate: true });
            const contNode = store.appendNode(runCtx.sessionId, { role: "user", text: "输出因长度限制截断，请继续。" });
            yield { type: "node", node: midNode, runCtx }; yield { type: "node", node: contNode, runCtx };
            continue;
          }
          const doneNode = store.appendNode(runCtx.sessionId, { role: "assistant", text: raw || "（模型返回为空）", think: resp.think || "", usage: resp.usage || null, showActions: true });
          yield { type: "node", node: doneNode, runCtx }; yield { type: "done", node: doneNode, runCtx };
          break;
        }

        if (cmd.tool === "done") {
          const doneNode = store.appendNode(runCtx.sessionId, { role: "assistant", text: String(cmd.args?.summary || cmd.thought || "已完成。"), think: resp.think || "", rawJson: rawRecord, usage: resp.usage || null, showActions: true });
          yield { type: "node", node: doneNode, runCtx }; yield { type: "done", node: doneNode, runCtx };
          break;
        }

        const calls = Array.isArray(cmd.tool_calls) && cmd.tool_calls.length
          ? cmd.tool_calls.filter((c) => typeof c?.tool === "string").map((c, i) => ({ id: c.id || `call_${step}_${i}`, name: c.tool, tool: c.tool, args: c.args || {}, rawArguments: c.rawArguments || JSON.stringify(c.args || {}) }))
          : [{ id: `call_${step}_0`, name: cmd.tool, tool: cmd.tool, args: cmd.args || {}, rawArguments: JSON.stringify(cmd.args || {}) }];

        if (calls.length === 1 && calls[0].tool === "done") {
          const doneNode = store.appendNode(runCtx.sessionId, { role: "assistant", text: String(calls[0].args?.summary || cmd.thought || "已完成。"), think: resp.think || "", rawJson: rawRecord, usage: resp.usage || null, showActions: true });
          yield { type: "node", node: doneNode, runCtx }; yield { type: "done", node: doneNode, runCtx };
          break;
        }

        const fp = canonicalJson(calls.map((c) => ({ tool: c.tool, args: c.args })));
        const repCount = (seenFp.get(fp) || 0) + 1;
        seenFp.set(fp, repCount);
        if (repCount >= 2) {
          store.appendNode(runCtx.sessionId, { role: "assistant", text: cmd.thought || "", rawJson: rawRecord, nativeToolCalls: nativeCalls.length ? nativeCalls : null, silentToolCall: true, isIntermediate: true });
          for (const c of calls) {
            const lgNode = store.appendNode(runCtx.sessionId, { role: "tool", toolName: "loop.guard", toolCallId: nativeCalls.length ? c.id : null, text: `检测到重复调用（第 ${repCount} 次），已提示模型推进下一步`, llmContent: JSON.stringify({ ok: false, error: "LOOP_GUARD: repeated identical tool call; advance or reply to user." }), statusText: "纠偏", statusCls: "warn" });
            yield { type: "node", node: lgNode, runCtx };
          }
          consecutiveErrors++;
          if (consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
            const cbNode = store.appendNode(runCtx.sessionId, { role: "system", text: `连续 ${consecutiveErrors} 次工具调用异常/重复，已触发熔断停止。` });
            yield { type: "node", node: cbNode, runCtx }; yield { type: "done", node: cbNode, reason: "circuit_breaker", runCtx };
            break;
          }
          continue;
        }

        const thoughtNode = store.appendNode(runCtx.sessionId, { role: "assistant", text: cmd.thought || "", think: resp.think || "", rawJson: rawRecord, nativeToolCalls: nativeCalls.length ? nativeCalls : null, usage: resp.usage || null, isIntermediate: true, silentToolCall: !cmd.thought && !resp.think });
        if (!thoughtNode.silentToolCall) yield { type: "node", node: thoughtNode, runCtx };

        // Per-step read-through cache: shared ONLY across parallel read-only ops, cleared before any write
        const stepCtx = { ...runCtx, _stepReadCache: new Map() };
        const execOne = async (c) => {
          const fn = Object.prototype.hasOwnProperty.call(tools, c.tool) ? tools[c.tool] : null;
          if (!fn) return { call: c, sec: "0.0", result: { ok: false, error: `UNKNOWN_TOOL: ${c.tool}` } };
          const isReadOnly = READ_ONLY_CAPABILITIES.has(c.tool) || (c.tool === "workspace_act" && (c.args?.op === "update_plan" || c.args?.op === "ask_user"));
          if (!isReadOnly && runCtx.approvalMode === "plan") return { call: c, sec: "0.0", result: { ok: false, error: `APPROVAL_POLICY_BLOCKED: plan 模式下禁止写操作 ${c.tool}` } };
          if (!isReadOnly) stepCtx._stepReadCache.clear();
          const t0 = Date.now();
          let result;
          try {
            result = await withTimeout(Promise.resolve(fn(c.args || {}, stepCtx)), toolTimeoutMs, c.tool);
            if (c.tool === "stage_patch" && runCtx.approvalMode === "auto-edit" && (result.stagedCount || 0) > 0) {
              const targetCid = stepCtx.cardId || state.cardId;
              try {
                const applied = await withTimeout(tools.apply_staged_patches({ batchId: result.batchId }, stepCtx), toolTimeoutMs, "apply_staged_patches");
                if (applied?.ok) {
                  result = { ...result, autoApplied: true, applied, patchedKinds: applied.patchedKinds };
                } else {
                  setCardStaged(getCardStaged(targetCid).filter((p) => p.batchId !== result.batchId), targetCid);
                  result = { ...result, ok: false, autoApplied: false, applied, error: applied?.error || "AUTO_APPLY_FAILED" };
                }
              } catch (applyErr) {
                setCardStaged(getCardStaged(targetCid).filter((p) => p.batchId !== result.batchId), targetCid);
                result = { ...result, ok: false, autoApplied: false, error: String(applyErr?.message || applyErr) };
              }
            }
          } catch (toolErr) {
            result = { ok: false, error: String(toolErr?.message || toolErr) };
          }
          return { call: c, sec: ((Date.now() - t0) / 1000).toFixed(1), result };
        };

        state.runningLabel = calls.length > 1 ? `并行执行 ${calls.length} 个工具...` : `执行 ${calls[0].tool}...`;
        yield { type: "status", running: true, label: state.runningLabel, runCtx };

        const executed = [];
        if (state.toolExecutionMode === "sequential") {
          for (let i = 0; i < calls.length; i++) executed.push(await execOne(calls[i]));
        } else {
          let i = 0;
          while (i < calls.length) {
            if (READ_ONLY_CAPABILITIES.has(calls[i].tool)) {
              const seg = [];
              while (i < calls.length && READ_ONLY_CAPABILITIES.has(calls[i].tool)) seg.push(calls[i++]);
              executed.push(...(await Promise.all(seg.map((c) => execOne(c)))));
            } else executed.push(await execOne(calls[i++]));
          }
        }
        stepCtx._stepReadCache.clear();
        if (calls.some((c) => !READ_ONLY_CAPABILITIES.has(c.tool))) seenFp.clear();

        const allFailed = executed.length > 0 && executed.every((x) => x.result?.ok === false);
        consecutiveErrors = allFailed ? consecutiveErrors + 1 : 0;

        for (const { call: c, sec, result } of executed) {
          if (c.tool === "workspace_act" && c.args?.op === "playtest_probe" && result?.ok) ranPlaytestProbe = true;
          if (c.tool === "stage_patch" && result?.autoApplied && Array.isArray(result.patchedKinds)) {
            if (result.patchedKinds.some((k) => k !== "regex" && k !== "regexScripts" && k !== "creator_notes" && k !== "avatar_prompt")) {
              promptAffectingPatched = true;
            }
          }
          const isStage = c.tool === "stage_patch" && (result.stagedCount || 0) > 0 && !result.autoApplied;
          const toolSummary = result.autoApplied ? `auto-edit 自动写入 ${result.stagedCount} 项修改 · ${sec}s` : isStage ? `已暂存 ${result.stagedCount} 项修改（待审阅）` : `${c.tool} · ${result.summary || (result.ok ? "成功" : result.error)} · ${sec}s`;
          const splitRes = splitToolResultForStorage(c.tool, result);
          const tNode = store.appendNode(runCtx.sessionId, {
            role: "tool", toolName: c.tool === "stage_patch" ? "card.stage_patch" : c.tool, toolCallId: nativeCalls.length ? c.id : null,
            batchId: result.batchId || null, text: toolSummary, inlineDiffs: Array.isArray(result.stagedItems) ? result.stagedItems : [],
            preApplyCheck: result.preApplyCheck || null,
            llmContent: splitRes.llmContent, uiDetails: splitRes.uiDetails, shotId: result?.screenshot?.ok ? result.screenshot.id : null,
            statusText: result.autoApplied ? "已写入" : isStage ? "待确认" : result.ok ? "完成" : "失败",
            statusCls: result.autoApplied ? "ok" : isStage ? "warn" : result.ok ? "ok" : "warn", isStagePatch: isStage,
          });
          yield { type: "node", node: tNode, runCtx };
        }

        const awaiting = executed.find((x) => x.result?.awaitingUser === true);
        if (awaiting) {
          yield { type: "done", reason: "awaiting_user", ask: awaiting.result, runCtx };
          break;
        }

        if (consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
          const cbNode = store.appendNode(runCtx.sessionId, { role: "system", text: `连续 ${consecutiveErrors} 步工具执行失败，已触发熔断停止。` });
          yield { type: "node", node: cbNode, runCtx }; yield { type: "done", node: cbNode, reason: "circuit_breaker", runCtx };
          break;
        }

        if (state.steeringQueue.length) {
          const drained = state.queueMode === "one-at-a-time" ? [state.steeringQueue.shift()] : state.steeringQueue.splice(0, state.steeringQueue.length);
          const steerNode = store.appendNode(runCtx.sessionId, { role: "user", text: `[Steering] ${drained.join("；")}` });
          yield { type: "node", node: steerNode, runCtx };
        }
      }

      // Zero-fatigue auto-replay: runs ONCE after Agent turn finishes if prompt-affecting fields were modified during active playtest!
      if (promptAffectingPatched && !ranPlaytestProbe && playtest.state.config.autoReplayOnPatch && playtest.state.floors.length >= 2 && !state.abortCtrl?.signal?.aborted) {
        state.runningLabel = "正在试聊台自动生成修卡后对比版...";
        yield { type: "status", running: true, label: state.runningLabel, runCtx };
        const autoRep = await playtest.replayFloor(-1, { reasonLabel: "修后对比" }).catch(() => null);
        if (autoRep?.ok) {
          const tipNode = store.appendNode(runCtx.sessionId, {
            role: "system",
            text: `已自动将新卡片 (v${autoRep.version.cardRev}) 热重载至试聊第 #${autoRep.floor} 楼，生成「${autoRep.version.label}」（共 ${autoRep.versionCount} 版可左右切换对比，无需手动重刷）。`,
          });
          yield { type: "node", node: tipNode, runCtx };
        }
      }
    } catch (err) {
      yield { type: "stream_clear", runCtx };
      const errNode = (err?.name === "AbortError" || state.abortCtrl?.signal?.aborted)
        ? store.appendNode(runCtx.sessionId, { role: "system", text: "已中止当前轮次，排队消息已退回输入框。" })
        : (() => { const msg = String(err?.message || err); return store.appendNode(runCtx.sessionId, { role: "system", text: `执行出错：${msg}`, needsSettings: /API|密钥|模型/.test(msg) }); })();
      yield { type: "node", node: errNode, runCtx }; yield { type: "error", error: err, node: errNode, runCtx };
    } finally {
      yield { type: "stream_clear", runCtx };
      state.running = false; state.runningLabel = "就绪"; state.abortCtrl = null;
      await store.flushHeadsNow().catch(() => {});
      yield { type: "status", running: false, label: "就绪", runCtx };
    }
  }

  return {
    state, store, tokenTracker, tools, playtest, PI_OPENAI_TOOLS,
    resolveCard, ensureStableUid, findEntryIndex, buildSystemPrompt, getEffectiveAgentsText, getContextMessagesFromPath,
    computeBranchCacheStats, extractCompactionOps, buildStructuredInvariants, runCompaction, runTurnStream,
    resolveAtMentions, formatAskAnswers, clearPendingAsk, togglePlanStep, clearPlanSteps,
    getCardStaged, setCardStaged, getCardDeltas, isVisionActive, recordToolActivity,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { createProductionIdealCore, renderMarkdown, IncrementalMarkdownStream, myersLineDiff, flexFind, estTokens, PI_OPENAI_TOOLS };
}

export {
  PI_OPENAI_TOOLS, READ_ONLY_CAPABILITIES, createProductionIdealCore,
};
