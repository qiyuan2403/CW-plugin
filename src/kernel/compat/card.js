import { exportRegexScript } from "./regex.js";
import { exportUiTemplate } from "./ui-template.js";
import { exportWorldbookPosition, toNumber } from "./worldbook.js";

export const getCardDataRoot = (raw) => (raw?.data && typeof raw.data === "object" ? raw.data : raw);

export function buildCardData(c = {}) {
  const baseExt = c.extensions && typeof c.extensions === "object" ? { ...c.extensions } : {};
  delete baseExt.regex_scripts;
  delete baseExt.ui_templates;
  const exportedUiTemplates = Array.isArray(c.uiTemplates) ? c.uiTemplates.filter(Boolean).map(exportUiTemplate) : [];
  const extensions = {
    ...baseExt,
    talkativeness: c.talkativeness, fav: c.fav, avatar_prompt: c.avatar_prompt, depth_prompt: c.depth_prompt,
    ...(c.regexScripts?.length ? { regex_scripts: c.regexScripts.map(exportRegexScript) } : {}),
    rp_hub_ui_templates: exportedUiTemplates,
    rp_hub_watermark: c.extensions?.rp_hub_watermark || "rp-hub",
  };
  return {
    spec: "chara_card_v3", spec_version: "3.0",
    data: {
      name: c.name, description: c.description, personality: c.personality, scenario: c.scenario,
      first_mes: c.first_mes, mes_example: c.mes_example, creator_notes: c.creator_notes,
      system_prompt: c.system_prompt, post_history_instructions: c.post_history_instructions,
      tags: c.tags,
      creator: String(c.creator || "").trim() || "角色卡工坊",
      character_version: String(c.character_version || "").trim() || "1.0",
      ...(exportedUiTemplates.length ? { uiTemplates: exportedUiTemplates } : {}),
      ...(Array.isArray(c.alternate_greetings) && c.alternate_greetings.length ? { alternate_greetings: c.alternate_greetings.map((g) => String(g ?? "")) } : {}),
      ...(Array.isArray(c.group_only_greetings) && c.group_only_greetings.length ? { group_only_greetings: c.group_only_greetings.map((g) => String(g ?? "")) } : {}),
      ...(Array.isArray(c.htmlPluginPages) && c.htmlPluginPages.length ? { htmlPluginPages: structuredClone(c.htmlPluginPages) } : {}),
      extensions,
      ...(c.worldInfo?.length ? {
        character_book: {
          ...(c.character_book_name ? { name: c.character_book_name } : {}),
          entries: c.worldInfo.map((e, id) => {
            const order = toNumber(e.order, toNumber(e.insertion_order, toNumber(e.priority, 0)));
            const scanDepth = toNumber(e.scanDepth, toNumber(e.scan_depth, 2));
            const sec = Array.isArray(e.keysecondary) ? e.keysecondary : Array.isArray(e.secondary_keys) ? e.secondary_keys : [];
            const useProb = e.useProbability !== false, useRx = !!e.useRegex;
            const exportedPos = exportWorldbookPosition(e.position);
            return {
              ...(e.uid != null ? { uid: e.uid } : {}),
              keys: e.keys, content: e.content, enabled: e.enabled !== false, insertion_order: order,
              name: e.name || e.keys?.[0] || "Entry", priority: order, id, comment: e.comment,
              selective: e.selective, secondary_keys: sec, constant: e.constant,
              position: exportedPos, depth: toNumber(e.depth, exportedPos === "at_depth" ? 4 : 0),
              scanDepth, scan_depth: scanDepth, probability: toNumber(e.probability, 100),
              useProbability: useProb, use_probability: useProb, useRegex: useRx, use_regex: useRx,
              group: e.group, context_percent: e.contextPercent, budget_cap: e.budgetCap,
              overflow_alert: e.overflowAlert, keysecondary: sec,
              ...(e.scope ? { scope: e.scope } : {}),
              ...(e.caseSensitive !== undefined ? { case_sensitive: !!e.caseSensitive } : {}),
              ...(e.preventRecursion !== undefined ? { prevent_recursion: !!e.preventRecursion } : {}),
              ...(e.delayUntilRecursion !== undefined ? { delay_until_recursion: e.delayUntilRecursion } : {}),
              ...(e.excludeRecursion !== undefined ? { exclude_recursion: !!e.excludeRecursion } : {}),
              ...(e.extensions && typeof e.extensions === "object" ? { extensions: structuredClone(e.extensions) } : {}),
            };
          }),
        },
      } : {}),
    },
  };
}

export const buildReadonlyExportCardData = (c = {}) => buildCardData(c || {});
