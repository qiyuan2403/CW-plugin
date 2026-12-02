export const DEFAULT_EXTENSION_ALLOWLIST = Object.freeze([
  "extensions.regex_scripts",
  "extensions.rp_hub_ui_templates",
  "extensions.depth_prompt",
  "extensions.talkativeness",
  "extensions.fav",
  "extensions.avatar_prompt",
  "extensions.world",
  "extensions.rp_hub_watermark",
]);

const CANONICAL_CHARACTER_FIELDS = Object.freeze(new Set([
  "id",
  "name",
  "description",
  "personality",
  "scenario",
  "first_mes",
  "mes_example",
  "creator_notes",
  "system_prompt",
  "post_history_instructions",
  "alternate_greetings",
  "avatar_prompt",
  "talkativeness",
  "fav",
  "tags",
  "avatar",
  "avatar_prompt",
  "talkativeness",
  "fav",
  "extensions",
  "depth_prompt",
  "worldInfo",
  "regexScripts",
  "uiTemplates",
  "htmlPluginPages",
]));

const RAW_CARD_FIELDS = Object.freeze(new Set([
  "id",
  "name",
  "description",
  "personality",
  "scenario",
  "first_mes",
  "mes_example",
  "creator_notes",
  "system_prompt",
  "post_history_instructions",
  "alternate_greetings",
  "avatar_prompt",
  "talkativeness",
  "fav",
  "tags",
  "avatar",
  "avatar_prompt",
  "talkativeness",
  "fav",
  "extensions",
  "depth_prompt",
  "character_book",
  "characterBook",
  "worldInfo",
  "world_info",
  "regexScripts",
  "regex_scripts",
  "scripts",
  "uiTemplates",
  "ui_templates",
  "templates",
  "htmlPluginPages",
  "htmlPlugins",
  "creator",
  "character_version",
  "alternate_greetings",
  "group_only_greetings",
]));

const CHARACTER_BOOK_FIELDS = Object.freeze(new Set(["name", "entries"]));

const WORLDBOOK_ENTRY_FIELDS = Object.freeze(new Set([
  "uid",
  "id",
  "key",
  "keys",
  "keyInput",
  "keysecondary",
  "keysecondaryInput",
  "secondary_keys",
  "name",
  "content",
  "comment",
  "enabled",
  "disable",
  "disabled",
  "constant",
  "selective",
  "order",
  "insertion_order",
  "priority",
  "position",
  "depth",
  "probability",
  "useProbability",
  "use_probability",
  "useRegex",
  "use_regex",
  "caseSensitive",
  "case_sensitive",
  "preventRecursion",
  "prevent_recursion",
  "delayUntilRecursion",
  "delay_until_recursion",
  "excludeRecursion",
  "exclude_recursion",
  "extensions",
  "secondaryKeys",
  "scanDepth",
  "scan_depth",
  "group",
  "contextPercent",
  "context_percent",
  "budgetCap",
  "budget_cap",
  "overflowAlert",
  "overflow_alert",
  "scope",
]));

const REGEX_SCRIPT_FIELDS = Object.freeze(new Set([
  "id",
  "scope",
  "scriptName",
  "script_name",
  "name",
  "findRegex",
  "find_regex",
  "regex",
  "flags",
  "regexFlags",
  "rawReplacement",
  "replacement",
  "replaceString",
  "replace_string",
  "placement",
  "enabled",
  "disabled",
  "markdownOnly",
  "markdown_only",
  "promptOnly",
  "trimStrings",
  "substituteRegex",
  "substitute_regex",
  "prompt_only",
  "runOnEdit",
  "run_on_edit",
  "minDepth",
  "min_depth",
  "maxDepth",
  "max_depth",
]));

const UI_TEMPLATE_FIELDS = Object.freeze(new Set([
  "id",
  "name",
  "enabled",
  "scope",
  "order",
  "placement",
  "htmlTemplate",
  "template",
  "html",
  "initialVariableState",
  "variableState",
  "variables",
  "variableSchema",
  "schema",
  "changeLog",
  "updateMode",
]));

const DEPTH_PROMPT_FIELDS = Object.freeze(new Set(["prompt", "depth", "role"]));

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isInvalidNumber(value) {
  if (value === "" || value === null || value === undefined || typeof value === "boolean" || Array.isArray(value)) return true;
  if (typeof value === "string" && value.trim() === "") return true;
  return !Number.isFinite(Number(value));
}

function validateNumber(errors, path, value) {
  if (isInvalidNumber(value)) {
    errors.push(`invalid number: ${path}`);
  }
}

function validateNumberIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !Object.prototype.hasOwnProperty.call(source, field)) return;
  if (source[field] === null || source[field] === undefined) return;
  validateNumber(errors, `${path}.${field}`, source[field]);
}

function isObjectLike(value) {
  return !!value && typeof value === "object";
}

function isValidPrimitive(value) {
  return value === null || value === undefined || ["string", "number", "boolean"].includes(typeof value);
}

function isValidBooleanValue(value) {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return value === 0 || value === 1;
  if (typeof value === "string") return ["true", "false", "1", "0"].includes(value.trim().toLowerCase());
  return false;
}

function validatePrimitiveIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !hasOwn(source, field)) return;
  if (!isValidPrimitive(source[field])) errors.push(`invalid primitive: ${path}.${field}`);
}

function validateBooleanIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !hasOwn(source, field)) return;
  if (!isValidBooleanValue(source[field])) errors.push(`invalid boolean: ${path}.${field}`);
}

function validateArrayIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !hasOwn(source, field)) return;
  if (!Array.isArray(source[field])) errors.push(`invalid array: ${path}.${field}`);
}

function validateObjectIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !hasOwn(source, field)) return;
  if (!isPlainObject(source[field])) errors.push(`invalid object: ${path}.${field}`);
}

function validateStringOrArrayIfPresent(errors, path, source, field) {
  if (!isPlainObject(source) || !hasOwn(source, field)) return;
  if (source[field] === null || source[field] === undefined) return;
  if (typeof source[field] !== "string" && !Array.isArray(source[field])) errors.push(`invalid string-or-array: ${path}.${field}`);
}

function validateDepthPrompt(errors, path, source) {
  if (!isPlainObject(source)) return;
  ["prompt", "role"].forEach((field) => validatePrimitiveIfPresent(errors, path, source, field));
  validateNumberIfPresent(errors, path, source, "depth");
}

function validateCardFields(errors, path, source) {
  if (!isPlainObject(source)) return;
  ["id", "name", "description", "personality", "scenario", "first_mes", "mes_example", "creator_notes", "system_prompt", "post_history_instructions", "avatar", "avatar_prompt", "talkativeness", "creator", "character_version"].forEach((field) => validatePrimitiveIfPresent(errors, path, source, field));
  validateBooleanIfPresent(errors, path, source, "fav");
  validateArrayIfPresent(errors, path, source, "tags");
  validateArrayIfPresent(errors, path, source, "alternate_greetings");
  validateArrayIfPresent(errors, path, source, "group_only_greetings");
  validateObjectIfPresent(errors, path, source, "extensions");
  validateObjectIfPresent(errors, path, source, "depth_prompt");
  validateObjectIfPresent(errors, path, source, "character_book");
  validateObjectIfPresent(errors, path, source, "characterBook");
}

function validateKnownExtensionFields(errors, path, extensions) {
  if (!isPlainObject(extensions)) return;
  ["talkativeness", "avatar_prompt", "world", "rp_hub_watermark"].forEach((field) => validatePrimitiveIfPresent(errors, path, extensions, field));
  validateBooleanIfPresent(errors, path, extensions, "fav");
  validateObjectIfPresent(errors, path, extensions, "depth_prompt");
  validateCollectionShape(errors, `${path}.regex_scripts`, extensions.regex_scripts);
  validateCollectionShape(errors, `${path}.rp_hub_ui_templates`, extensions.rp_hub_ui_templates);
  validateCollectionShape(errors, `${path}.ui_templates`, extensions.ui_templates);
}

function normalizeEntryList(entries) {
  if (Array.isArray(entries)) return entries.filter(Boolean);
  if (isPlainObject(entries)) return Object.keys(entries).map((key) => entries[key]).filter(Boolean);
  return [];
}

function validateWorldbookEntries(errors, path, entries) {
  normalizeEntryList(entries).forEach((entry, index) => {
    if (!isPlainObject(entry)) return;
    ["name", "content", "comment", "position", "group", "scope", "keyInput", "keysecondaryInput"].forEach((field) => validatePrimitiveIfPresent(errors, `${path}.${index}`, entry, field));
    ["keys", "key", "keysecondary", "secondary_keys"].forEach((field) => validateStringOrArrayIfPresent(errors, `${path}.${index}`, entry, field));
    ["enabled", "disable", "disabled", "constant", "selective", "useProbability", "use_probability", "useRegex", "use_regex", "caseSensitive", "case_sensitive", "preventRecursion", "prevent_recursion", "excludeRecursion", "exclude_recursion", "overflowAlert", "overflow_alert"].forEach((field) => validateBooleanIfPresent(errors, `${path}.${index}`, entry, field));
    ["order", "insertion_order", "priority", "depth", "scanDepth", "scan_depth", "probability", "contextPercent", "context_percent", "budgetCap", "budget_cap"].forEach((field) => validateNumberIfPresent(errors, `${path}.${index}`, entry, field));
  });
}

function validateRegexScripts(errors, path, scripts) {
  (Array.isArray(scripts) ? scripts : []).forEach((script, index) => {
    if (!isPlainObject(script)) return;
    ["id", "scope", "scriptName", "script_name", "name", "findRegex", "find_regex", "regex", "flags", "regexFlags", "rawReplacement", "replacement", "replaceString", "replace_string"].forEach((field) => validatePrimitiveIfPresent(errors, `${path}.${index}`, script, field));
    ["enabled", "disabled", "markdownOnly", "markdown_only", "promptOnly", "prompt_only", "runOnEdit", "run_on_edit"].forEach((field) => validateBooleanIfPresent(errors, `${path}.${index}`, script, field));
    ["minDepth", "min_depth", "maxDepth", "max_depth"].forEach((field) => validateNumberIfPresent(errors, `${path}.${index}`, script, field));
  });
}

function validateUiTemplates(errors, path, templates) {
  (Array.isArray(templates) ? templates : []).forEach((template, index) => {
    if (!isPlainObject(template)) return;
    ["id", "name", "scope", "placement", "htmlTemplate", "template", "html", "updateMode"].forEach((field) => validatePrimitiveIfPresent(errors, `${path}.${index}`, template, field));
    validateBooleanIfPresent(errors, `${path}.${index}`, template, "enabled");
    ["initialVariableState", "variableState", "variables"].forEach((field) => validateObjectIfPresent(errors, `${path}.${index}`, template, field));
    if (hasOwn(template, "variableSchema") && isObjectLike(template.variableSchema) && !isPlainObject(template.variableSchema) && !Array.isArray(template.variableSchema)) errors.push(`invalid object: ${path}.${index}.variableSchema`);
    if (hasOwn(template, "schema") && isObjectLike(template.schema) && !isPlainObject(template.schema) && !Array.isArray(template.schema)) errors.push(`invalid object: ${path}.${index}.schema`);
    validateArrayIfPresent(errors, `${path}.${index}`, template, "changeLog");
    validateNumberIfPresent(errors, `${path}.${index}`, template, "order");
  });
}

function validateCollectionShape(errors, path, value, allowedObject = false) {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) return;
  if (allowedObject && isPlainObject(value)) return;
  errors.push(`invalid collection: ${path}`);
}

function normalizeAllowlist(paths = []) {
  return [...DEFAULT_EXTENSION_ALLOWLIST, ...(Array.isArray(paths) ? paths : [])]
    .filter((path) => typeof path === "string"
      && /^extensions\.[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(path)
      && !path.split(".").some((seg) => UNSAFE_PATH_KEYS.has(seg)));
}

const UNSAFE_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function setPath(target, parts, value) {
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => UNSAFE_PATH_KEYS.has(String(p)))) return;
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!Object.prototype.hasOwnProperty.call(cursor, part) || !isPlainObject(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  const leaf = parts[parts.length - 1];
  if (UNSAFE_PATH_KEYS.has(String(leaf))) return;
  cursor[leaf] = clone(value);
}

function getPath(source, parts) {
  let cursor = source;
  for (const part of parts) {
    if (!isPlainObject(cursor) && typeof cursor !== "object") return undefined;
    if (cursor == null || !Object.prototype.hasOwnProperty.call(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function removePath(source, parts) {
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => UNSAFE_PATH_KEYS.has(String(p)))) return;
  const stack = [];
  let cursor = source;
  for (const part of parts.slice(0, -1)) {
    if (!Object.prototype.hasOwnProperty.call(cursor, part) || !isPlainObject(cursor[part])) return;
    stack.push([cursor, part]);
    cursor = cursor[part];
  }
  const leaf = parts[parts.length - 1];
  if (!Object.prototype.hasOwnProperty.call(cursor, leaf)) return;
  delete cursor[leaf];
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const [parent, key] = stack[index];
    if (isPlainObject(parent[key]) && Object.keys(parent[key]).length === 0) delete parent[key];
  }
}

function makeQuarantineItem({ characterId, source, path, rootPath, value, rootValue, reason, now }) {
  const createdAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return Object.freeze({
    characterId: typeof characterId === "string" ? characterId : "",
    source: typeof source === "string" && source ? source : "unknown",
    path,
    rootPath,
    value: clone(value),
    rootValue: clone(rootValue === undefined ? value : rootValue),
    reason,
    createdAt,
    status: "quarantined",
  });
}

function hasOwn(source, field) {
  return Object.prototype.hasOwnProperty.call(source || {}, field);
}

function addUnknownFieldItem(items, source, key, path, reason, options = {}) {
  items.push(makeQuarantineItem({
    characterId: options.characterId,
    source: options.source,
    path: `${path}.${key}`,
    rootPath: `${path}.${key}`,
    value: source[key],
    rootValue: source[key],
    reason,
    now: options.now,
  }));
}

function scanObjectFields(source, allowedFields, path, reason, options, items) {
  if (!isPlainObject(source)) return;
  for (const key of Object.keys(source)) {
    if (!allowedFields.has(key)) addUnknownFieldItem(items, source, key, path, reason, options);
  }
}

function scanObjectListFields(source, allowedFields, path, reason, options, items) {
  const entries = normalizeEntryList(source);
  entries.forEach((entry, index) => scanObjectFields(entry, allowedFields, `${path}.${index}`, reason, options, items));
}

function scanDepthPromptFields(source, path, options, items) {
  scanObjectFields(source, DEPTH_PROMPT_FIELDS, path, "unknown-depth-prompt-field", options, items);
}

function scanKnownExtensionFields(extensions, options, items) {
  if (!isPlainObject(extensions)) return;
  scanDepthPromptFields(extensions.depth_prompt, "extensions.depth_prompt", options, items);
  scanObjectListFields(extensions.regex_scripts, REGEX_SCRIPT_FIELDS, "extensions.regex_scripts", "unknown-regex-script-field", options, items);
  scanObjectListFields(extensions.rp_hub_ui_templates, UI_TEMPLATE_FIELDS, "extensions.rp_hub_ui_templates", "unknown-ui-template-field", options, items);
}

export function scanRawUnknownRphubFields(root = {}, options = {}) {
  const data = isPlainObject(root?.data) ? root.data : root;
  const items = [];
  if (!isPlainObject(data)) return Object.freeze(items);

  scanObjectFields(data, RAW_CARD_FIELDS, "data", "unknown-card-field", options, items);
  scanDepthPromptFields(data.depth_prompt, "depth_prompt", options, items);

  const characterBook = isPlainObject(data.character_book) ? data.character_book : isPlainObject(data.characterBook) ? data.characterBook : null;
  if (characterBook) {
    scanObjectFields(characterBook, CHARACTER_BOOK_FIELDS, "character_book", "unknown-character-book-field", options, items);
    scanObjectListFields(characterBook.entries, WORLDBOOK_ENTRY_FIELDS, "character_book.entries", "unknown-worldbook-entry-field", options, items);
  }
  scanObjectListFields(data.worldInfo, WORLDBOOK_ENTRY_FIELDS, "worldInfo", "unknown-worldbook-entry-field", options, items);
  scanObjectListFields(data.world_info, WORLDBOOK_ENTRY_FIELDS, "world_info", "unknown-worldbook-entry-field", options, items);
  scanObjectListFields(data.regexScripts, REGEX_SCRIPT_FIELDS, "regexScripts", "unknown-regex-script-field", options, items);
  scanObjectListFields(data.regex_scripts, REGEX_SCRIPT_FIELDS, "regex_scripts", "unknown-regex-script-field", options, items);
  scanObjectListFields(data.scripts, REGEX_SCRIPT_FIELDS, "scripts", "unknown-regex-script-field", options, items);
  scanObjectListFields(data.uiTemplates, UI_TEMPLATE_FIELDS, "uiTemplates", "unknown-ui-template-field", options, items);
  scanObjectListFields(data.ui_templates, UI_TEMPLATE_FIELDS, "ui_templates", "unknown-ui-template-field", options, items);
  scanObjectListFields(data.templates, UI_TEMPLATE_FIELDS, "templates", "unknown-ui-template-field", options, items);

  if (isPlainObject(data.extensions)) scanKnownExtensionFields(data.extensions, options, items);

  return Object.freeze(items);
}

function collectQuarantineItems(value, path, rootPath, options = {}) {
  if (isPlainObject(value) && Object.keys(value).length) {
    return Object.keys(value).flatMap((key) => collectQuarantineItems(value[key], `${path}.${key}`, rootPath, options));
  }
  return [makeQuarantineItem({
    characterId: options.characterId,
    source: options.source,
    path,
    rootPath,
    value,
    rootValue: options.rootValue,
    reason: "unknown-extension",
    now: options.now,
  })];
}

export function splitAllowedExtensions(extensions = {}, options = {}) {
  const sourceExtensions = isPlainObject(extensions) ? extensions : {};
  const allowed = {};
  const rejected = clone(sourceExtensions) || {};
  const allowlist = normalizeAllowlist(options.customExtensionAllowlist || options.allowlist || []);

  for (const path of allowlist) {
    const parts = path.split(".").slice(1);
    const value = getPath(sourceExtensions, parts);
    if (value === undefined) continue;
    setPath(allowed, parts, value);
    removePath(rejected, parts);
  }

  const quarantine = Object.keys(rejected).flatMap((key) => collectQuarantineItems(rejected[key], `extensions.${key}`, `extensions.${key}`, { ...options, rootValue: rejected[key] }));

  return Object.freeze({ allowed: Object.freeze(allowed), quarantine: Object.freeze(quarantine), allowlist: Object.freeze(allowlist) });
}

export function getCustomExtensionAllowlist(options = {}) {
  if (Array.isArray(options.customExtensionAllowlist)) return options.customExtensionAllowlist;
  if (options.options && Array.isArray(options.options.customExtensionAllowlist)) return options.options.customExtensionAllowlist;
  return [];
}

export function validateRawRphubNumericFields(root = {}, options = {}) {
  const errors = [];
  const data = isPlainObject(root?.data) ? root.data : root;
  if (!isPlainObject(data)) return Object.freeze({ ok: true, errors: Object.freeze(errors), context: options.context || "import" });
  const extensions = isPlainObject(data.extensions) ? data.extensions : {};

  validateCardFields(errors, "data", data);
  validateKnownExtensionFields(errors, "extensions", extensions);

  validateDepthPrompt(errors, "depth_prompt", data.depth_prompt);
  validateDepthPrompt(errors, "extensions.depth_prompt", extensions.depth_prompt);

  const characterBook = isPlainObject(data.character_book) ? data.character_book : isPlainObject(data.characterBook) ? data.characterBook : null;
  validateObjectIfPresent(errors, "data", data, "character_book");
  validateObjectIfPresent(errors, "data", data, "characterBook");
  validateCollectionShape(errors, "character_book.entries", characterBook?.entries, true);
  validateCollectionShape(errors, "worldInfo", data.worldInfo, true);
  validateCollectionShape(errors, "world_info", data.world_info, true);
  validateWorldbookEntries(errors, "character_book.entries", characterBook?.entries);
  validateWorldbookEntries(errors, "worldInfo", data.worldInfo);
  validateWorldbookEntries(errors, "world_info", data.world_info);

  validateCollectionShape(errors, "extensions.regex_scripts", extensions.regex_scripts);
  validateCollectionShape(errors, "regexScripts", data.regexScripts);
  validateCollectionShape(errors, "regex_scripts", data.regex_scripts);
  validateCollectionShape(errors, "scripts", data.scripts);
  validateRegexScripts(errors, "extensions.regex_scripts", extensions.regex_scripts);
  validateRegexScripts(errors, "regexScripts", data.regexScripts);
  validateRegexScripts(errors, "regex_scripts", data.regex_scripts);
  validateRegexScripts(errors, "scripts", data.scripts);

  validateCollectionShape(errors, "extensions.rp_hub_ui_templates", extensions.rp_hub_ui_templates);
  validateCollectionShape(errors, "extensions.ui_templates", extensions.ui_templates);
  validateCollectionShape(errors, "uiTemplates", data.uiTemplates);
  validateCollectionShape(errors, "ui_templates", data.ui_templates);
  validateCollectionShape(errors, "templates", data.templates);
  validateUiTemplates(errors, "extensions.rp_hub_ui_templates", extensions.rp_hub_ui_templates);
  validateUiTemplates(errors, "extensions.ui_templates", extensions.ui_templates);
  validateUiTemplates(errors, "uiTemplates", data.uiTemplates);
  validateUiTemplates(errors, "ui_templates", data.ui_templates);
  validateUiTemplates(errors, "templates", data.templates);

  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors), context: options.context || "import" });
}

export function validateExportCandidate(character = {}, options = {}) {
  const errors = [];
  if (!isPlainObject(character)) errors.push("character must be an object");

  for (const key of Object.keys(character || {})) {
    if (!CANONICAL_CHARACTER_FIELDS.has(key)) errors.push(`unknown top-level field: ${key}`);
  }

  validateCardFields(errors, "character", character);

  const depth = character?.depth_prompt?.depth;
  validateNumber(errors, "depth_prompt.depth", depth);

  (Array.isArray(character.worldInfo) ? character.worldInfo : []).forEach((entry, index) => {
    ["name", "content", "comment", "position", "group", "scope", "keyInput", "keysecondaryInput"].forEach((field) => validatePrimitiveIfPresent(errors, `worldInfo.${index}`, entry, field));
    ["keys", "key", "keysecondary", "secondary_keys"].forEach((field) => validateStringOrArrayIfPresent(errors, `worldInfo.${index}`, entry, field));
    ["enabled", "disable", "disabled", "constant", "selective", "useProbability", "use_probability", "useRegex", "use_regex", "caseSensitive", "case_sensitive", "preventRecursion", "prevent_recursion", "excludeRecursion", "exclude_recursion", "overflowAlert", "overflow_alert"].forEach((field) => validateBooleanIfPresent(errors, `worldInfo.${index}`, entry, field));
    validateNumber(errors, `worldInfo.${index}.order`, entry?.order);
    validateNumber(errors, `worldInfo.${index}.depth`, entry?.depth);
    validateNumber(errors, `worldInfo.${index}.scanDepth`, entry?.scanDepth);
    validateNumber(errors, `worldInfo.${index}.probability`, entry?.probability);
    if (entry?.contextPercent !== undefined) validateNumber(errors, `worldInfo.${index}.contextPercent`, entry.contextPercent);
    if (entry?.budgetCap !== undefined) validateNumber(errors, `worldInfo.${index}.budgetCap`, entry.budgetCap);
  });

  (Array.isArray(character.uiTemplates) ? character.uiTemplates : []).forEach((template, index) => {
    ["id", "name", "scope", "placement", "htmlTemplate", "template", "html", "updateMode"].forEach((field) => validatePrimitiveIfPresent(errors, `uiTemplates.${index}`, template, field));
    validateBooleanIfPresent(errors, `uiTemplates.${index}`, template, "enabled");
    ["initialVariableState", "variableState", "variables"].forEach((field) => validateObjectIfPresent(errors, `uiTemplates.${index}`, template, field));
    validateArrayIfPresent(errors, `uiTemplates.${index}`, template, "changeLog");
    if (Object.prototype.hasOwnProperty.call(template || {}, "htmlTemplate") && template.htmlTemplate === null) errors.push(`empty overwrite: uiTemplates.${index}.htmlTemplate`);
    if (template?.order !== undefined) validateNumber(errors, `uiTemplates.${index}.order`, template.order);
  });

  (Array.isArray(character.regexScripts) ? character.regexScripts : []).forEach((script, index) => {
    ["id", "scope", "scriptName", "script_name", "name", "findRegex", "find_regex", "regex", "flags", "regexFlags", "rawReplacement", "replacement", "replaceString", "replace_string"].forEach((field) => validatePrimitiveIfPresent(errors, `regexScripts.${index}`, script, field));
    ["enabled", "disabled", "markdownOnly", "markdown_only", "promptOnly", "prompt_only", "runOnEdit", "run_on_edit"].forEach((field) => validateBooleanIfPresent(errors, `regexScripts.${index}`, script, field));
    if (Object.prototype.hasOwnProperty.call(script || {}, "replacement") && script.replacement === null) errors.push(`empty overwrite: regexScripts.${index}.replacement`);
    if (script?.minDepth !== null && script?.minDepth !== undefined) validateNumber(errors, `regexScripts.${index}.minDepth`, script.minDepth);
    if (script?.maxDepth !== null && script?.maxDepth !== undefined) validateNumber(errors, `regexScripts.${index}.maxDepth`, script.maxDepth);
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
  const customExtensionAllowlist = getCustomExtensionAllowlist(options);
  const split = splitAllowedExtensions(character.extensions || {}, { customExtensionAllowlist, source: options.source || "export", characterId: character.id || "", now: options.now });
  return Object.freeze({ character: Object.freeze({ ...character, extensions: split.allowed }), quarantine: split.quarantine });
}
