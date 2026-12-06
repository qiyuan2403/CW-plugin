import {
  uid, ellipsize, splitLegacyTreeByTopBranches,
} from "./primitives.js";

// ============================================================================
// LAYER 2: APPEND-ONLY SESSION JOURNAL STORE (O(1) Node Writes, Lazy v3->v4)
// ============================================================================
const SESS_IDX_KEY = "pi_sessions_v3:index";
const SESS_ACT_KEY = "pi_sessions_v3:active";
const SESS_MIG_KEY = "pi_sessions_v3:migrated";

function sanitizeNodeForStorage(node) {
  if (!node || typeof node !== "object" || !node.wireImageUrl) return node;
  const { wireImageUrl, ...clean } = node;
  return clean;
}

function createSessionStore(kv) {
  const trees = new Map();
  const dirtyHeads = new Set();
  const loadingTrees = new Map();
  let sessions = [];
  let activeSessionId = null;
  let kvQueue = Promise.resolve();
  let headFlushTimer = null;

  const enqueue = (fn) => {
    const next = kvQueue.catch(() => {}).then(fn);
    kvQueue = next.then(() => {}, () => {});
    return next;
  };

  const createEmptyTree = (cardName = "") => ({
    rootId: "n_root", activeId: "n_root", pinnedSystemPrompt: null, lastSysDelta: null,
    planSteps: [], pendingAsk: null,
    nodes: {
      n_root: {
        id: "n_root", parentId: null, role: "system", label: "main", createdAt: Date.now(),
        text: cardName ? `已关联角色「${cardName}」，直接说出创作想法或修改要求即可（每次改动自动留存历史存档）。` : "当前未绑定角色卡，可先自由构思设定，或随时关联角色卡。",
      },
    },
  });

  const writeNodeO1 = (sid, node) => enqueue(() => kv.set(`pi_node_v4:${sid}:${node.id}`, sanitizeNodeForStorage(node)));

  const flushHeadsNow = () => {
    if (headFlushTimer) { clearTimeout(headFlushTimer); headFlushTimer = null; }
    const sids = [...dirtyHeads];
    dirtyHeads.clear();
    const idxSnap = sessions.map((s) => ({ ...s })), actSnap = activeSessionId;
    return enqueue(async () => {
      for (const sid of sids) {
        const t = trees.get(sid);
        if (!t) continue;
        await kv.set(`pi_head_v4:${sid}`, {
          v: 4, rootId: t.rootId, activeId: t.activeId, nodeIds: Object.keys(t.nodes),
          pinnedSystemPrompt: t.pinnedSystemPrompt || null, lastSysDelta: t.lastSysDelta || null,
          planSteps: Array.isArray(t.planSteps) ? t.planSteps : [],
          pendingAsk: t.pendingAsk || null,
          updatedAt: Date.now(),
        });
      }
      await kv.set(SESS_IDX_KEY, idxSnap);
      if (actSnap) await kv.set(SESS_ACT_KEY, actSnap);
    });
  };

  const scheduleHeadFlush = (sid) => {
    if (sid) dirtyHeads.add(sid);
    if (!headFlushTimer) headFlushTimer = setTimeout(() => { flushHeadsNow().catch(() => {}); }, 25);
  };

  async function loadTree(sid, cardName = "") {
    if (trees.has(sid)) return trees.get(sid);
    if (loadingTrees.has(sid)) return loadingTrees.get(sid);
    const pending = (async () => {
      const head = await kv.get(`pi_head_v4:${sid}`);
      if (head?.rootId && Array.isArray(head.nodeIds)) {
        const fetched = await Promise.all(head.nodeIds.map((nid) => kv.get(`pi_node_v4:${sid}:${nid}`)));
        const nodes = {};
        for (const n of fetched) if (n?.id) nodes[n.id] = n;
        if (nodes[head.rootId]) {
          const tree = {
            rootId: head.rootId, activeId: nodes[head.activeId] ? head.activeId : head.rootId,
            nodes, pinnedSystemPrompt: head.pinnedSystemPrompt || null, lastSysDelta: head.lastSysDelta || null,
            planSteps: Array.isArray(head.planSteps) ? head.planSteps : [],
            pendingAsk: head.pendingAsk || null,
          };
          trees.set(sid, tree);
          return tree;
        }
      }
      const v3 = await kv.get(`pi_session_v3:${sid}`);
      if (v3?.rootId && v3.nodes?.[v3.activeId]) {
        const tree = {
          rootId: v3.rootId, activeId: v3.activeId, nodes: v3.nodes,
          pinnedSystemPrompt: v3.pinnedSystemPrompt || null, lastSysDelta: v3.lastSysDelta || null,
          planSteps: [], pendingAsk: null,
        };
        trees.set(sid, tree);
        enqueue(async () => {
          for (const n of Object.values(tree.nodes)) await kv.set(`pi_node_v4:${sid}:${n.id}`, sanitizeNodeForStorage(n));
          await kv.set(`pi_head_v4:${sid}`, { v: 4, rootId: tree.rootId, activeId: tree.activeId, nodeIds: Object.keys(tree.nodes), pinnedSystemPrompt: tree.pinnedSystemPrompt || null, lastSysDelta: tree.lastSysDelta || null, planSteps: [], pendingAsk: null, updatedAt: Date.now() });
        }).catch(() => {});
        return tree;
      }
      const fresh = createEmptyTree(cardName);
      trees.set(sid, fresh);
      writeNodeO1(sid, fresh.nodes.n_root).catch(() => {});
      scheduleHeadFlush(sid);
      return fresh;
    })().finally(() => { loadingTrees.delete(sid); });
    loadingTrees.set(sid, pending);
    return pending;
  }

  function getTree(sid = activeSessionId) { return sid ? trees.get(sid) || null : null; }

  function appendNode(sid, nodeData, parentOverride = null) {
    const targetSid = sid || activeSessionId;
    let tree = trees.get(targetSid);
    if (!tree) { tree = createEmptyTree(""); trees.set(targetSid, tree); }
    const id = uid("n");
    const node = { id, parentId: parentOverride !== null ? parentOverride : (tree.activeId ?? tree.rootId), createdAt: Date.now(), ...nodeData };
    tree.nodes[id] = node;
    tree.activeId = id;
    const meta = sessions.find((x) => x.id === targetSid);
    if (meta) {
      meta.updatedAt = Date.now();
      meta.messageCount = Object.keys(tree.nodes).length;
      if (node.role === "user" && node.text && (!meta.title || meta.title === "新会话" || meta.title.endsWith("· 新会话"))) meta.title = ellipsize(node.text, 24);
    }
    writeNodeO1(targetSid, node).catch(() => {});
    scheduleHeadFlush(targetSid);
    return node;
  }

  function updateNode(sid, nodeId, patch) {
    const targetSid = sid || activeSessionId, tree = trees.get(targetSid);
    if (!tree?.nodes?.[nodeId]) return null;
    Object.assign(tree.nodes[nodeId], patch);
    writeNodeO1(targetSid, tree.nodes[nodeId]).catch(() => {});
    scheduleHeadFlush(targetSid);
    return tree.nodes[nodeId];
  }

  function getActivePath(sid = activeSessionId, targetId = null) {
    const tree = getTree(sid);
    if (!tree) return [];
    const path = [], guard = new Set();
    for (let cur = tree.nodes[targetId || tree.activeId]; cur && !guard.has(cur.id); cur = cur.parentId ? tree.nodes[cur.parentId] : null) {
      guard.add(cur.id); path.push(cur);
    }
    return path.reverse();
  }

  function getTreeChildrenMap(sid = activeSessionId) {
    const tree = getTree(sid), map = new Map();
    for (const n of Object.values(tree?.nodes || {})) {
      const p = n.parentId || "__ROOT__";
      (map.get(p) || (map.set(p, []), map.get(p))).push(n);
    }
    for (const arr of map.values()) arr.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return map;
  }

  function getBranchCount(sid = activeSessionId) {
    const tree = getTree(sid);
    if (!tree) return 1;
    const children = getTreeChildrenMap(sid);
    return Math.max(1, Object.values(tree.nodes).filter((n) => !children.get(n.id)?.length).length);
  }

  function deleteSubtree(sid, nodeId) {
    const targetSid = sid || activeSessionId, tree = trees.get(targetSid);
    if (!tree || !nodeId || nodeId === tree.rootId || !tree.nodes[nodeId]) return 0;
    const target = tree.nodes[nodeId], fallback = target.parentId && tree.nodes[target.parentId] ? target.parentId : tree.rootId;
    const childrenMap = getTreeChildrenMap(targetSid), toRemove = new Set(), stack = [nodeId];
    while (stack.length) {
      const cur = stack.pop();
      if (toRemove.has(cur)) continue;
      toRemove.add(cur);
      for (const ch of childrenMap.get(cur) || []) stack.push(ch.id);
    }
    for (const id of toRemove) delete tree.nodes[id];
    if (toRemove.has(tree.activeId)) tree.activeId = fallback;
    scheduleHeadFlush(targetSid);
    if (typeof kv.delete === "function") {
      enqueue(async () => {
        for (const id of toRemove) { try { await kv.delete(`pi_node_v4:${targetSid}:${id}`); } catch {} }
      }).catch(() => {});
    }
    return toRemove.size;
  }

  async function purgeSessionStorage(sid) {
    if (!sid) return;
    const t = trees.get(sid);
    dirtyHeads.delete(sid);
    trees.delete(sid);
    if (typeof kv.delete !== "function") return;
    return enqueue(async () => {
      const head = await kv.get(`pi_head_v4:${sid}`).catch(() => null);
      const ids = new Set([...(t ? Object.keys(t.nodes || {}) : []), ...(Array.isArray(head?.nodeIds) ? head.nodeIds : [])]);
      for (const nid of ids) { try { await kv.delete(`pi_node_v4:${sid}:${nid}`); } catch {} }
      try { await kv.delete(`pi_head_v4:${sid}`); } catch {}
      try { await kv.delete(`pi_session_v3:${sid}`); } catch {}
    });
  }

  async function exportSessionJson(sid = activeSessionId) {
    const meta = sessions.find((x) => x.id === sid) || null;
    const tree = await loadTree(sid);
    const cleanNodes = Object.fromEntries(Object.entries(tree.nodes || {}).map(([k, v]) => [k, sanitizeNodeForStorage(v)]));
    return JSON.stringify({ format: "pi-session-v4", exportedAt: new Date().toISOString(), meta, tree: { ...tree, nodes: cleanNodes } }, null, 2);
  }

  async function importSessionJson(rawJson) {
    const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    if (!parsed?.tree?.rootId || !parsed.tree.nodes) throw new Error("INVALID_SESSION_JSON");
    const sid = uid("sess"), now = Date.now();
    const tree = { rootId: parsed.tree.rootId, activeId: parsed.tree.activeId || parsed.tree.rootId, nodes: parsed.tree.nodes, pinnedSystemPrompt: parsed.tree.pinnedSystemPrompt || null };
    const meta = { id: sid, title: `${parsed.meta?.title || "导入会话"} (导入)`, projectId: parsed.meta?.projectId || null, cardId: parsed.meta?.cardId || null, pinned: !!parsed.meta?.pinned, createdAt: now, updatedAt: now, messageCount: Object.keys(tree.nodes).length };
    sessions = [meta, ...sessions];
    trees.set(sid, tree);
    for (const n of Object.values(tree.nodes)) await writeNodeO1(sid, n);
    dirtyHeads.add(sid);
    await flushHeadsNow();
    return meta;
  }

  async function migrateLegacyTreesIfNeeded(cardList) {
    const migrated = await kv.get(SESS_MIG_KEY);
    if (migrated) return false;
    const existing = await kv.get(SESS_IDX_KEY);
    const list = Array.isArray(existing) ? existing.slice() : [];
    let count = 0;
    for (const m of cardList || []) {
      const legacy = await kv.get(`pi_tree_v2:${m.id}`);
      if (!legacy?.rootId || !legacy.nodes?.[legacy.activeId]) continue;
      const parts = splitLegacyTreeByTopBranches(legacy);
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i], sid = uid("sess");
        const firstUser = Object.values(part.nodes || {}).find((n) => n.role === "user" && n.text);
        const title = firstUser ? ellipsize(firstUser.text, 24) : `${m.name || "历史会话"}${parts.length > 1 ? ` #${i + 1}` : ""}`;
        const now = Date.now() - (parts.length - i);
        list.push({ id: sid, title, projectId: null, cardId: m.id, createdAt: now, updatedAt: now, messageCount: Object.keys(part.nodes || {}).length, migratedFrom: `pi_tree_v2:${m.id}` });
        for (const n of Object.values(part.nodes)) await kv.set(`pi_node_v4:${sid}:${n.id}`, sanitizeNodeForStorage(n));
        await kv.set(`pi_head_v4:${sid}`, { v: 4, rootId: part.rootId, activeId: part.activeId, nodeIds: Object.keys(part.nodes), pinnedSystemPrompt: part.pinnedSystemPrompt || null, updatedAt: now });
        count++;
      }
    }
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    sessions = list;
    await kv.set(SESS_IDX_KEY, sessions);
    await kv.set(SESS_MIG_KEY, { at: Date.now(), migratedCount: count });
    return count > 0;
  }

  // Extract ONLY clean prose (user + final assistant replies) from a session's active branch; strips all tool calls, tool outputs, errors, and thinking
  async function extractSessionProse(sid, { maxChars = 6000 } = {}) {
    if (!sid) return { ok: false, error: "MISSING_SESSION_ID" };
    const meta = sessions.find((s) => s.id === sid);
    if (!meta) return { ok: false, error: `SESSION_NOT_FOUND: ${sid}` };
    await loadTree(sid);
    const path = getActivePath(sid);
    const blocks = [];
    for (const n of path) {
      if (!n || n.silentToolCall || n.isIntermediate) continue;
      if (n.role === "user") {
        const txt = String(n.text || "").trim();
        if (txt) blocks.push(`【作者】\n${txt}`);
      } else if (n.role === "assistant") {
        const txt = String(n.text || "").trim();
        if (txt) blocks.push(`【助手】\n${txt}`);
      } else if (n.role === "compact") {
        const summaryOnly = String(n.text || "").split("\n\n[结构化领域不变量")[0].trim();
        if (summaryOnly) blocks.push(`【前情摘要】\n${summaryOnly}`);
      }
    }
    const joined = blocks.join("\n\n");
    const limit = Math.max(400, Math.min(16000, Number(maxChars) || 6000));
    const truncated = joined.length > limit;
    const prose = truncated ? `...[已省略前段 ${joined.length - limit} 字]...\n` + joined.slice(-limit) : joined;
    return { ok: true, sessionId: sid, title: meta.title || sid, turnCount: blocks.length, totalChars: joined.length, truncated, prose };
  }

  return {
    get sessions() { return sessions; },
    set sessions(v) { sessions = Array.isArray(v) ? v : []; },
    get activeSessionId() { return activeSessionId; },
    set activeSessionId(v) { activeSessionId = v; },
    getActiveSessionMeta: () => sessions.find((x) => x.id === activeSessionId) || null,
    createEmptyTree, loadTree, getTree, setTree: (sid, tree) => { trees.set(sid, tree); scheduleHeadFlush(sid); },
    appendNode, updateNode, getActivePath, getTreeChildrenMap, getBranchCount, deleteSubtree, purgeSessionStorage,
    extractSessionProse,
    exportSessionJson, importSessionJson, scheduleHeadFlush, flushHeadsNow, migrateLegacyTreesIfNeeded,
    dispose: () => { if (headFlushTimer) { clearTimeout(headFlushTimer); headFlushTimer = null; } if (dirtyHeads.size) flushHeadsNow().catch(() => {}); },
  };
}

export {
  SESS_IDX_KEY, SESS_ACT_KEY, SESS_MIG_KEY,
  sanitizeNodeForStorage, createSessionStore,
};
