const WS_NS_KV = "workspaces", WS_SKILLS_KV = "skills";
const WS_ALLOWED_STAGES = new Set(["all", "worldbook", "regex", "ui", "agent"]);
const wsUid = (p) => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

function makeSerialQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const next = tail.catch(() => {}).then(fn);
    tail = next.then(() => {}, () => {});
    return next;
  };
}

function normalizeWorkspaceRecord(ns) {
  const grants = ns?.globalGrants && typeof ns.globalGrants === "object" ? ns.globalGrants : {};
  return {
    id: String(ns?.id || "default"),
    name: String(ns?.name || "默认工作区"),
    cardIds: Array.isArray(ns?.cardIds) ? [...new Set(ns.cardIds.map(String).filter(Boolean))] : [],
    refs: Array.isArray(ns?.refs) ? ns.refs : [],
    skillIds: Array.isArray(ns?.skillIds) ? [...new Set(ns.skillIds.map(String).filter(Boolean))] : [],
    globalGrants: { read: Boolean(grants.read), write: Boolean(grants.write) },
    updatedAt: Number(ns?.updatedAt) || Date.now(),
  };
}

export function parseMarkdownSkill(rawText, fallbackName = "未命名技能") {
  const text = String(rawText || "").replace(/^\uFEFF/, "").trim();
  let name = fallbackName, description = "", stages = ["all"], disableModelInvocation = false, body = text;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    const h = fm[1];
    body = fm[2].trim();
    const nm = h.match(/^\s*name\s*:\s*(.+)$/m), ds = h.match(/^\s*description\s*:\s*(.+)$/m);
    const st = h.match(/^\s*stages?\s*:\s*(.+)$/m), dmi = h.match(/^\s*disable-model-invocation\s*:\s*(true|false)\s*$/mi);
    if (dmi) disableModelInvocation = dmi[1].toLowerCase() === "true";
    if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
    if (ds) description = ds[1].trim().replace(/^["']|["']$/g, "");
    if (st) {
      const parsed = st[1].replace(/[\[\]]/g, "").split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter((s) => WS_ALLOWED_STAGES.has(s));
      if (parsed.length) stages = [...new Set(parsed)];
    }
  }
  return { name, description, stages, disableModelInvocation, content: body };
}

export function createWorkspaceNamespaceStore({ kv }) {
  const withLock = makeSerialQueue();
  async function loadAllUnlocked() {
    const list = await kv.get(WS_NS_KV, "list");
    if (Array.isArray(list) && list.length) return list.map(normalizeWorkspaceRecord);
    const def = [normalizeWorkspaceRecord({ id: "default", name: "默认工作区", cardIds: [], refs: [], skillIds: [], updatedAt: Date.now() })];
    await kv.set(WS_NS_KV, "list", def);
    await kv.set(WS_NS_KV, "active", "default");
    return def;
  }
  const loadAll = async () => {
    const list = await kv.get(WS_NS_KV, "list");
    if (Array.isArray(list) && list.length) return list.map(normalizeWorkspaceRecord);
    return withLock(() => loadAllUnlocked());
  };
  const saveAll = (list) => kv.set(WS_NS_KV, "list", list);

  return Object.freeze({
    async list() {
      return (await loadAll()).map((ns) => ({
        id: ns.id, name: ns.name, cardIds: ns.cardIds.slice(), cardCount: ns.cardIds.length,
        refCount: ns.refs.length, skillCount: ns.skillIds.length,
        globalGrants: { ...ns.globalGrants }, updatedAt: ns.updatedAt,
      }));
    },
    async get(id) {
      const all = await loadAll();
      const hit = all.find((x) => x.id === id);
      return hit ? structuredClone(hit) : null;
    },
    async getActiveId() {
      const [id, all] = await Promise.all([kv.get(WS_NS_KV, "active"), loadAll()]);
      return id && all.some((x) => x.id === id) ? id : all[0].id;
    },
    async getActive() {
      const [id, all] = await Promise.all([this.getActiveId(), loadAll()]);
      return structuredClone(all.find((x) => x.id === id) || all[0]);
    },
    setActive: (id) => withLock(async () => {
      const all = await loadAllUnlocked();
      if (!all.some((x) => x.id === id)) throw new Error(`Namespace not found: ${id}`);
      await kv.set(WS_NS_KV, "active", id);
      return structuredClone(all.find((x) => x.id === id));
    }),
    create: (name) => withLock(async () => {
      const label = String(name || "").trim();
      if (!label) throw new Error("命名空间名称不能为空");
      const all = await loadAllUnlocked();
      const ns = normalizeWorkspaceRecord({ id: wsUid("ns"), name: label, cardIds: [], refs: [], skillIds: [], updatedAt: Date.now() });
      all.push(ns);
      await saveAll(all);
      await kv.set(WS_NS_KV, "active", ns.id);
      return structuredClone(ns);
    }),
    rename: (id, name) => withLock(async () => {
      const label = String(name || "").trim();
      if (!label) throw new Error("命名空间名称不能为空");
      const all = await loadAllUnlocked();
      const ns = all.find((x) => x.id === id);
      if (!ns) throw new Error(`Namespace not found: ${id}`);
      ns.name = label;
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ns);
    }),
    remove: (id) => withLock(async () => {
      if (id === "default") throw new Error("默认工作区不可删除");
      await saveAll((await loadAllUnlocked()).filter((x) => x.id !== id));
      if ((await kv.get(WS_NS_KV, "active")) === id) await kv.set(WS_NS_KV, "active", "default");
      return { ok: true };
    }),
    bindCard: (nsId, cardId) => withLock(async () => {
      const cid = String(cardId || "").trim();
      if (!cid) throw new Error("cardId 不能为空");
      const all = await loadAllUnlocked();
      const targetId = nsId || (await kv.get(WS_NS_KV, "active")) || all[0].id;
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      if (!ns.cardIds.includes(cid)) ns.cardIds.push(cid);
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ns);
    }),
    unbindCard: (nsId, cardId) => withLock(async () => {
      const cid = String(cardId || "").trim();
      const all = await loadAllUnlocked();
      const targetId = nsId || (await kv.get(WS_NS_KV, "active")) || all[0].id;
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      ns.cardIds = ns.cardIds.filter((x) => x !== cid);
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ns);
    }),
    unbindCardAll: (cardId) => withLock(async () => {
      const cid = String(cardId || "").trim();
      if (!cid) return;
      const all = await loadAllUnlocked();
      let changed = false;
      for (const ns of all) {
        if (ns.cardIds.includes(cid)) {
          ns.cardIds = ns.cardIds.filter((x) => x !== cid);
          ns.updatedAt = Date.now();
          changed = true;
        }
      }
      if (changed) await saveAll(all);
    }),
    async getGrants(nsId) {
      const all = await loadAll();
      const targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      return ns ? { ...ns.globalGrants } : { read: false, write: false };
    },
    setGrant: (nsId, scope, granted) => withLock(async () => {
      if (scope !== "read" && scope !== "write") throw new Error(`Invalid grant scope: ${scope}`);
      const all = await loadAllUnlocked();
      const targetId = nsId || (await kv.get(WS_NS_KV, "active")) || all[0].id;
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      ns.globalGrants[scope] = Boolean(granted);
      ns.updatedAt = Date.now();
      await saveAll(all);
      return { ...ns.globalGrants };
    }),
    addRef: (nsId, { name, kind = "text", content = "" } = {}) => withLock(async () => {
      const all = await loadAllUnlocked();
      const activeId = await kv.get(WS_NS_KV, "active");
      const targetId = nsId || (activeId && all.some((x) => x.id === activeId) ? activeId : all[0].id);
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      const text = String(content || "");
      if (!text.trim()) throw new Error("参考资料内容不能为空");
      const ref = { id: wsUid("ref"), name: String(name || "未命名参考资料").trim(), kind: ["text", "card", "source"].includes(kind) ? kind : "text", content: text, chars: text.length, addedAt: Date.now() };
      ns.refs = [...(ns.refs || []), ref];
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ref);
    }),
    updateRef: (nsId, refId, { name, content } = {}) => withLock(async () => {
      const all = await loadAllUnlocked();
      const activeId = await kv.get(WS_NS_KV, "active");
      const targetId = nsId || (activeId && all.some((x) => x.id === activeId) ? activeId : all[0].id);
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      const ref = (ns.refs || []).find((r) => r.id === refId);
      if (!ref) throw new Error(`Ref not found: ${refId}`);
      if (typeof name === "string" && name.trim()) ref.name = name.trim();
      if (typeof content === "string") { ref.content = content; ref.chars = content.length; }
      ref.updatedAt = Date.now();
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ref);
    }),
    async getRef(nsId, refId) {
      const all = await loadAll();
      const targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      const ref = ns?.refs?.find((r) => r.id === refId);
      return ref ? structuredClone(ref) : null;
    },
    removeRef: (nsId, refId) => withLock(async () => {
      const all = await loadAllUnlocked();
      const activeId = await kv.get(WS_NS_KV, "active");
      const targetId = nsId || (activeId && all.some((x) => x.id === activeId) ? activeId : all[0].id);
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      ns.refs = (ns.refs || []).filter((r) => r.id !== refId);
      ns.updatedAt = Date.now();
      await saveAll(all);
      return { ok: true };
    }),
    async searchRefs(query, { nsId = null, maxHits = 10 } = {}) {
      const q = String(query || "").trim();
      if (!q) return { ok: false, error: "EMPTY_QUERY", hits: [] };
      const all = await loadAll(), targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      if (!ns?.refs?.length) return { ok: true, namespace: ns?.name || targetId, totalHits: 0, hits: [] };
      const qLow = q.toLowerCase(), limit = Math.max(1, Math.min(20, Number(maxHits) || 10)), hits = [];
      for (const ref of ns.refs) {
        if (hits.length >= limit) break;
        const text = String(ref.content || ""), idx = text.toLowerCase().indexOf(qLow);
        if (idx >= 0) hits.push({ refId: ref.id, name: ref.name, kind: ref.kind, offset: idx, snippet: text.slice(Math.max(0, idx - 60), Math.min(text.length, idx + q.length + 180)) });
      }
      return { ok: true, namespace: ns.name, totalHits: hits.length, hits };
    },
  });
}

export function createMarkdownSkillsStore({ kv }) {
  const withLock = makeSerialQueue();
  const loadAll = async () => { const list = await kv.get(WS_SKILLS_KV, "list"); return Array.isArray(list) ? list : []; };
  const saveAll = (list) => kv.set(WS_SKILLS_KV, "list", list);

  return Object.freeze({
    list: async () => structuredClone(await loadAll()),
    upsert: ({ id = "", name = "", description = "", stages = ["all"], enabled = true, disableModelInvocation = false, content = "" } = {}) => withLock(async () => {
      const text = String(content || "").trim();
      if (!text) throw new Error("技能正文不能为空");
      const cleanName = String(name || "unnamed-skill").trim(), all = await loadAll(), skillId = id || wsUid("skill");
      const normStages = Array.isArray(stages) && stages.length ? [...new Set(stages.filter((s) => WS_ALLOWED_STAGES.has(s)))] : ["all"];
      const entry = { id: skillId, name: cleanName, description: String(description || "").trim(), stages: normStages.length ? normStages : ["all"], enabled: enabled !== false, disableModelInvocation: Boolean(disableModelInvocation), content: text, chars: text.length, updatedAt: Date.now() };
      const byIdIdx = id ? all.findIndex((x) => x.id === id) : -1;
      const byNameIdx = all.findIndex((x) => x.name.toLowerCase() === cleanName.toLowerCase());
      if (byIdIdx >= 0) {
        if (byNameIdx >= 0 && byNameIdx !== byIdIdx) throw new Error(`SKILL_NAME_CONFLICT: 技能名「${cleanName}」已被其他技能占用`);
        all[byIdIdx] = entry;
      } else if (byNameIdx >= 0) {
        entry.id = all[byNameIdx].id;
        all[byNameIdx] = entry;
      } else {
        all.push(entry);
      }
      await saveAll(all);
      return structuredClone(entry);
    }),
    importMarkdown(rawText, { fallbackName = "imported-skill" } = {}) {
      const p = parseMarkdownSkill(rawText, fallbackName);
      return this.upsert({ name: p.name, description: p.description, stages: p.stages, enabled: true, disableModelInvocation: Boolean(p.disableModelInvocation), content: p.content });
    },
    toggle: (id, enabled) => withLock(async () => {
      const all = await loadAll(), target = all.find((x) => x.id === id);
      if (!target) throw new Error(`Skill not found: ${id}`);
      target.enabled = typeof enabled === "boolean" ? enabled : !target.enabled;
      target.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(target);
    }),
    remove: (id) => withLock(async () => {
      await saveAll((await loadAll()).filter((x) => x.id !== id));
      return { ok: true };
    }),
    async getCatalog() {
      return (await loadAll()).filter((s) => s.enabled !== false && !s.disableModelInvocation).map((s) => ({
        id: s.id, name: s.name, description: s.description || "按需加载此技能的完整指令。", chars: s.chars || String(s.content || "").length,
      }));
    },
    async load(nameOrId) {
      const q = String(nameOrId || "").trim().toLowerCase();
      if (!q) return null;
      const all = await loadAll();
      const hit = all.find((s) => s.enabled !== false && (s.name.toLowerCase() === q || s.id === nameOrId))
        || all.find((s) => s.enabled !== false && s.name.toLowerCase().includes(q));
      return hit ? structuredClone(hit) : null;
    },
  });
}
