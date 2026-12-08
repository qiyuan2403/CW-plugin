import { buildCardData, getCardDataRoot } from "./card.js";
import { exportRegexScript } from "./regex.js";
import { toNumber } from "./worldbook.js";
import { injectCharacterIntoPng } from "../../storage/png-chara.js";

export function mapWorldbookPositionForSillyTavern(position, depth) {
  const raw = typeof position === "number" ? position : String(position ?? "").trim().toLowerCase();
  if (raw === 0 || raw === "0" || raw === "system_top" || raw === "before_char") {
    return { position: 0, depth: 0, role: 0 };
  }
  if (raw === 1 || raw === "1" || raw === "after_char") {
    return { position: 1, depth: 0, role: 0 };
  }
  if (raw === "global_note") {
    return { position: 4, depth: 2, role: 0 };
  }
  if (raw === 4 || raw === "4" || raw === "at_depth") {
    return { position: 4, depth: toNumber(depth, 4), role: 1 };
  }
  if (raw === "user_top") {
    return { position: 4, depth: 1, role: 1 };
  }
  if (raw === "assistant_top") {
    return { position: 4, depth: 0, role: 2 };
  }
  return { position: 1, depth: 0, role: 0 };
}

function safeJsonForInlineScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function compileUiTemplatesToStRegex(uiTemplates = []) {
  const enabled = (Array.isArray(uiTemplates) ? uiTemplates : []).filter((t) => t && t.enabled !== false);
  if (!enabled.length) return null;

  const mergedVars = {};
  const compiledTemplates = enabled.map((t, idx) => {
    const vars = (t.initialVariableState && typeof t.initialVariableState === "object")
      ? t.initialVariableState
      : (t.variables && typeof t.variables === "object" ? t.variables : {});
    Object.assign(mergedVars, vars);
    return {
      id: String(t.id || `tpl_${idx}`),
      name: String(t.name || `状态栏 #${idx + 1}`),
      placement: t.placement === "top" ? "top" : "bottom",
      html: String(t.htmlTemplate || t.html || ""),
      css: String(t.cssTemplate || t.css || ""),
      js: String(t.jsTemplate || t.js || ""),
    };
  });

  const schemaKeys = Object.keys(mergedVars);
  const sampleJson = JSON.stringify(mergedVars, null, 2);
  const worldbookEntry = {
    uid: "cw_compiled_ui_protocol",
    name: "[CW编译] 状态栏变量更新协议",
    comment: "[CW编译] 状态栏变量更新协议",
    keys: [],
    secondary_keys: [],
    keysecondary: [],
    constant: true,
    selective: false,
    enabled: true,
    position: 1,
    insertion_order: 990,
    priority: 990,
    order: 990,
    depth: 0,
    role: 0,
    scanDepth: 2,
    scan_depth: 2,
    probability: 100,
    useProbability: true,
    use_probability: true,
    useRegex: false,
    use_regex: false,
    content: [
      "【状态栏变量更新协议（必须遵守）】",
      "每次回复的末尾，必须输出一个闭合的 <ui_template_updates>JSON</ui_template_updates> 标签，仅包含本轮发生变化的变量或完整当前状态（严格合法 JSON，不要加注释）。",
      schemaKeys.length ? `当前状态栏字段：${schemaKeys.join("、")}` : "如无固定字段，请以键值对 JSON 输出状态摘要。",
      `初始变量结构参考：\n${sampleJson}`,
    ].join("\n"),
    extensions: {
      position: 1,
      depth: 0,
      role: 0,
      exclude_recursion: true,
      prevent_recursion: true,
    },
  };

  const payloadJson = safeJsonForInlineScript({ vars: mergedVars, templates: compiledTemplates });
  const cssJoined = compiledTemplates.map((t) => t.css).filter(Boolean).join("\n").replace(/<\/style/gi, "<\\/style");
  const replaceString = [
    `<div class="cw-st-ui-root" style="margin:10px 0;font-family:system-ui,-apple-system,sans-serif;">`,
    cssJoined ? `<style>${cssJoined}</style>` : "",
    `<div class="cw-st-ui-mount"></div>`,
    `<template class="cw-st-delta">$1</template>`,
    `<script>(function(){`,
    `var root=document.currentScript&&document.currentScript.parentElement;if(!root)return;`,
    `var mount=root.querySelector('.cw-st-ui-mount');var deltaEl=root.querySelector('.cw-st-delta');`,
    `var cfg=${payloadJson};`,
    `var state=Object.assign({},cfg.vars||{});`,
    `try{var raw=((deltaEl&&deltaEl.content?deltaEl.content.textContent:(deltaEl&&deltaEl.textContent))||'').trim().replace(/^\`\`\`(?:json)?\\s*/i,'').replace(/\\s*\`\`\`$/,'');if(raw){var patch=JSON.parse(raw);if(patch&&typeof patch==='object')Object.assign(state,patch);}}catch(e){}`,
    `function esc(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}`,
    `function renderTpl(tpl,ctx){`,
    `  var out=String(tpl||'').replace(/\\{\\{#each\\s+([\\w.]+)(?:\\s+as\\s+(\\w+))?\\s*\\}\\}([\\s\\S]*?)\\{\\{\\/each\\}\\}/g,function(_,key,alias,body){`,
    `    var arr=ctx[key];if(!Array.isArray(arr))return '';`,
    `    return arr.map(function(item,idx){`,
    `      var inner=body.replace(/\\{\\{@index\\}\\}/g,String(idx)).replace(/\\{\\{@number\\}\\}/g,String(idx+1));`,
    `      if(alias)inner=inner.replace(new RegExp('\\\\{\\\\{'+alias+'\\\\}\\\\}','g'),esc(item));`,
    `      inner=inner.replace(/\\{\\{this\\}\\}/g,esc(item));`,
    `      if(item&&typeof item==='object'){inner=inner.replace(/\\{\\{(\\w+)\\}\\}/g,function(__,k){return esc(item[k]);});}`,
    `      return inner;`,
    `    }).join('');`,
    `  });`,
    `  return out.replace(/\\{\\{\\s*([\\w.]+)\\s*\\}\\}/g,function(_,k){return esc(ctx[k]);});`,
    `}`,
    `mount.innerHTML=(cfg.templates||[]).map(function(t){return '<div class="cw-st-ui-card" data-tpl="'+esc(t.id)+'">'+renderTpl(t.html,state)+'</div>';}).join('');`,
    `Array.prototype.slice.call(mount.querySelectorAll('script')).forEach(function(oldSc){`,
    `  var sc=document.createElement('script');`,
    `  for(var i=0;i<oldSc.attributes.length;i++){var a=oldSc.attributes[i];sc.setAttribute(a.name,a.value);}`,
    `  sc.textContent=oldSc.textContent;`,
    `  if(oldSc.parentNode)oldSc.parentNode.replaceChild(sc,oldSc);`,
    `});`,
    `(cfg.templates||[]).forEach(function(t){`,
    `  if(!t||!t.js)return;`,
    `  var sc=document.createElement('script');`,
    `  sc.textContent=String(t.js);`,
    `  mount.appendChild(sc);`,
    `});`,
    `})();</script></div>`,
  ].join("");

  const regexScript = {
    id: "cw_compiled_ui_status_bar",
    scriptName: "[CW编译] RP-Hub动态状态栏渲染",
    findRegex: "/<ui_template_updates>([\\s\\S]*?)<\\/ui_template_updates>/gi",
    replaceString,
    trimStrings: [],
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    runOnEdit: true,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
  };

  return { worldbookEntry, regexScript, mergedVars };
}

export function compileCardForSillyTavern(cardData, options = {}) {
  const src = getCardDataRoot(cardData) || {};
  const rawWorldInfo = Array.isArray(src.worldInfo)
    ? src.worldInfo
    : (Array.isArray(src.character_book?.entries) ? src.character_book.entries : []);
  const rawRegex = Array.isArray(src.regexScripts)
    ? src.regexScripts
    : (Array.isArray(src.extensions?.regex_scripts) ? src.extensions.regex_scripts : []);
  const rawUiTemplates = Array.isArray(src.uiTemplates)
    ? src.uiTemplates
    : (Array.isArray(src.extensions?.rp_hub_ui_templates) ? src.extensions.rp_hub_ui_templates : []);

  const stEntries = rawWorldInfo
    .filter((e) => e && e.uid !== "cw_compiled_ui_protocol" && e.comment !== "[CW编译] 状态栏变量更新协议")
    .map((e, idx) => {
    const order = toNumber(e.order, toNumber(e.insertion_order, toNumber(e.priority, idx * 10)));
    const scanDepth = toNumber(e.scanDepth, toNumber(e.scan_depth, 2));
    const sec = Array.isArray(e.keysecondary) ? e.keysecondary : (Array.isArray(e.secondary_keys) ? e.secondary_keys : []);
    const mapped = mapWorldbookPositionForSillyTavern(e.position, e.depth);
    const prevExt = e.extensions && typeof e.extensions === "object" ? structuredClone(e.extensions) : {};
    return {
      ...(e.uid != null ? { uid: e.uid } : {}),
      id: idx,
      keys: Array.isArray(e.keys) ? [...e.keys] : [],
      secondary_keys: [...sec],
      keysecondary: [...sec],
      comment: String(e.comment || e.name || `Entry #${idx + 1}`),
      name: String(e.name || e.comment || e.keys?.[0] || `Entry #${idx + 1}`),
      content: String(e.content || ""),
      constant: Boolean(e.constant),
      selective: Boolean(e.selective),
      enabled: e.enabled !== false,
      insertion_order: order,
      priority: order,
      order,
      position: mapped.position,
      depth: mapped.depth,
      role: mapped.role,
      scanDepth,
      scan_depth: scanDepth,
      probability: toNumber(e.probability, 100),
      useProbability: e.useProbability !== false,
      use_probability: e.useProbability !== false,
      useRegex: Boolean(e.useRegex || e.use_regex),
      use_regex: Boolean(e.useRegex || e.use_regex),
      extensions: {
        ...prevExt,
        position: mapped.position,
        depth: mapped.depth,
        role: mapped.role,
        scan_depth: scanDepth,
        probability: toNumber(e.probability, 100),
        useProbability: e.useProbability !== false,
        exclude_recursion: Boolean(e.excludeRecursion || e.exclude_recursion),
        prevent_recursion: Boolean(e.preventRecursion || e.prevent_recursion),
      },
    };
  });

  const stRegex = rawRegex
    .filter((r) => r && r.id !== "cw_compiled_ui_status_bar" && r.scriptName !== "[CW编译] RP-Hub动态状态栏渲染")
    .map(exportRegexScript);
  const uiCompiled = options.compileUiTemplates === false ? null : compileUiTemplatesToStRegex(rawUiTemplates);
  if (uiCompiled) {
    stEntries.push(uiCompiled.worldbookEntry);
    stRegex.push(uiCompiled.regexScript);
  }

  const baseExt = src.extensions && typeof src.extensions === "object" ? structuredClone(src.extensions) : {};
  delete baseExt.regex_scripts;
  delete baseExt.ui_templates;
  const extensions = {
    ...baseExt,
    ...(src.talkativeness !== undefined ? { talkativeness: src.talkativeness } : {}),
    ...(src.fav !== undefined ? { fav: src.fav } : {}),
    ...(src.depth_prompt ? { depth_prompt: structuredClone(src.depth_prompt) } : {}),
    ...(stRegex.length ? { regex_scripts: stRegex } : {}),
  };

  return {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name: String(src.name || ""),
      description: String(src.description || ""),
      personality: String(src.personality || ""),
      scenario: String(src.scenario || ""),
      first_mes: String(src.first_mes || ""),
      mes_example: String(src.mes_example || ""),
      creator_notes: String(src.creator_notes || ""),
      system_prompt: String(src.system_prompt || ""),
      post_history_instructions: String(src.post_history_instructions || ""),
      alternate_greetings: Array.isArray(src.alternate_greetings) ? src.alternate_greetings.map((g) => String(g ?? "")) : [],
      group_only_greetings: Array.isArray(src.group_only_greetings) ? src.group_only_greetings.map((g) => String(g ?? "")) : [],
      tags: Array.isArray(src.tags) ? src.tags.map((t) => String(t)) : [],
      creator: String(src.creator || "").trim() || "角色卡工坊",
      character_version: String(src.character_version || "").trim() || "1.0",
      extensions,
      ...(stEntries.length ? {
        character_book: {
          ...(src.character_book_name || src.character_book?.name ? { name: src.character_book_name || src.character_book?.name } : {}),
          entries: stEntries,
        },
      } : {}),
    },
  };
}

export function buildRphubProtectedPng(pngBytes, cardData, { author = "", watermarkText = "" } = {}) {
  const payload = cardData?.spec && cardData?.data ? structuredClone(cardData) : buildCardData(cardData || {});
  if (watermarkText) {
    payload.data = payload.data || {};
    payload.data.extensions = payload.data.extensions || {};
    payload.data.extensions.rp_hub_watermark = String(watermarkText);
  }
  const credit = String(author || payload?.data?.creator || cardData?.creator || "角色卡工坊").trim();
  return injectCharacterIntoPng(pngBytes, payload, {
    rphubOnlyLock: true,
    credit,
  });
}
