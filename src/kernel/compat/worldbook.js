const POSITION_ALIASES = {
  before_char: 0, before_character: 0, character_top: 0, before_examples: 0,
  after_char: 1, after_character: 1, character_bottom: 1, after_examples: 1,
  at_depth: 4, system_top: "system_top", global_note: "global_note",
  author_note: "global_note", an_top: "global_note", an_bottom: "global_note",
  user_top: "user_top", assistant_top: "assistant_top",
};
const EXPORT_POSITIONS = {
  0: "before_char", 1: "after_char", 4: "at_depth",
  before_char: "before_char", after_char: "after_char", at_depth: "at_depth",
  system_top: "system_top", global_note: "global_note", user_top: "user_top", assistant_top: "assistant_top",
};
const wbHasOwnKey = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function toNumber(value, fallback) {
  if (value == null || value === "" || typeof value === "boolean" || Array.isArray(value)) return fallback;
  if (typeof value === "string" && !value.trim()) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function toBool(value, fallback = false) {
  if (value == null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (!s) return fallback;
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return !!value;
}

export function normalizeWorldbookPosition(position, fallback = 1) {
  if (typeof position === "string") {
    if (wbHasOwnKey(POSITION_ALIASES, position)) return POSITION_ALIASES[position];
    const norm = position.trim().toLowerCase().replace(/\s+/g, "_");
    if (wbHasOwnKey(POSITION_ALIASES, norm)) return POSITION_ALIASES[norm];
  }
  const n = toNumber(position, NaN);
  return n === 0 || n === 1 || n === 4 ? n : n === 2 || n === 3 ? "global_note" : fallback;
}

export const exportWorldbookPosition = (pos) => (wbHasOwnKey(EXPORT_POSITIONS, pos) ? EXPORT_POSITIONS[pos] : "after_char");

export function parseWorldInfoKeysText(text, preserveRegex = false) {
  const raw = String(text || "");
  if (!preserveRegex) return raw.split(/[\n,，、]+/).map((k) => k.trim()).filter(Boolean);
  const parts = [];
  let cur = "", inRegex = false, inClass = false, braceDepth = 0, escaped = false;
  for (const ch of raw) {
    if (escaped) { cur += ch; escaped = false; }
    else if (inRegex) {
      cur += ch;
      if (ch === "\\") escaped = true;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) inRegex = false;
    } else if (ch === "\\") {
      cur += ch; escaped = true;
    } else if (ch === "{") {
      cur += ch; braceDepth++;
    } else if (ch === "}" && braceDepth > 0) {
      cur += ch; braceDepth--;
    } else if (braceDepth === 0 && (ch === "," || ch === "，" || ch === "\n" || ch === "、")) {
      parts.push(cur); cur = "";
    } else {
      if (ch === "/" && !cur.trim()) inRegex = true;
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((k) => k.trim()).filter(Boolean);
}

const optionalExtras = (e) => ({
  ...(e.caseSensitive !== undefined || e.case_sensitive !== undefined ? { caseSensitive: toBool(e.caseSensitive ?? e.case_sensitive, false) } : {}),
  ...(e.preventRecursion !== undefined || e.prevent_recursion !== undefined ? { preventRecursion: toBool(e.preventRecursion ?? e.prevent_recursion, false) } : {}),
  ...(e.delayUntilRecursion !== undefined || e.delay_until_recursion !== undefined ? { delayUntilRecursion: e.delayUntilRecursion ?? e.delay_until_recursion } : {}),
  ...(e.excludeRecursion !== undefined || e.exclude_recursion !== undefined ? { excludeRecursion: toBool(e.excludeRecursion ?? e.exclude_recursion, false) } : {}),
  ...(e.extensions && typeof e.extensions === "object" ? { extensions: structuredClone(e.extensions) } : {}),
});

export function normalizeWorldbookEntry(entry = {}) {
  const useRx = toBool(entry.useRegex ?? entry.use_regex, false);
  const parseList = (a, b, inp) => (
    Array.isArray(a) ? a
      : Array.isArray(b) ? b
      : typeof a === "string" ? parseWorldInfoKeysText(a, useRx)
      : typeof b === "string" ? parseWorldInfoKeysText(b, useRx)
      : typeof inp === "string" ? parseWorldInfoKeysText(inp, useRx) : []
  ).map((k) => String(k).trim()).filter(Boolean);
  const keys = parseList(entry.keys, entry.key, entry.keyInput);
  const keysecondary = parseList(entry.keysecondary, entry.secondary_keys, entry.keysecondaryInput);
  const disabled = toBool(entry.disable, false) || toBool(entry.disabled, false);
  const position = normalizeWorldbookPosition(entry.position, 1);
  const defaultDepth = position === 4 || position === "at_depth" ? 4 : 0;
  return {
    uid: entry.uid != null ? toNumber(entry.uid, null) : null,
    keys, keyInput: typeof entry.keyInput === "string" ? entry.keyInput.replace(/、/g, ", ") : keys.join(", "),
    keysecondary, keysecondaryInput: typeof entry.keysecondaryInput === "string" ? entry.keysecondaryInput.replace(/、/g, ", ") : keysecondary.join(", "),
    name: entry.name || "", content: entry.content || "", comment: entry.comment || entry.name || "",
    enabled: entry.enabled !== undefined ? toBool(entry.enabled, !disabled) : !disabled,
    constant: toBool(entry.constant), selective: toBool(entry.selective, true),
    order: toNumber(entry.order, toNumber(entry.insertion_order, toNumber(entry.priority, 0))),
    position,
    depth: toNumber(entry.depth, defaultDepth), probability: toNumber(entry.probability, 100),
    useProbability: toBool(entry.useProbability, toBool(entry.use_probability, true)),
    useRegex: toBool(entry.useRegex, toBool(entry.use_regex)),
    scanDepth: toNumber(entry.scanDepth, toNumber(entry.scan_depth, 2)),
    group: entry.group || "",
    contextPercent: Math.max(0, Math.min(100, toNumber(entry.contextPercent, toNumber(entry.context_percent, 100)))),
    budgetCap: Math.max(0, toNumber(entry.budgetCap, toNumber(entry.budget_cap, 0))),
    overflowAlert: toBool(entry.overflowAlert, toBool(entry.overflow_alert)),
    scope: entry.scope || "character",
    ...optionalExtras(entry),
  };
}

export function applyWorldbookSortPreference(entries, preference = "none") {
  const list = Array.isArray(entries) ? entries : [];
  if (preference === "order-to-idx") return list.map((entry, index) => ({ entry, index })).sort((a, b) => a.entry.order - b.entry.order || a.index - b.index).map((x) => x.entry);
  if (preference === "idx-to-order") return list.map((e, i) => (e ? { ...e, order: (i + 1) * 10 } : e));
  return list;
}

export function normalizeWorldbookEntries(entries, sortPreference = "none") {
  const list = Array.isArray(entries)
    ? entries.filter(Boolean).map(normalizeWorldbookEntry)
    : entries && typeof entries === "object"
      ? Object.keys(entries).sort((a, b) => Number(a) - Number(b)).map((k) => {
          const e = entries[k];
          return e && typeof e === "object" && e.uid == null ? { ...e, uid: k } : e;
        }).filter(Boolean).map(normalizeWorldbookEntry)
      : [];
  return applyWorldbookSortPreference(list, sortPreference);
}

export function exportWorldbookEntry(entry, index) {
  const order = toNumber(entry.order, toNumber(entry.insertion_order, toNumber(entry.priority, 0)));
  const defaultDepth = entry.position === 4 || entry.position === "at_depth" ? 4 : 0;
  const depth = toNumber(entry.depth, defaultDepth), scanDepth = toNumber(entry.scanDepth, toNumber(entry.scan_depth, 2));
  const useProb = entry.useProbability !== false, useRx = !!entry.useRegex;
  const ctxPct = toNumber(entry.contextPercent, 100), cap = toNumber(entry.budgetCap, 0), ov = !!entry.overflowAlert;
  return {
    uid: entry.uid != null ? entry.uid : index, key: entry.keys, keysecondary: Array.isArray(entry.keysecondary) ? entry.keysecondary : [], keys: entry.keys,
    comment: entry.comment, content: entry.content, enabled: entry.enabled !== false, constant: !!entry.constant,
    selective: !!entry.selective, order, position: entry.position, disable: entry.enabled === false,
    probability: toNumber(entry.probability, 100), useProbability: useProb, use_probability: useProb,
    depth, scanDepth, scan_depth: scanDepth, group: entry.group || "", useRegex: useRx, use_regex: useRx,
    contextPercent: ctxPct, context_percent: ctxPct, budgetCap: cap, budget_cap: cap,
    overflowAlert: ov, overflow_alert: ov, scope: entry.scope || "character",
    ...optionalExtras(entry),
  };
}

export function buildWorldbookData(entries = [], options = {}) {
  return {
    name: typeof options.name === "string" ? options.name : "Character Worldbook",
    entries: normalizeWorldbookEntries(entries, options.sortPreference || "none").map(exportWorldbookEntry),
  };
}

export function extractWorldbookEntries(raw) {
  const root = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  const book = root?.character_book && typeof root.character_book === "object" ? root.character_book : root;
  const entries = (book?.entries && (Array.isArray(book.entries) || typeof book.entries === "object"))
    ? book.entries
    : (root?.worldInfo || root?.world_info || []);
  return normalizeWorldbookEntries(entries);
}

export function countWorldbookText(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const text = list.map((e) => [e.comment, e.content, ...(Array.isArray(e.keys) ? e.keys : []), ...(Array.isArray(e.keysecondary) ? e.keysecondary : [])].filter(Boolean).join(" ")).join("\n");
  const chars = Array.from(text).length;
  return { entries: list.length, characters: chars, words: (text.match(/[\p{L}\p{N}_]+/gu) || []).length, tokens: Math.ceil(chars / 4) };
}

export function simulateWorldbookTriggers(entries = [], text = "") {
  const raw = String(text || ""), hay = raw.toLowerCase();
  const match = (keys = [], useRx = false, cs = false) => keys.filter((k) => {
    const s = String(k || "").trim();
    if (!s) return false;
    if (useRx) {
      try {
        const m = s.match(/^\/([\s\S]*)\/([gimsuy]*)$/);
        return new RegExp(m ? m[1] : s, m ? m[2] : (cs ? "" : "i")).test(raw);
      } catch { return false; }
    }
    return cs ? raw.includes(s) : hay.includes(s.toLowerCase());
  });
  return (Array.isArray(entries) ? entries : []).map((e, index) => {
    const entry = normalizeWorldbookEntry(e);
    if (entry.enabled === false) return null;
    if (entry.constant) return { entry, index, matchedKeys: [], matchedSecondaryKeys: [], reason: "constant" };
    const matchedKeys = match(entry.keys, entry.useRegex, !!entry.caseSensitive);
    if (!matchedKeys.length) return null;
    const matchedSecondaryKeys = match(entry.keysecondary, entry.useRegex, !!entry.caseSensitive);
    if (entry.selective && entry.keysecondary.length && !matchedSecondaryKeys.length) return null;
    return { entry, index, matchedKeys, matchedSecondaryKeys, reason: "key" };
  }).filter(Boolean).sort((a, b) => a.entry.order - b.entry.order || a.index - b.index)
    .map(({ entry, index, matchedKeys, matchedSecondaryKeys, reason }) => ({
      index, comment: entry.comment, keys: entry.keys, keysecondary: entry.keysecondary,
      matchedKeys, matchedSecondaryKeys, reason, constant: entry.constant, selective: entry.selective, order: entry.order, position: entry.position,
    }));
}

export function parseWorldbookTriggerTerms(raw = "", useRegex = false) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const clean = (v) => String(v || "").trim().replace(/^['"]|['"]$/g, ""), terms = [];
  if (useRegex) {
    const m = /^\s*\(([^()]+(?:\|[^()]+)+)\)\s*$/.exec(text);
    if (m) m[1].split("|").forEach((p) => { const t = clean(p); if (t) terms.push({ text: t, mode: "regex-branch" }); });
    else if (/[\n,，、]/.test(text)) text.split(/[\n,，、]+/).forEach((p) => { const t = clean(p); if (t) terms.push({ text: t, mode: "regex" }); });
    else terms.push({ text, mode: "regex" });
  } else {
    text.split(/[\n,，、|]+/).forEach((p) => { const t = clean(p); if (t) terms.push({ text: t, mode: "keyword" }); });
  }
  const seen = new Set();
  return terms.filter((t) => { const k = t.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

export function buildWorldbookReminderPreview(entry = {}) {
  const n = normalizeWorldbookEntry(entry);
  const pIn = typeof entry.keyInput === "string" ? entry.keyInput : typeof entry.keys === "string" ? entry.keys : n.keyInput || n.keys.join(", ");
  const sIn = typeof entry.keysecondaryInput === "string" ? entry.keysecondaryInput : typeof entry.keysecondary === "string" ? entry.keysecondary : n.keysecondaryInput || n.keysecondary.join(", ");
  const primary = parseWorldbookTriggerTerms(pIn, n.useRegex), secondary = parseWorldbookTriggerTerms(sIn, n.useRegex);
  const blocks = [], title = n.comment || n.name || "当前世界书条目";
  const fmt = (head, mode, extra = "") => `<system-reminder>\n${head}\n生效条目: ${title}\n匹配方式: ${mode}\n${extra ? `${extra}\n` : ""}插入位置: ${n.position}\n排序: ${n.order}\n</system-reminder>`;
  if (n.constant) blocks.push(fmt("常驻条目", "constant"));
  primary.forEach((t) => blocks.push(fmt(`触发词: ${t.text}`, t.mode, n.selective && secondary.length ? "Secondary 条件: 需同时命中任一 Secondary Key" : "")));
  if (n.selective) secondary.forEach((t) => blocks.push(fmt(`Secondary Key: ${t.text}`, t.mode, "选择性触发条件")));
  return blocks.join("\n");
}
