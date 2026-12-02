const WS_NS_KV = "workspaces";
const WS_SKILLS_KV = "skills";
const WS_ALLOWED_STAGES = new Set(["all", "worldbook", "regex", "ui", "agent"]);

function wsUid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function parseMarkdownSkill(rawText, fallbackName = "未命名技能") {
  const text = String(rawText || "").replace(/^\uFEFF/, "").trim();
  let name = fallbackName;
  let description = "";
  let stages = ["all"];
  let disableModelInvocation = false;
  let body = text;

  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    const header = fm[1];
    body = fm[2].trim();
    const nm = header.match(/^\s*name\s*:\s*(.+)$/m);
    const ds = header.match(/^\s*description\s*:\s*(.+)$/m);
    const st = header.match(/^\s*stages?\s*:\s*(.+)$/m);
    const dmi = header.match(/^\s*disable-model-invocation\s*:\s*(true|false)\s*$/mi);
    if (dmi) disableModelInvocation = dmi[1].toLowerCase() === "true";
    if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
    if (ds) description = ds[1].trim().replace(/^["']|["']$/g, "");
    if (st) {
      const parsedStages = st[1]
        .replace(/[\[\]]/g, "")
        .split(/[,，\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => WS_ALLOWED_STAGES.has(s));
      if (parsedStages.length) stages = [...new Set(parsedStages)];
    }
  }
  return { name, description, stages, disableModelInvocation, content: body };
}

export function createWorkspaceNamespaceStore({ kv }) {
  async function loadAll() {
    const list = await kv.get(WS_NS_KV, "list");
    if (Array.isArray(list) && list.length > 0) return list;
    const def = [{
      id: "default",
      name: "默认工作区",
      cardIds: [],
      refs: [],
      skillIds: [],
      updatedAt: Date.now(),
    }];
    await kv.set(WS_NS_KV, "list", def);
    await kv.set(WS_NS_KV, "active", "default");
    return def;
  }

  async function saveAll(list) {
    await kv.set(WS_NS_KV, "list", list);
  }

  return Object.freeze({
    async list() {
      const all = await loadAll();
      return all.map((ns) => ({
        id: ns.id,
        name: ns.name,
        cardCount: (ns.cardIds || []).length,
        refCount: (ns.refs || []).length,
        skillCount: (ns.skillIds || []).length,
        updatedAt: ns.updatedAt,
      }));
    },

    async getActiveId() {
      const id = await kv.get(WS_NS_KV, "active");
      const all = await loadAll();
      if (id && all.some((x) => x.id === id)) return id;
      return all[0].id;
    },

    async getActive() {
      const id = await this.getActiveId();
      const all = await loadAll();
      return structuredClone(all.find((x) => x.id === id) || all[0]);
    },

    async setActive(id) {
      const all = await loadAll();
      if (!all.some((x) => x.id === id)) throw new Error(`Namespace not found: ${id}`);
      await kv.set(WS_NS_KV, "active", id);
      return this.getActive();
    },

    async create(name) {
      const label = String(name || "").trim();
      if (!label) throw new Error("命名空间名称不能为空");
      const all = await loadAll();
      const ns = {
        id: wsUid("ns"),
        name: label,
        cardIds: [],
        refs: [],
        skillIds: [],
        updatedAt: Date.now(),
      };
      all.push(ns);
      await saveAll(all);
      await kv.set(WS_NS_KV, "active", ns.id);
      return structuredClone(ns);
    },

    async remove(id) {
      if (id === "default") throw new Error("默认工作区不可删除");
      const all = await loadAll();
      const next = all.filter((x) => x.id !== id);
      await saveAll(next);
      const activeId = await kv.get(WS_NS_KV, "active");
      if (activeId === id) await kv.set(WS_NS_KV, "active", "default");
      return { ok: true };
    },

    async addRef(nsId, { name, kind = "text", content = "" } = {}) {
      const all = await loadAll();
      const targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      const text = String(content || "");
      if (!text.trim()) throw new Error("参考资料内容不能为空");
      const ref = {
        id: wsUid("ref"),
        name: String(name || "未命名参考资料").trim(),
        kind: ["text", "card", "source"].includes(kind) ? kind : "text",
        content: text,
        chars: text.length,
        addedAt: Date.now(),
      };
      ns.refs = [...(ns.refs || []), ref];
      ns.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(ref);
    },

    async removeRef(nsId, refId) {
      const all = await loadAll();
      const targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      if (!ns) throw new Error(`Namespace not found: ${targetId}`);
      ns.refs = (ns.refs || []).filter((r) => r.id !== refId);
      ns.updatedAt = Date.now();
      await saveAll(all);
      return { ok: true };
    },

    async searchRefs(query, { nsId = null, maxHits = 10 } = {}) {
      const q = String(query || "").trim();
      if (!q) return { ok: false, error: "EMPTY_QUERY", hits: [] };
      const all = await loadAll();
      const targetId = nsId || (await this.getActiveId());
      const ns = all.find((x) => x.id === targetId);
      if (!ns || !ns.refs?.length) return { ok: true, namespace: ns?.name || targetId, totalHits: 0, hits: [] };

      const qLow = q.toLowerCase();
      const limit = Math.max(1, Math.min(20, Number(maxHits) || 10));
      const hits = [];
      for (const ref of ns.refs) {
        if (hits.length >= limit) break;
        const text = String(ref.content || "");
        const idx = text.toLowerCase().indexOf(qLow);
        if (idx >= 0) {
          const start = Math.max(0, idx - 60);
          const end = Math.min(text.length, idx + q.length + 180);
          hits.push({
            refId: ref.id,
            name: ref.name,
            kind: ref.kind,
            offset: idx,
            snippet: text.slice(start, end),
          });
        }
      }
      return { ok: true, namespace: ns.name, totalHits: hits.length, hits };
    },
  });
}

export function createMarkdownSkillsStore({ kv }) {
  async function loadAll() {
    const list = await kv.get(WS_SKILLS_KV, "list");
    return Array.isArray(list) ? list : [];
  }

  async function saveAll(list) {
    await kv.set(WS_SKILLS_KV, "list", list);
  }

  return Object.freeze({
    async list() {
      return structuredClone(await loadAll());
    },

    async upsert({ id = "", name = "", description = "", enabled = true, disableModelInvocation = false, content = "" } = {}) {
      const text = String(content || "").trim();
      if (!text) throw new Error("技能正文不能为空");
      const cleanName = String(name || "unnamed-skill").trim();
      const all = await loadAll();
      const skillId = id || wsUid("skill");
      const entry = {
        id: skillId,
        name: cleanName,
        description: String(description || "").trim(),
        enabled: enabled !== false,
        disableModelInvocation: Boolean(disableModelInvocation),
        content: text,
        chars: text.length,
        updatedAt: Date.now(),
      };
      const existingIdx = all.findIndex((x) => x.id === skillId || x.name.toLowerCase() === cleanName.toLowerCase());
      if (existingIdx >= 0) {
        entry.id = all[existingIdx].id;
        all[existingIdx] = entry;
      } else {
        all.push(entry);
      }
      await saveAll(all);
      return structuredClone(entry);
    },

    async importMarkdown(rawText, { fallbackName = "imported-skill" } = {}) {
      const parsed = parseMarkdownSkill(rawText, fallbackName);
      return this.upsert({
        name: parsed.name,
        description: parsed.description,
        enabled: true,
        disableModelInvocation: Boolean(parsed.disableModelInvocation),
        content: parsed.content,
      });
    },

    async toggle(id, enabled) {
      const all = await loadAll();
      const target = all.find((x) => x.id === id);
      if (!target) throw new Error(`Skill not found: ${id}`);
      target.enabled = typeof enabled === "boolean" ? enabled : !target.enabled;
      target.updatedAt = Date.now();
      await saveAll(all);
      return structuredClone(target);
    },

    async remove(id) {
      const all = await loadAll();
      await saveAll(all.filter((x) => x.id !== id));
      return { ok: true };
    },

    // Progressive disclosure Layer 1: ultra-lightweight catalog (name + description only, zero body bloat)
    async getCatalog() {
      const all = await loadAll();
      return all
        .filter((s) => s.enabled !== false && !s.disableModelInvocation)
        .map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description || "按需加载此技能的完整指令。",
          chars: s.chars || String(s.content || "").length,
        }));
    },

    // Progressive disclosure Layer 2: on-demand full body load by exact or case-insensitive name
    async load(nameOrId) {
      const q = String(nameOrId || "").trim().toLowerCase();
      if (!q) return null;
      const all = await loadAll();
      const hit =
        all.find((s) => s.enabled !== false && (s.name.toLowerCase() === q || s.id === nameOrId)) ||
        all.find((s) => s.enabled !== false && s.name.toLowerCase().includes(q));
      return hit ? structuredClone(hit) : null;
    },
  });
}
