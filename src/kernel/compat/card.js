import { exportRegexScript } from "./regex.js";
import { exportUiTemplate } from "./ui-template.js";
import { exportWorldbookPosition, toNumber } from "./worldbook.js";

export function getCardDataRoot(raw) {
  return raw && raw.data && typeof raw.data === "object" ? raw.data : raw;
}

export function buildCardData(character = {}) {
  const uiExports = (character.uiTemplates || []).map(exportUiTemplate);
  const regexExports = character.regexScripts && character.regexScripts.length ? character.regexScripts.map(exportRegexScript) : undefined;
  const extensions = {
    ...(character.extensions && typeof character.extensions === "object" ? character.extensions : {}),
    talkativeness: character.talkativeness,
    fav: character.fav,
    avatar_prompt: character.avatar_prompt,
    depth_prompt: character.depth_prompt,
    regex_scripts: regexExports,
    rp_hub_ui_templates: uiExports,
  };
  extensions.rp_hub_watermark = (character.extensions && character.extensions.rp_hub_watermark) || "rp-hub";
  return {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name: character.name,
      description: character.description,
      personality: character.personality,
      scenario: character.scenario,
      first_mes: character.first_mes,
      mes_example: character.mes_example,
      creator_notes: character.creator_notes,
      system_prompt: character.system_prompt,
      post_history_instructions: character.post_history_instructions,
      tags: character.tags,
      creator: "角色卡工坊",
      character_version: "1.0",
      ...(Array.isArray(character.alternate_greetings) && character.alternate_greetings.length ? { alternate_greetings: character.alternate_greetings.map((g) => String(g ?? "")) } : {}),
      extensions,
      character_book: character.worldInfo && character.worldInfo.length ? {
        entries: character.worldInfo.map((entry, index) => {
          const order = toNumber(entry.order, toNumber(entry.insertion_order, toNumber(entry.priority, 0)));
          const depth = toNumber(entry.depth, 0);
          const scanDepth = toNumber(entry.scanDepth, toNumber(entry.scan_depth, 2));
          const secondaryKeys = Array.isArray(entry.keysecondary) ? entry.keysecondary : Array.isArray(entry.secondary_keys) ? entry.secondary_keys : [];
          return {
            keys: entry.keys,
            content: entry.content,
            enabled: entry.enabled !== false,
            insertion_order: order,
            name: entry.name || entry.keys && entry.keys[0] || "Entry",
            priority: order,
            id: index,
            comment: entry.comment,
            selective: entry.selective,
            secondary_keys: secondaryKeys,
            constant: entry.constant,
            position: exportWorldbookPosition(entry.position),
            depth,
            scanDepth,
            scan_depth: scanDepth,
            probability: toNumber(entry.probability, 100),
            useProbability: entry.useProbability !== false,
            use_probability: entry.useProbability !== false,
            useRegex: !!entry.useRegex,
            use_regex: !!entry.useRegex,
            group: entry.group,
            context_percent: entry.contextPercent,
            budget_cap: entry.budgetCap,
            overflow_alert: entry.overflowAlert,
            keysecondary: secondaryKeys,
            ...(entry.caseSensitive !== undefined ? { case_sensitive: !!entry.caseSensitive } : {}),
            ...(entry.preventRecursion !== undefined ? { prevent_recursion: !!entry.preventRecursion } : {}),
            ...(entry.delayUntilRecursion !== undefined ? { delay_until_recursion: entry.delayUntilRecursion } : {}),
            ...(entry.excludeRecursion !== undefined ? { exclude_recursion: !!entry.excludeRecursion } : {}),
            ...(entry.extensions && typeof entry.extensions === "object" ? { extensions: structuredClone(entry.extensions) } : {}),
          };
        }),
      } : undefined,
    },
  };
}

export function buildReadonlyExportCardData(character = {}) {
  return buildCardData(character || {});
}
