const POSITION_ALIASES = {
  before_char: 0,
  before_character: 0,
  character_top: 0,
  before_examples: 0,
  after_char: 1,
  after_character: 1,
  character_bottom: 1,
  after_examples: 1,
  at_depth: 4,
  system_top: "system_top",
  global_note: "global_note",
  author_note: "global_note",
  an_top: "global_note",
  an_bottom: "global_note",
  user_top: "user_top",
  assistant_top: "assistant_top",
};

const EXPORT_POSITIONS = {
  0: "before_char",
  1: "after_char",
  4: "at_depth",
  before_char: "before_char",
  after_char: "after_char",
  at_depth: "at_depth",
  system_top: "system_top",
  global_note: "global_note",
  user_top: "user_top",
  assistant_top: "assistant_top",
};

export function toNumber(value, fallback) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean" || Array.isArray(value)) return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === "true" || value === "1" || value === 1) return true;
  if (value === false || value === "false" || value === "0" || value === 0) return false;
  return !!value;
}

export function normalizeWorldbookPosition(position, fallback = 1) {
  if (typeof position === "string" && POSITION_ALIASES[position] !== undefined) return POSITION_ALIASES[position];
  if (typeof position === "string") {
    const normalized = position.trim().toLowerCase().replace(/\s+/g, "_");
    if (POSITION_ALIASES[normalized] !== undefined) return POSITION_ALIASES[normalized];
  }
  const n = Number(position);
  if (n === 0 || n === 1 || n === 4) return n;
  if (n === 2 || n === 3) return "global_note";
  return fallback;
}

export function exportWorldbookPosition(position) {
  return EXPORT_POSITIONS[position] || "after_char";
}

export function parseWorldInfoKeysText(text, preserveRegex = false) {
  const rawText = String(text || "");
  if (!preserveRegex) return rawText.split(/[\n,，、]+/).map((k) => k.trim()).filter(Boolean);
  const parts = [];
  let current = "";
  let inRegex = false;
  let inClass = false;
  let escaped = false;
  for (const ch of rawText) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (inRegex) {
      current += ch;
      if (ch === "\\") escaped = true;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) inRegex = false;
    } else if (ch === "," || ch === "，" || ch === "\n" || ch === "、") {
      parts.push(current);
      current = "";
    } else {
      if (ch === "/" && !current.trim()) inRegex = true;
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((k) => k.trim()).filter(Boolean);
}

export function normalizeWorldbookEntry(entry = {}) {
  const useRxFlag = toBool(entry.useRegex ?? entry.use_regex, false);
  const rawKeys = Array.isArray(entry.keys) ? entry.keys : Array.isArray(entry.key) ? entry.key : typeof entry.keys === "string" ? parseWorldInfoKeysText(entry.keys, useRxFlag) : typeof entry.keyInput === "string" ? parseWorldInfoKeysText(entry.keyInput, useRxFlag) : [];
  const keys = rawKeys.map((key) => String(key).trim()).filter(Boolean);
  const rawSecondaryKeys = Array.isArray(entry.keysecondary) ? entry.keysecondary : Array.isArray(entry.secondary_keys) ? entry.secondary_keys : typeof entry.keysecondary === "string" ? parseWorldInfoKeysText(entry.keysecondary, useRxFlag) : typeof entry.keysecondaryInput === "string" ? parseWorldInfoKeysText(entry.keysecondaryInput, useRxFlag) : [];
  const keysecondary = rawSecondaryKeys.map((key) => String(key).trim()).filter(Boolean);
  const disabled = entry.disable === true || entry.disabled === true;
  const enabled = entry.enabled !== undefined ? toBool(entry.enabled, !disabled) : !disabled;
  return {
    uid: entry.uid != null ? toNumber(entry.uid, null) : null,
    keys,
    keyInput: typeof entry.keyInput === "string" ? entry.keyInput.replace(/、/g, ", ") : keys.join(", "),
    keysecondary,
    keysecondaryInput: typeof entry.keysecondaryInput === "string" ? entry.keysecondaryInput.replace(/、/g, ", ") : keysecondary.join(", "),
    name: entry.name || "",
    content: entry.content || "",
    comment: entry.comment || entry.name || "",
    enabled,
    constant: toBool(entry.constant),
    selective: toBool(entry.selective, true),
    order: toNumber(entry.order, toNumber(entry.insertion_order, toNumber(entry.priority, 0))),
    position: normalizeWorldbookPosition(entry.position, 1),
    depth: toNumber(entry.depth, 0),
    probability: toNumber(entry.probability, 100),
    useProbability: toBool(entry.useProbability, toBool(entry.use_probability, true)),
    useRegex: toBool(entry.useRegex, toBool(entry.use_regex)),
    scanDepth: toNumber(entry.scanDepth, toNumber(entry.scan_depth, 2)),
    group: entry.group || "",
    contextPercent: Math.max(0, Math.min(100, toNumber(entry.contextPercent, toNumber(entry.context_percent, 100)))),
    budgetCap: Math.max(0, toNumber(entry.budgetCap, toNumber(entry.budget_cap, 0))),
    overflowAlert: toBool(entry.overflowAlert, toBool(entry.overflow_alert)),
    scope: entry.scope || "character",
    ...(entry.caseSensitive !== undefined || entry.case_sensitive !== undefined ? { caseSensitive: toBool(entry.caseSensitive ?? entry.case_sensitive, false) } : {}),
    ...(entry.preventRecursion !== undefined || entry.prevent_recursion !== undefined ? { preventRecursion: toBool(entry.preventRecursion ?? entry.prevent_recursion, false) } : {}),
    ...(entry.delayUntilRecursion !== undefined || entry.delay_until_recursion !== undefined ? { delayUntilRecursion: entry.delayUntilRecursion ?? entry.delay_until_recursion } : {}),
    ...(entry.excludeRecursion !== undefined || entry.exclude_recursion !== undefined ? { excludeRecursion: toBool(entry.excludeRecursion ?? entry.exclude_recursion, false) } : {}),
    ...(entry.extensions && typeof entry.extensions === "object" ? { extensions: structuredClone(entry.extensions) } : {}),
  };
}

export function normalizeWorldbookEntries(entries, sortPreference = "none") {
  const normalized = Array.isArray(entries)
    ? entries.filter(Boolean).map(normalizeWorldbookEntry)
    : entries && typeof entries === "object"
      ? Object.keys(entries)
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => {
          const entry = entries[key];
          return entry && typeof entry === "object" && entry.uid == null ? { ...entry, uid: key } : entry;
        })
        .filter(Boolean)
        .map(normalizeWorldbookEntry)
      : [];
  return applyWorldbookSortPreference(normalized, sortPreference);
}

export function applyWorldbookSortPreference(entries, preference = "none") {
  const list = Array.isArray(entries) ? entries : [];
  if (preference === "order-to-idx") {
    return list
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => a.entry.order !== b.entry.order ? a.entry.order - b.entry.order : a.index - b.index)
      .map((item) => item.entry);
  }
  if (preference === "idx-to-order") {
    list.forEach((entry, index) => { if (entry) entry.order = (index + 1) * 10; });
  }
  return list;
}

export function exportWorldbookEntry(entry, index) {
  const order = toNumber(entry.order, toNumber(entry.insertion_order, toNumber(entry.priority, 0)));
  const depth = toNumber(entry.depth, 0);
  const scanDepth = toNumber(entry.scanDepth, toNumber(entry.scan_depth, 2));
  const keysecondary = Array.isArray(entry.keysecondary) ? entry.keysecondary : [];
  return {
    uid: index,
    key: entry.keys,
    keysecondary,
    keys: entry.keys,
    comment: entry.comment,
    content: entry.content,
    enabled: entry.enabled !== false,
    constant: !!entry.constant,
    selective: !!entry.selective,
    order,
    position: entry.position,
    disable: entry.enabled === false,
    probability: toNumber(entry.probability, 100),
    useProbability: entry.useProbability !== false,
    use_probability: entry.useProbability !== false,
    depth,
    scanDepth,
    scan_depth: scanDepth,
    group: entry.group || "",
    useRegex: !!entry.useRegex,
    use_regex: !!entry.useRegex,
    contextPercent: toNumber(entry.contextPercent, 100),
    context_percent: toNumber(entry.contextPercent, 100),
    budgetCap: toNumber(entry.budgetCap, 0),
    budget_cap: toNumber(entry.budgetCap, 0),
    overflowAlert: !!entry.overflowAlert,
    overflow_alert: !!entry.overflowAlert,
    scope: entry.scope || "character",
    ...(entry.caseSensitive !== undefined || entry.case_sensitive !== undefined ? { caseSensitive: toBool(entry.caseSensitive ?? entry.case_sensitive, false) } : {}),
    ...(entry.preventRecursion !== undefined || entry.prevent_recursion !== undefined ? { preventRecursion: toBool(entry.preventRecursion ?? entry.prevent_recursion, false) } : {}),
    ...(entry.delayUntilRecursion !== undefined || entry.delay_until_recursion !== undefined ? { delayUntilRecursion: entry.delayUntilRecursion ?? entry.delay_until_recursion } : {}),
    ...(entry.excludeRecursion !== undefined || entry.exclude_recursion !== undefined ? { excludeRecursion: toBool(entry.excludeRecursion ?? entry.exclude_recursion, false) } : {}),
    ...(entry.extensions && typeof entry.extensions === "object" ? { extensions: structuredClone(entry.extensions) } : {}),
  };
}

export function buildWorldbookData(entries = [], options = {}) {
  const normalizedEntries = normalizeWorldbookEntries(entries, options.sortPreference || "none");
  return {
    name: typeof options.name === "string" ? options.name : "Character Worldbook",
    entries: normalizedEntries.map(exportWorldbookEntry),
  };
}

export function extractWorldbookEntries(raw) {
  const root = raw && raw.data && typeof raw.data === "object" ? raw.data : raw;
  const book = root && root.character_book && typeof root.character_book === "object" ? root.character_book : root;
  const entries = book && Array.isArray(book.entries) ? book.entries : Array.isArray(root?.worldInfo) ? root.worldInfo : Array.isArray(root?.world_info) ? root.world_info : [];
  return normalizeWorldbookEntries(entries);
}

export function countWorldbookText(entries = []) {
  const text = (Array.isArray(entries) ? entries : []).map((entry) => [entry.comment, entry.content, ...(Array.isArray(entry.keys) ? entry.keys : []), ...(Array.isArray(entry.keysecondary) ? entry.keysecondary : [])].filter(Boolean).join(" ")).join("\n");
  const chars = Array.from(text).length;
  const words = (text.match(/[\p{L}\p{N}_]+/gu) || []).length;
  return { entries: Array.isArray(entries) ? entries.length : 0, characters: chars, words, tokens: Math.ceil(chars / 4) };
}

export function simulateWorldbookTriggers(entries = [], text = "") {
  const haystack = String(text || "").toLowerCase();
  function matchKeys(keys = []) {
    return keys.filter((key) => key && haystack.includes(String(key).toLowerCase()));
  }
  return (Array.isArray(entries) ? entries : []).map((entry, index) => ({ entry: normalizeWorldbookEntry(entry), index })).map(({ entry, index }) => {
    if (entry.enabled === false) return false;
    if (entry.constant) return { entry, index, matchedKeys: [], matchedSecondaryKeys: [], reason: "constant" };
    const matchedKeys = matchKeys(entry.keys);
    if (!matchedKeys.length) return false;
    const matchedSecondaryKeys = matchKeys(entry.keysecondary);
    if (entry.selective && entry.keysecondary.length && !matchedSecondaryKeys.length) return false;
    return { entry, index, matchedKeys, matchedSecondaryKeys, reason: "key" };
  }).filter(Boolean).sort((a, b) => a.entry.order !== b.entry.order ? a.entry.order - b.entry.order : a.index - b.index).map(({ entry, index, matchedKeys, matchedSecondaryKeys, reason }) => ({ index, comment: entry.comment, keys: entry.keys, keysecondary: entry.keysecondary, matchedKeys, matchedSecondaryKeys, reason, constant: entry.constant, selective: entry.selective, order: entry.order, position: entry.position }));
}

export function parseWorldbookTriggerTerms(raw = "", useRegex = false) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const clean = (value) => String(value || "").trim().replace(/^['"]|['"]$/g, "");
  const terms = [];
  if (useRegex) {
    const match = /^\s*\(([^()]+(?:\|[^()]+)+)\)\s*$/.exec(text);
    if (match) match[1].split("|").forEach((part) => { const term = clean(part); if (term) terms.push({ text: term, mode: "regex-branch" }); });
    else if (/[\n,，、]/.test(text)) text.split(/[\n,，、]+/).forEach((part) => { const term = clean(part); if (term) terms.push({ text: term, mode: "regex" }); });
    else terms.push({ text, mode: "regex" });
  } else {
    text.split(/[\n,，、|]+/).forEach((part) => { const term = clean(part); if (term) terms.push({ text: term, mode: "keyword" }); });
  }
  const seen = new Set();
  return terms.filter((term) => {
    const key = term.text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function buildWorldbookReminderPreview(entry = {}) {
  const normalized = normalizeWorldbookEntry(entry);
  const primaryInput = typeof entry.keyInput === "string" ? entry.keyInput : typeof entry.keys === "string" ? entry.keys : normalized.keyInput || normalized.keys.join(", ");
  const secondaryInput = typeof entry.keysecondaryInput === "string" ? entry.keysecondaryInput : typeof entry.keysecondary === "string" ? entry.keysecondary : normalized.keysecondaryInput || normalized.keysecondary.join(", ");
  const primary = parseWorldbookTriggerTerms(primaryInput, normalized.useRegex);
  const secondary = parseWorldbookTriggerTerms(secondaryInput, normalized.useRegex);
  const blocks = [];
  const push = (label, term, extra = "") => {
    blocks.push(`<system-reminder>\n${label}: ${term.text}\n生效条目: ${normalized.comment || normalized.name || "当前世界书条目"}\n匹配方式: ${term.mode}\n${extra ? `${extra}\n` : ""}插入位置: ${normalized.position}\n排序: ${normalized.order}\n</system-reminder>`);
  };
  if (normalized.constant) blocks.push(`<system-reminder>\n常驻条目\n生效条目: ${normalized.comment || normalized.name || "当前世界书条目"}\n匹配方式: constant\n插入位置: ${normalized.position}\n排序: ${normalized.order}\n</system-reminder>`);
  primary.forEach((term) => push("触发词", term, normalized.selective && secondary.length ? "Secondary 条件: 需同时命中任一 Secondary Key" : ""));
  if (normalized.selective) secondary.forEach((term) => push("Secondary Key", term, "选择性触发条件"));
  return blocks.join("\n");
}
