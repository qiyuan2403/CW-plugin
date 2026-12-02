import { exportRegexScript } from "./regex.js";
import { exportUiTemplate } from "./ui-template.js";
import { exportWorldbookPosition, toNumber } from "./worldbook.js";

export const getCardDataRoot = (raw) => (raw?.data && typeof raw.data === "object" ? raw.data : raw);

export function buildCardData(c = {}) {
  const extensions = {
    ...(c.extensions && typeof c.extensions === "object" ? c.extensions : {}),
    talkativeness: c.talkativeness, fav: c.fav, avatar_prompt: c.avatar_prompt, depth_prompt: c.depth_prompt,
    ...(c.regexScripts?.length ? { regex_scripts: c.regexScripts.map(exportRegexScript) } : {}),
    rp_hub_ui_templates: (c.uiTemplates || []).map(exportUiTemplate),
    rp_hub_watermark: c.extensions?.rp_hub_watermark || "rp-hub",
  };
  return {
    spec: "chara_card_v3", spec_version: "3.0",
    data: {
      name: c.name, description: c.description, personality: c.personality, scenario: c.scenario,
      first_mes: c.first_mes, mes_example: c.mes_example, creator_notes: c.creator_notes,
      system_prompt: c.system_prompt, post_history_instructions: c.post_history_instructions,
      tags: c.tags, creator: "角色卡工坊", character_version: "1.0",
      ...(Array.isArray(c.alternate_greetings) && c.alternate_greetings.length ? { alternate_greetings: c.alternate_greetings.map((g) => String(g ?? "")) } : {}),
      extensions,
      ...(c.worldInfo?.length ? {
        character_book: {
          entries: c.worldInfo.map((e, id) => {
            const order = toNumber(e.order, toNumber(e.insertion_order, toNumber(e.priority, 0)));
            const scanDepth = toNumber(e.scanDepth, toNumber(e.scan_depth, 2));
            const sec = Array.isArray(e.keysecondary) ? e.keysecondary : Array.isArray(e.secondary_keys) ? e.secondary_keys : [];
            const useProb = e.useProbability !== false, useRx = !!e.useRegex;
            return {
              ...(e.uid != null ? { uid: e.uid } : {}),
              keys: e.keys, content: e.content, enabled: e.enabled !== false, insertion_order: order,
              name: e.name || e.keys?.[0] || "Entry", priority: order, id, comment: e.comment,
              selective: e.selective, secondary_keys: sec, constant: e.constant,
              position: exportWorldbookPosition(e.position), depth: toNumber(e.depth, 0),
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
