const toSet = (s) => Object.freeze(new Set(s.split(" ")));

export const DEFAULT_EXTENSION_ALLOWLIST = Object.freeze([
  "extensions.regex_scripts", "extensions.rp_hub_ui_templates", "extensions.myrp_ui_templates", "extensions.ui_templates",
  "extensions.depth_prompt", "extensions.talkativeness", "extensions.fav",
  "extensions.avatar_prompt", "extensions.world", "extensions.rp_hub_watermark",
]);

const CANONICAL_CHARACTER_FIELDS = toSet("id name description personality scenario first_mes mes_example creator_notes system_prompt post_history_instructions alternate_greetings group_only_greetings creator character_version character_book_name avatar_prompt talkativeness fav tags avatar extensions depth_prompt worldInfo regexScripts uiTemplates htmlPluginPages");
const RAW_CARD_FIELDS = toSet("id name description personality scenario first_mes mes_example creator_notes system_prompt post_history_instructions alternate_greetings avatar_prompt talkativeness fav tags avatar extensions depth_prompt character_book characterBook worldInfo world_info entries regexScripts regex_scripts scripts uiTemplates ui_templates templates htmlPluginPages htmlPlugins creator character_version group_only_greetings");
const CHARACTER_BOOK_FIELDS = toSet("name entries");
const WORLDBOOK_ENTRY_FIELDS = toSet("uid id key keys keyInput keysecondary keysecondaryInput secondary_keys name content comment enabled disable disabled constant selective order insertion_order priority position depth probability useProbability use_probability useRegex use_regex caseSensitive case_sensitive preventRecursion prevent_recursion delayUntilRecursion delay_until_recursion excludeRecursion exclude_recursion extensions secondaryKeys scanDepth scan_depth group contextPercent context_percent budgetCap budget_cap overflowAlert overflow_alert scope");
const REGEX_SCRIPT_FIELDS = toSet("id scope scriptName script_name name findRegex find_regex regex flags regexFlags rawReplacement replacement replaceString replace_string placement enabled disabled markdownOnly markdown_only promptOnly trimStrings substituteRegex substitute_regex prompt_only runOnEdit run_on_edit minDepth min_depth maxDepth max_depth");
const UI_TEMPLATE_FIELDS = toSet("id name enabled scope order placement position htmlTemplate template html cssTemplate css jsTemplate js initialVariableState variableState variables variableSchema schema changeLog updateMode");
const DEPTH_PROMPT_FIELDS = toSet("prompt depth role");
const UNSAFE_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const WI_PRIM = "name content comment position group scope keyInput keysecondaryInput".split(" ");
const WI_STR_ARR = "keys key keysecondary secondary_keys".split(" ");
const WI_BOOL = "enabled disable disabled constant selective useProbability use_probability useRegex use_regex caseSensitive case_sensitive preventRecursion prevent_recursion excludeRecursion exclude_recursion overflowAlert overflow_alert".split(" ");
const WI_NUM = "order insertion_order priority depth scanDepth scan_depth probability contextPercent context_percent budgetCap budget_cap".split(" ");
const RX_PRIM = "id scope scriptName script_name name findRegex find_regex regex flags regexFlags rawReplacement replacement replaceString replace_string".split(" ");
const RX_BOOL = "enabled disabled markdownOnly markdown_only promptOnly prompt_only runOnEdit run_on_edit".split(" ");
const RX_NUM = "minDepth min_depth maxDepth max_depth".split(" ");
const UI_PRIM = "id name scope placement position htmlTemplate template html cssTemplate css jsTemplate js updateMode".split(" ");
const UI_OBJ = "initialVariableState variableState variables".split(" ");
const CARD_PRIM = "id name description personality scenario first_mes mes_example creator_notes system_prompt post_history_instructions avatar avatar_prompt talkativeness creator character_version".split(" ");

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = (src, f) => Object.prototype.hasOwnProperty.call(src || {}, f);
const isInvalidNumber = (v) => v === "" || v == null || typeof v === "boolean" || Array.isArray(v) || (typeof v === "string" && !v.trim()) || !Number.isFinite(Number(v));
const isValidBool = (v) => v == null || v === "" || typeof v === "boolean" || v === 0 || v === 1 || (typeof v === "string" && ["true", "false", "1", "0"].includes(v.trim().toLowerCase()));
const normalizeEntryList = (e) => Array.isArray(e) ? e.filter(Boolean) : isPlainObject(e) ? Object.values(e).filter(Boolean) : [];

const CHECKERS = {
  primitive: [(v) => v == null || ["string", "number", "boolean"].includes(typeof v), "invalid primitive"],
  boolean: [isValidBool, "invalid boolean"],
  array: [Array.isArray, "invalid array"],
  object: [isPlainObject, "invalid object"],
  number: [(v) => v == null || !isInvalidNumber(v), "invalid number"],
  strOrArr: [(v) => v == null || typeof v === "string" || Array.isArray(v), "invalid string-or-array"],
};

function checkFields(errors, path, src, fields, kind) {
  if (!isPlainObject(src)) return;
  const [pred, label] = CHECKERS[kind];
  for (const f of fields) {
    if (hasOwn(src, f) && !pred(src[f])) errors.push(`${label}: ${path}.${f}`);
  }
}

function validateNumber(errors, path, value) {
  if (isInvalidNumber(value)) errors.push(`invalid number: ${path}`);
}

function validateCollectionShape(errors, path, value, allowedObject = false) {
  if (value == null || Array.isArray(value) || (allowedObject && isPlainObject(value))) return;
  errors.push(`invalid collection: ${path}`);
}

function validateCardFields(errors, path, src) {
  checkFields(errors, path, src, CARD_PRIM, "primitive");
  checkFields(errors, path, src, ["fav"], "boolean");
  checkFields(errors, path, src, ["tags", "alternate_greetings", "group_only_greetings"], "array");
  checkFields(errors, path, src, ["extensions", "depth_prompt", "character_book", "characterBook"], "object");
}

function validateWorldbookEntries(errors, path, entries) {
  normalizeEntryList(entries).forEach((entry, i) => {
    const p = `${path}.${i}`;
    checkFields(errors, p, entry, WI_PRIM, "primitive");
    checkFields(errors, p, entry, WI_STR_ARR, "strOrArr");
    checkFields(errors, p, entry, WI_BOOL, "boolean");
    checkFields(errors, p, entry, WI_NUM, "number");
  });
}

function validateRegexScripts(errors, path, scripts) {
  (Array.isArray(scripts) ? scripts : []).forEach((s, i) => {
    const p = `${path}.${i}`;
    checkFields(errors, p, s, RX_PRIM, "primitive");
    checkFields(errors, p, s, RX_BOOL, "boolean");
    checkFields(errors, p, s, RX_NUM, "number");
  });
}

function validateUiTemplates(errors, path, templates) {
  (Array.isArray(templates) ? templates : []).forEach((t, i) => {
    if (!isPlainObject(t)) return;
    const p = `${path}.${i}`;
    checkFields(errors, p, t, UI_PRIM, "primitive");
    checkFields(errors, p, t, ["enabled"], "boolean");
    checkFields(errors, p, t, UI_OBJ, "object");
    for (const f of ["variableSchema", "schema"]) {
      if (hasOwn(t, f) && t[f] != null && typeof t[f] !== "string" && !isPlainObject(t[f]) && !Array.isArray(t[f])) errors.push(`invalid object: ${p}.${f}`);
    }
    checkFields(errors, p, t, ["changeLog"], "array");
    checkFields(errors, p, t, ["order"], "number");
  });
}

function normalizeAllowlist(paths = []) {
  return [...DEFAULT_EXTENSION_ALLOWLIST, ...(Array.isArray(paths) ? paths : [])].filter(
    (p) => typeof p === "string" && /^extensions\.[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(p) && !p.split(".").some((s) => UNSAFE_PATH_KEYS.has(s))
  );
}

function setPath(target, parts, value) {
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => UNSAFE_PATH_KEYS.has(String(p)))) return;
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!hasOwn(cur, parts[i]) || !isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = clone(value);
}

function getPath(source, parts) {
  let cur = source;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object" || !hasOwn(cur, p)) return undefined;
    cur = cur[p];
  }
  return cur;
}

function removePath(source, parts) {
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => UNSAFE_PATH_KEYS.has(String(p)))) return;
  const stack = [];
  let cur = source;
  for (const p of parts.slice(0, -1)) {
    if (!hasOwn(cur, p) || !isPlainObject(cur[p])) return;
    stack.push([cur, p]);
    cur = cur[p];
  }
  const leaf = parts[parts.length - 1];
  if (!hasOwn(cur, leaf)) return;
  delete cur[leaf];
  for (let i = stack.length - 1; i >= 0; i--) {
    const [parent, key] = stack[i];
    if (isPlainObject(parent[key]) && !Object.keys(parent[key]).length) delete parent[key];
  }
}

function makeQuarantineItem({ characterId, source, path, rootPath, value, rootValue, reason, now }) {
  return Object.freeze({
    characterId: typeof characterId === "string" ? characterId : "",
    source: typeof source === "string" && source ? source : "unknown",
    path, rootPath,
    value: clone(value),
    rootValue: clone(rootValue === undefined ? value : rootValue),
    reason,
    createdAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    status: "quarantined",
  });
}

function scanObjectFields(src, allowed, path, reason, options, items) {
  if (!isPlainObject(src)) return;
  for (const key of Object.keys(src)) {
    if (!allowed.has(key)) items.push(makeQuarantineItem({ ...options, path: `${path}.${key}`, rootPath: `${path}.${key}`, value: src[key], rootValue: src[key], reason }));
  }
}

function scanObjectListFields(src, allowed, path, reason, options, items) {
  normalizeEntryList(src).forEach((entry, i) => scanObjectFields(entry, allowed, `${path}.${i}`, reason, options, items));
}

export function scanRawUnknownRphubFields(root = {}, options = {}) {
  const data = isPlainObject(root?.data) ? root.data : root;
  const items = [];
  if (!isPlainObject(data)) return Object.freeze(items);
  scanObjectFields(data, RAW_CARD_FIELDS, "data", "unknown-card-field", options, items);
  scanObjectFields(data.depth_prompt, DEPTH_PROMPT_FIELDS, "depth_prompt", "unknown-depth-prompt-field", options, items);

  for (const [book, p] of [[data.character_book, "character_book"], [data.characterBook, "characterBook"]]) {
    if (isPlainObject(book)) {
      scanObjectFields(book, CHARACTER_BOOK_FIELDS, p, "unknown-character-book-field", options, items);
      scanObjectListFields(book.entries, WORLDBOOK_ENTRY_FIELDS, `${p}.entries`, "unknown-worldbook-entry-field", options, items);
    }
  }
  for (const [val, p] of [[data.worldInfo, "worldInfo"], [data.world_info, "world_info"], [data.entries, "entries"]]) {
    scanObjectListFields(val, WORLDBOOK_ENTRY_FIELDS, p, "unknown-worldbook-entry-field", options, items);
  }
  for (const [val, p] of [[data.regexScripts, "regexScripts"], [data.regex_scripts, "regex_scripts"], [data.scripts, "scripts"]]) {
    scanObjectListFields(val, REGEX_SCRIPT_FIELDS, p, "unknown-regex-script-field", options, items);
  }
  for (const [val, p] of [[data.uiTemplates, "uiTemplates"], [data.ui_templates, "ui_templates"], [data.templates, "templates"]]) {
    scanObjectListFields(val, UI_TEMPLATE_FIELDS, p, "unknown-ui-template-field", options, items);
  }
  if (isPlainObject(data.extensions)) {
    scanObjectFields(data.extensions.depth_prompt, DEPTH_PROMPT_FIELDS, "extensions.depth_prompt", "unknown-depth-prompt-field", options, items);
    scanObjectListFields(data.extensions.regex_scripts, REGEX_SCRIPT_FIELDS, "extensions.regex_scripts", "unknown-regex-script-field", options, items);
    scanObjectListFields(data.extensions.rp_hub_ui_templates, UI_TEMPLATE_FIELDS, "extensions.rp_hub_ui_templates", "unknown-ui-template-field", options, items);
    scanObjectListFields(data.extensions.myrp_ui_templates, UI_TEMPLATE_FIELDS, "extensions.myrp_ui_templates", "unknown-ui-template-field", options, items);
    scanObjectListFields(data.extensions.ui_templates, UI_TEMPLATE_FIELDS, "extensions.ui_templates", "unknown-ui-template-field", options, items);
  }
  return Object.freeze(items);
}

function collectQuarantineItems(value, path, rootPath, options = {}) {
  if (isPlainObject(value) && Object.keys(value).length) {
    return Object.keys(value).flatMap((k) => collectQuarantineItems(value[k], `${path}.${k}`, rootPath, options));
  }
  return [makeQuarantineItem({ ...options, path, rootPath, value, reason: "unknown-extension" })];
}

export function splitAllowedExtensions(extensions = {}, options = {}) {
  const src = isPlainObject(extensions) ? extensions : {};
  const allowed = {}, rejected = clone(src) || {};
  const allowlist = normalizeAllowlist(options.customExtensionAllowlist || options.allowlist || []);
  for (const path of allowlist) {
    const parts = path.split(".").slice(1);
    const val = getPath(src, parts);
    if (val === undefined) continue;
    setPath(allowed, parts, val);
    removePath(rejected, parts);
  }
  const quarantine = Object.keys(rejected).flatMap((k) => collectQuarantineItems(rejected[k], `extensions.${k}`, `extensions.${k}`, { ...options, rootValue: rejected[k] }));
  return Object.freeze({ allowed: Object.freeze(allowed), quarantine: Object.freeze(quarantine), allowlist: Object.freeze(allowlist) });
}

export function getCustomExtensionAllowlist(options = {}) {
  if (Array.isArray(options.customExtensionAllowlist)) return options.customExtensionAllowlist;
  return Array.isArray(options.options?.customExtensionAllowlist) ? options.options.customExtensionAllowlist : [];
}

export function validateRawRphubNumericFields(root = {}, options = {}) {
  const errors = [];
  const data = isPlainObject(root?.data) ? root.data : root;
  if (!isPlainObject(data)) return Object.freeze({ ok: true, errors: Object.freeze(errors), context: options.context || "import" });
  const ext = isPlainObject(data.extensions) ? data.extensions : {};

  validateCardFields(errors, "data", data);
  checkFields(errors, "extensions", ext, ["talkativeness", "avatar_prompt", "world", "rp_hub_watermark"], "primitive");
  checkFields(errors, "extensions", ext, ["fav"], "boolean");
  checkFields(errors, "extensions", ext, ["depth_prompt"], "object");
  for (const [p, v] of [["depth_prompt", data.depth_prompt], ["extensions.depth_prompt", ext.depth_prompt]]) {
    checkFields(errors, p, v, ["prompt", "role"], "primitive");
    checkFields(errors, p, v, ["depth"], "number");
  }

  for (const [p, v] of [["character_book.entries", data.character_book?.entries], ["characterBook.entries", data.characterBook?.entries], ["worldInfo", data.worldInfo], ["world_info", data.world_info], ["entries", data.entries]]) {
    validateCollectionShape(errors, p, v, true);
    validateWorldbookEntries(errors, p, v);
  }
  for (const [p, v] of [["extensions.regex_scripts", ext.regex_scripts], ["regexScripts", data.regexScripts], ["regex_scripts", data.regex_scripts], ["scripts", data.scripts]]) {
    validateCollectionShape(errors, p, v);
    validateRegexScripts(errors, p, v);
  }
  for (const [p, v] of [["extensions.rp_hub_ui_templates", ext.rp_hub_ui_templates], ["extensions.myrp_ui_templates", ext.myrp_ui_templates], ["extensions.ui_templates", ext.ui_templates], ["uiTemplates", data.uiTemplates], ["ui_templates", data.ui_templates], ["templates", data.templates]]) {
    validateCollectionShape(errors, p, v);
    validateUiTemplates(errors, p, v);
  }
  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors), context: options.context || "import" });
}

export function validateExportCandidate(character = {}, options = {}) {
  const errors = [];
  if (!isPlainObject(character)) errors.push("character must be an object");
  for (const key of Object.keys(character || {})) {
    if (!CANONICAL_CHARACTER_FIELDS.has(key)) errors.push(`unknown top-level field: ${key}`);
  }
  validateCardFields(errors, "character", character);
  validateNumber(errors, "depth_prompt.depth", character?.depth_prompt?.depth);
  validateCollectionShape(errors, "worldInfo", character?.worldInfo);
  validateCollectionShape(errors, "regexScripts", character?.regexScripts);
  validateCollectionShape(errors, "uiTemplates", character?.uiTemplates);

  (Array.isArray(character.worldInfo) ? character.worldInfo : []).forEach((e, i) => {
    const p = `worldInfo.${i}`;
    checkFields(errors, p, e, WI_PRIM, "primitive");
    checkFields(errors, p, e, WI_STR_ARR, "strOrArr");
    checkFields(errors, p, e, WI_BOOL, "boolean");
    for (const f of ["order", "depth", "scanDepth", "probability"]) validateNumber(errors, `${p}.${f}`, e?.[f]);
    if (e?.contextPercent !== undefined) validateNumber(errors, `${p}.contextPercent`, e.contextPercent);
    if (e?.budgetCap !== undefined) validateNumber(errors, `${p}.budgetCap`, e.budgetCap);
  });

  (Array.isArray(character.uiTemplates) ? character.uiTemplates : []).forEach((t, i) => {
    const p = `uiTemplates.${i}`;
    checkFields(errors, p, t, UI_PRIM, "primitive");
    checkFields(errors, p, t, ["enabled"], "boolean");
    checkFields(errors, p, t, UI_OBJ, "object");
    checkFields(errors, p, t, ["changeLog"], "array");
    if (hasOwn(t, "htmlTemplate") && t.htmlTemplate === null) errors.push(`empty overwrite: ${p}.htmlTemplate`);
    if (t?.order !== undefined) validateNumber(errors, `${p}.order`, t.order);
  });

  (Array.isArray(character.regexScripts) ? character.regexScripts : []).forEach((s, i) => {
    const p = `regexScripts.${i}`;
    checkFields(errors, p, s, RX_PRIM, "primitive");
    checkFields(errors, p, s, RX_BOOL, "boolean");
    if (hasOwn(s, "replacement") && s.replacement === null) errors.push(`empty overwrite: ${p}.replacement`);
    if (s?.minDepth != null) validateNumber(errors, `${p}.minDepth`, s.minDepth);
    if (s?.maxDepth != null) validateNumber(errors, `${p}.maxDepth`, s.maxDepth);
  });

  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors), context: options.context || "export" });
}

export function stripUnknownCanonicalFields(character = {}) {
  const clean = {};
  if (!isPlainObject(character)) return clean;
  for (const key of Object.keys(character)) {
    if (CANONICAL_CHARACTER_FIELDS.has(key)) clean[key] = clone(character[key]);
  }
  return clean;
}

export function sanitizeCharacterExtensions(character = {}, options = {}) {
  const split = splitAllowedExtensions(character.extensions || {}, {
    customExtensionAllowlist: getCustomExtensionAllowlist(options),
    source: options.source || "export",
    characterId: character.id || "",
    now: options.now,
  });
  return Object.freeze({ character: Object.freeze({ ...character, extensions: split.allowed }), quarantine: split.quarantine });
}
