const SEARCH_FIELDS = [
  ["name", "名称", "basic"], ["description", "描述", "basic"], ["personality", "性格", "basic"],
  ["first_mes", "开场白", "basic"], ["scenario", "场景", "detail"], ["mes_example", "对话示例", "detail"],
  ["system_prompt", "系统提示", "detail"], ["post_history_instructions", "后续指令", "detail"], ["creator_notes", "作者注释", "detail"],
];

const DANGEROUS_REGEX_RE = /(\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)(?:[+*]|\{\d+,\d*\})|\(\([^)]*\)[+*]\)[+*]|\((?:[^()|\\]|\\.)+\|(?:[^()|\\]|\\.)*\)[+*{]|\\[1-9]\s*[+*{]|(\.\*){3,})/;

export function tokenizeForIndex(text) {
  const s = String(text || "").toLowerCase();
  const toks = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) toks.add(w);
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i++) {
      toks.add(run[i]);
      if (i < run.length - 1) toks.add(run.slice(i, i + 2));
    }
  }
  return toks;
}

export function createIncrementalSearchIndex({ cards, events, kv = null }) {
  const postings = new Map();
  const docs = new Map();
  const cardDocs = new Map();
  const cardGen = new Map();
  const pendingDuringSeed = new Map();
  let seeded = false;
  let seedingPromise = null;
  const bumpGen = (id) => { const g = (cardGen.get(id) || 0) + 1; cardGen.set(id, g); return g; };

  function removeCard(cardId) {
    const old = cardDocs.get(cardId);
    if (!old) return;
    for (const dk of old) {
      const doc = docs.get(dk);
      if (doc) {
        for (const t of doc.tokens) {
          const set = postings.get(t);
          if (set) {
            set.delete(dk);
            if (!set.size) postings.delete(t);
          }
        }
        docs.delete(dk);
      }
    }
    cardDocs.delete(cardId);
  }

  function upsertCard(card) {
    if (!card?.id || !card?.data) return;
    removeCard(card.id);
    const keys = new Set();
    const cardName = card.data.name || "未命名";
    const addDoc = (label, kind, idx, text, pad = 20) => {
      const str = String(text || "");
      if (!str) return;
      const dk = `${card.id}:${kind}:${idx}:${label}`;
      const tokens = tokenizeForIndex(str);
      keys.add(dk);
      docs.set(dk, { cardId: card.id, cardName, label, kind, idx, text: str, pad, tokens });
      for (const t of tokens) {
        let set = postings.get(t);
        if (!set) { set = new Set(); postings.set(t, set); }
        set.add(dk);
      }
    };
    for (const [k, lbl, kind] of SEARCH_FIELDS) addDoc(lbl, kind, -1, card.data[k], 24);
    (card.data.worldInfo || []).forEach((e, i) =>
      addDoc(`世界书 #${i + 1} ${e.comment || ""}`, "wi", i, `${e.comment || ""} ${(e.keys || []).join(",")} ${e.content || ""}`)
    );
    (card.data.regexScripts || []).forEach((r, i) =>
      addDoc(`正则 · ${r.scriptName || r.name || "#" + (i + 1)}`, "rx", i, `${r.scriptName || r.name || ""} ${r.findRegex || r.regex || ""} ${r.replaceString ?? r.replacement ?? ""}`)
    );
    cardDocs.set(card.id, keys);
  }

  let persistTimer = null;
  let lastMetaFingerprint = "";

  function computeMetaFingerprint(metas = []) {
    return metas.map((m) => `${m.id}:${m.rev}`).sort().join("|");
  }

  async function persistNow() {
    if (!kv || !seeded) return;
    try {
      const metas = await cards.listMeta();
      const fp = computeMetaFingerprint(metas);
      const docEntries = [];
      for (const [dk, d] of docs.entries()) {
        docEntries.push([dk, d.cardId, d.cardName, d.label, d.kind, d.idx, d.text, d.pad]);
      }
      const postEntries = [];
      for (const [t, set] of postings.entries()) postEntries.push([t, [...set]]);
      await kv.set("search", "index_v1", { v: 1, fp, docs: docEntries, postings: postEntries });
      lastMetaFingerprint = fp;
    } catch {}
  }

  function schedulePersist() {
    if (!kv || !seeded) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => { persistTimer = null; persistNow(); }, 40);
  }

  async function ensureSeeded() {
    if (seeded) return;
    if (seedingPromise) return seedingPromise;
    seedingPromise = (async () => {
      const metas = await cards.listMeta();
      const fp = computeMetaFingerprint(metas);
      if (kv) {
        try {
          const cached = await kv.get("search", "index_v1");
          if (cached && cached.v === 1 && cached.fp === fp && Array.isArray(cached.docs) && Array.isArray(cached.postings)) {
            postings.clear(); docs.clear(); cardDocs.clear();
            for (const [dk, cardId, cardName, label, kind, idx, text, pad] of cached.docs) {
              const tokens = tokenizeForIndex(text);
              docs.set(dk, { cardId, cardName, label, kind, idx, text, pad, tokens });
              let set = cardDocs.get(cardId);
              if (!set) { set = new Set(); cardDocs.set(cardId, set); }
              set.add(dk);
            }
            for (const [t, arr] of cached.postings) postings.set(t, new Set(arr));
            lastMetaFingerprint = fp;
            seeded = true;
            return;
          }
        } catch {}
      }
      const loaded = await Promise.all(metas.map((m) => cards.read(m.id)));
      for (const c of loaded) if (c && pendingDuringSeed.get(c.id) !== "delete") upsertCard(c);
      seeded = true;
      for (const [pid, kind] of pendingDuringSeed.entries()) {
        if (kind === "delete") removeCard(pid);
        else { const c = await cards.read(pid); if (c) upsertCard(c); }
      }
      pendingDuringSeed.clear();
      lastMetaFingerprint = fp;
      if (kv) await persistNow();
    })().finally(() => { seedingPromise = null; });
    return seedingPromise;
  }

  if (events?.on) {
    const onUpsert = async ({ id }) => {
      if (!id) return;
      const g = bumpGen(id);
      if (!seeded) { pendingDuringSeed.set(id, "upsert"); return; }
      const c = await cards.read(id);
      if (cardGen.get(id) !== g) return;
      if (c) { upsertCard(c); schedulePersist(); }
    };
    events.on("card:created", onUpsert);
    events.on("card:committed", onUpsert);
    events.on("card:deleted", ({ id }) => {
      if (!id) return;
      bumpGen(id);
      if (!seeded) { pendingDuringSeed.set(id, "delete"); return; }
      removeCard(id);
      schedulePersist();
    });
  }

  async function query(rawQuery, { scope = "all", cardId = null, useRegex = false, limit = 100 } = {}) {
    const q = String(rawQuery || "").trim();
    if (!q) return { ok: true, hits: [], scannedDocs: 0 };
    if (useRegex && DANGEROUS_REGEX_RE.test(q)) {
      return { ok: false, error: "DANGEROUS_REGEX", hits: [], scannedDocs: 0 };
    }
    let re;
    try {
      re = new RegExp(useRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    } catch (err) {
      return { ok: false, error: err.message, hits: [], scannedDocs: 0 };
    }

    await ensureSeeded();

    let candidates = null;
    if (scope === "current" && cardId) {
      const cardSet = cardDocs.get(cardId);
      candidates = cardSet ? [...cardSet] : [];
    } else if (!useRegex) {
      const qToks = [...tokenizeForIndex(q)];
      if (qToks.length) {
        const resolveTokenSet = (t) => {
          const exact = postings.get(t);
          if (/^[a-z0-9_]+$/.test(t)) {
            const union = new Set(exact || []);
            for (const [k, set] of postings.entries()) {
              if (k !== t && k.includes(t)) for (const dk of set) union.add(dk);
            }
            return union.size ? union : null;
          }
          return exact || null;
        };
        const tokenSets = [];
        for (const t of qToks) {
          const set = resolveTokenSet(t);
          if (!set) return { ok: true, hits: [], scannedDocs: 0, re };
          tokenSets.push(set);
        }
        tokenSets.sort((a, b) => a.size - b.size);
        for (const set of tokenSets) {
          if (candidates === null) candidates = [...set];
          else candidates = candidates.filter((dk) => set.has(dk));
          if (!candidates.length) return { ok: true, hits: [], scannedDocs: 0, re };
        }
      }
    }
    if (candidates === null) candidates = [...docs.keys()];

    const hits = [];
    for (const dk of candidates) {
      if (hits.length >= limit) break;
      const doc = docs.get(dk);
      if (!doc) continue;
      re.lastIndex = 0;
      const m = re.exec(doc.text);
      if (m) {
        const start = Math.max(0, m.index - doc.pad);
        hits.push({
          cardId: doc.cardId, cardName: doc.cardName, label: doc.label,
          kind: doc.kind, idx: doc.idx, snippet: doc.text.slice(start, start + 110),
        });
      }
    }
    return { ok: true, hits, scannedDocs: candidates.length, totalIndexedDocs: docs.size, re };
  }

  return Object.freeze({
    query,
    upsertCard,
    removeCard,
    ensureSeeded,
    persistNow,
    stats: () => ({ seeded, cards: cardDocs.size, docs: docs.size, terms: postings.size, persisted: !!lastMetaFingerprint }),
  });
}
