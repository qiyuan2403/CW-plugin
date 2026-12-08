import { buildCardData, getCardDataRoot } from "./card.js";
import { isDowngradedRphubRegex, normalizeRegexScript } from "./regex.js";
import { normalizeUiTemplate } from "./ui-template.js";
import { normalizeWorldbookEntries, toBool, toNumber } from "./worldbook.js";
import { sanitizeCharacterExtensions, scanRawUnknownRphubFields, validateExportCandidate, validateRawRphubNumericFields } from "../integrity-gate.js";

const asArrayEntries = (v) => Array.isArray(v) ? v : (v && typeof v === "object" ? Object.values(v) : []);
const firstNonEmpty = (...cands) => { for (const c of cands) { const a = asArrayEntries(c); if (a.length) return a; } return []; };

export function inspectRphubImport(rawPayload, source = "rphub-import") {
  const root = getCardDataRoot(rawPayload || {});
  const numericValidation = validateRawRphubNumericFields(root, { context: source });
  const quarantined = scanRawUnknownRphubFields(root, { source });
  const ext = root?.extensions && typeof root.extensions === "object" ? root.extensions : {};
  const downgradedRegex = firstNonEmpty(root?.regexScripts, ext.regex_scripts, root?.regex_scripts, root?.scripts).filter(isDowngradedRphubRegex);
  return { root, ok: numericValidation.ok !== false && !downgradedRegex.length, numericValidation, quarantined, downgradedRegex };
}

export function normalizeRphubImport(rawPayload, source = "rphub-import") {
  const report = inspectRphubImport(rawPayload, source);
  const raw = rawPayload && typeof rawPayload === "object" ? rawPayload : {}, root = report.root || {};
  const ext = root.extensions && typeof root.extensions === "object" ? root.extensions : (raw.extensions && typeof raw.extensions === "object" ? raw.extensions : {});
  const dp = root.depth_prompt || ext.depth_prompt || raw.depth_prompt || {};

  const worldInfo = normalizeWorldbookEntries(firstNonEmpty(root.character_book?.entries, root.characterBook?.entries, root.worldInfo, root.world_info, root.entries, raw.character_book?.entries, raw.worldInfo))
    .filter((e) => e && (String(e.content || "").trim() || String(e.comment || "").trim() || e.keys?.length));

  const regexScripts = firstNonEmpty(root.regexScripts, ext.regex_scripts, root.regex_scripts, root.scripts, raw.regexScripts)
    .map(normalizeRegexScript).filter((s) => s && (String(s.scriptName || "").trim() || String(s.findRegex || "").trim()));

  const uiTemplates = firstNonEmpty(root.uiTemplates, ext.rp_hub_ui_templates, ext.myrp_ui_templates, ext.ui_templates, root.ui_templates, root.templates, raw.uiTemplates)
    .map((t) => {
      if (!t || typeof t !== "object") return null;
      const { changeLog, model, version, ...cleaned } = t;
      return normalizeUiTemplate(cleaned);
    })
    .filter((t) => t && (String(t.name || "").trim() || String(t.htmlTemplate || t.html || "").trim()));

  const str = (k) => String(root[k] ?? raw[k] ?? "");
  const talkVal = root.talkativeness ?? ext.talkativeness ?? raw.talkativeness;
  const groupOnly = Array.isArray(root.group_only_greetings) ? root.group_only_greetings : Array.isArray(raw.group_only_greetings) ? raw.group_only_greetings : [];
  const htmlPages = Array.isArray(root.htmlPluginPages) ? root.htmlPluginPages : Array.isArray(raw.htmlPluginPages) ? raw.htmlPluginPages : [];
  const bookName = String(root.character_book?.name ?? root.characterBook?.name ?? raw.character_book?.name ?? "").trim();
  const card = {
    name: str("name"), description: str("description"), personality: str("personality"), scenario: str("scenario"),
    first_mes: str("first_mes"), mes_example: str("mes_example"), creator_notes: str("creator_notes"),
    system_prompt: str("system_prompt"), post_history_instructions: str("post_history_instructions"),
    alternate_greetings: (Array.isArray(root.alternate_greetings) ? root.alternate_greetings : Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings : []).map((g) => String(g ?? "")),
    ...(groupOnly.length ? { group_only_greetings: groupOnly.map((g) => String(g ?? "")) } : {}),
    ...(str("creator").trim() ? { creator: str("creator").trim() } : {}),
    ...(str("character_version").trim() ? { character_version: str("character_version").trim() } : {}),
    ...(htmlPages.length ? { htmlPluginPages: structuredClone(htmlPages) } : {}),
    ...(bookName ? { character_book_name: bookName } : {}),
    talkativeness: talkVal != null ? String(talkVal) : "0.5",
    fav: toBool(root.fav ?? ext.fav ?? raw.fav, false),
    avatar_prompt: String(root.avatar_prompt ?? ext.avatar_prompt ?? raw.avatar_prompt ?? ""),
    tags: Array.isArray(root.tags) ? root.tags.slice() : Array.isArray(raw.tags) ? raw.tags.slice() : [],
    depth_prompt: { prompt: String(dp.prompt || ""), depth: toNumber(dp.depth, 4), role: String(dp.role || "system") },
    worldInfo, regexScripts, uiTemplates,
    extensions: { ...ext, ...(ext.rp_hub_watermark ? { rp_hub_watermark: ext.rp_hub_watermark } : {}) },
  };

  const sanRes = sanitizeCharacterExtensions(card, { source });
  if (sanRes?.character && typeof sanRes.character === "object") Object.assign(card, sanRes.character);
  if (sanRes?.quarantine?.length) report.quarantined = [...(report.quarantined || []), ...sanRes.quarantine];
  return { card, report };
}

export function exportRphubCard(card) {
  const validation = validateExportCandidate(card);
  return { ok: validation.ok !== false, validation, payload: buildCardData(card) };
}
