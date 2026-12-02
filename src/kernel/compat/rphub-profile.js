import { buildCardData, getCardDataRoot } from "./card.js";
import { isDowngradedRphubRegex, normalizeRegexScript } from "./regex.js";
import { normalizeUiTemplate } from "./ui-template.js";
import { normalizeWorldbookEntries, toBool, toNumber } from "./worldbook.js";
import {
  sanitizeCharacterExtensions,
  scanRawUnknownRphubFields,
  validateExportCandidate,
  validateRawRphubNumericFields,
} from "../integrity-gate.js";

function asArrayEntries(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return Object.values(v);
  return [];
}

function firstNonEmpty(...candidates) {
  for (const c of candidates) {
    const arr = asArrayEntries(c);
    if (arr.length) return arr;
  }
  return [];
}

export function inspectRphubImport(rawPayload, source = "rphub-import") {
  const root = getCardDataRoot(rawPayload || {});
  const numericValidation = validateRawRphubNumericFields(root, { context: source });
  const quarantined = scanRawUnknownRphubFields(root, { source });
  const downgradedRegex = [];
  const ext = root?.extensions && typeof root.extensions === "object" ? root.extensions : {};
  const rawRegex = firstNonEmpty(ext.regex_scripts, root?.regexScripts, root?.regex_scripts, root?.scripts);
  for (const item of rawRegex) {
    if (isDowngradedRphubRegex(item)) downgradedRegex.push(item);
  }
  return {
    root,
    ok: numericValidation.ok !== false && downgradedRegex.length === 0,
    numericValidation,
    quarantined,
    downgradedRegex,
  };
}

export function normalizeRphubImport(rawPayload, source = "rphub-import") {
  const report = inspectRphubImport(rawPayload, source);
  const raw = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
  const root = report.root || {};
  const ext = root.extensions && typeof root.extensions === "object" ? root.extensions : (raw.extensions && typeof raw.extensions === "object" ? raw.extensions : {});
  const dp = root.depth_prompt || ext.depth_prompt || raw.depth_prompt || {};

  const rawWi = firstNonEmpty(
    root.character_book?.entries,
    root.characterBook?.entries,
    root.worldInfo,
    root.world_info,
    root.entries,
    raw.character_book?.entries,
    raw.worldInfo
  );
  const worldInfo = normalizeWorldbookEntries(rawWi).filter(
    (e) => e && (String(e.content || "").trim() || String(e.comment || "").trim() || (e.keys && e.keys.length))
  );

  const rawRx = firstNonEmpty(ext.regex_scripts, root.regexScripts, root.regex_scripts, root.scripts, raw.regexScripts);
  const regexScripts = rawRx
    .map((s) => normalizeRegexScript(s))
    .filter((s) => s && (String(s.scriptName || "").trim() || String(s.findRegex || "").trim()));

  const rawUi = firstNonEmpty(ext.rp_hub_ui_templates, ext.ui_templates, root.uiTemplates, root.ui_templates, root.templates, raw.uiTemplates);
  const uiTemplates = rawUi
    .map((t) => {
      if (!t || typeof t !== "object") return null;
      const cleaned = { ...t };
      delete cleaned.changeLog;
      delete cleaned.model;
      delete cleaned.version;
      return normalizeUiTemplate(cleaned);
    })
    .filter((t) => t && (String(t.name || "").trim() || String(t.htmlTemplate || t.html || "").trim()));

  const altG = Array.isArray(root.alternate_greetings)
    ? root.alternate_greetings.map((g) => String(g ?? ""))
    : Array.isArray(raw.alternate_greetings)
      ? raw.alternate_greetings.map((g) => String(g ?? ""))
      : [];

  const talkVal = root.talkativeness ?? ext.talkativeness ?? raw.talkativeness;
  const favVal = root.fav ?? ext.fav ?? raw.fav;
  const apVal = root.avatar_prompt ?? ext.avatar_prompt ?? raw.avatar_prompt ?? "";

  const card = {
    name: String(root.name ?? raw.name ?? ""),
    description: String(root.description ?? raw.description ?? ""),
    personality: String(root.personality ?? raw.personality ?? ""),
    scenario: String(root.scenario ?? raw.scenario ?? ""),
    first_mes: String(root.first_mes ?? raw.first_mes ?? ""),
    mes_example: String(root.mes_example ?? raw.mes_example ?? ""),
    creator_notes: String(root.creator_notes ?? raw.creator_notes ?? ""),
    system_prompt: String(root.system_prompt ?? raw.system_prompt ?? ""),
    post_history_instructions: String(root.post_history_instructions ?? raw.post_history_instructions ?? ""),
    alternate_greetings: altG,
    talkativeness: talkVal !== undefined && talkVal !== null ? String(talkVal) : "0.5",
    fav: toBool(favVal, false),
    avatar_prompt: String(apVal || ""),
    tags: Array.isArray(root.tags) ? root.tags.slice() : Array.isArray(raw.tags) ? raw.tags.slice() : [],
    depth_prompt: {
      prompt: String(dp.prompt || ""),
      depth: toNumber(dp.depth, 4),
      role: String(dp.role || "system"),
    },
    worldInfo,
    regexScripts,
    uiTemplates,
    extensions: {
      ...ext,
      ...(ext.rp_hub_watermark ? { rp_hub_watermark: ext.rp_hub_watermark } : {}),
    },
  };

  const sanRes = sanitizeCharacterExtensions(card);
  if (sanRes && typeof sanRes === "object") {
    if (sanRes.character && typeof sanRes.character === "object") {
      Object.assign(card, sanRes.character);
    }
    if (Array.isArray(sanRes.quarantine) && sanRes.quarantine.length) {
      report.quarantined = [...(report.quarantined || []), ...sanRes.quarantine];
    }
  }
  return { card, report };
}

export function exportRphubCard(card) {
  const validation = validateExportCandidate(card);
  const payload = buildCardData(card);
  return { ok: validation.ok !== false, validation, payload };
}
