// Upstream RP-Hub (STA1N156/RP-Hub) aligned modular prompt library for 角色卡工坊 Canary 0.1.5.0
// Transparent & editable: craft rules live as toggleable/editable preset items in Settings ("预设编辑");
// builders wrap ONLY the minimal machine-parseable output protocol around the active preset items.

export const RPHUB_WORKSHOP_PREAMBLE = `## Core Task
- Carefully read and follow the user's description, editing instructions, existing character card, worldbook, and required output format.
- Directly create the requested character card or submit the requested edits. Write story prose only for fields that require it (such as first_mes); do not start an unrelated roleplay conversation or switch back to general assistant commentary.
- Give characters independent personalities, motivations, memories, and boundaries. Prioritize consistency across appearance, personality, background, opening message, worldbook, and regex scripts.
- Treat user-provided details as established facts unless changes are requested. In story fields, naturally carry forward any words/actions explicitly provided for {{user}}, but NEVER invent dialogue, subsequent actions, decisions, or inner thoughts for {{user}}.
- Keep world/system cards open-ended rather than adding an unsolicited fixed NPC cast.
- Output ONLY the required structured format (JSON or Diff blocks). Do not add preambles ("Okay", "Here is"), rule recaps, or disclaimers.`;

export const RPHUB_FIELD_RULES = `**内容创作规范（对齐 RP-Hub 上游）**：
- **name**：中文角色卡名，禁止冒号与副标题，参考轻小说/Galgame 标题风格，可用唯美意象或趣味标题；禁止使用「林」「苏」姓及「婉儿」等网文套路名。
- **description**：约 100 字角色卡引言，向用户介绍大体设定与世界观；使用「你」称呼用户（不要写 {{user}}），直白易懂、少堆砌环境描写，使用 Markdown 加粗重点，段间空一行。
- **personality**：详尽角色设定，注意换行；任何涉及用户处强制使用 {{user}} 占位符；具体人物需包含发色、瞳色、身材与外貌特征（禁用「琥珀色」）；非具体人物的世界观/系统卡禁止预设固定姓名与背景的 NPC 群像列表。
- **first_mes**：轻小说 Roleplay 互动文风，画面清楚、台词鲜活、角色有主动性，自然留出可供 {{user}} 接住的追问、邀请、冲突或行动空间；禁止堆砌辞藻、慢镜头微动作、「不是……而是……」对比句与破折号停顿；每段间空一行；禁止捏造 {{user}} 的台词、动作、想法、感受或名字，结尾把选择权和行动权留给 {{user}}。**所有说出口的对白必须用全角『』包裹（禁止“”、""、「」或裸写对白）；所有心理活动与心理对话必须用全角（）包裹，动作/环境/普通叙述不得放入圆括号。**
- **creator_notes**：必填，使用空格分隔的 #关键词 标签（如 #纯爱 #校园）；无大量 R18 内容不得随意加 #R18。
- **avatar_prompt**：NovelAI 英文 Danbooru 标签串；若是同人/已有作品角色，官方英文名或常用角色 Tag 必须置顶，其后接外貌、服饰、构图与氛围标签。`;

export const RPHUB_WORLD_INFO_RULES = `**世界书 (World Info) 规范（对齐 RP-Hub 上游）**：
- **样式规范（必填 & 常驻）**：必须包含或保留一条名为「样式规范」的条目，position="after_char"、constant=true，明确要求：回复包含细腻心理活动并用全角（）包裹；说出口的每段对白用全角『』包裹，禁止“”、""、「」或裸写对白；动作、环境与普通叙述不得放入圆括号。
- **插入位置限制**：仅允许使用 before_char、after_char、at_depth 三种位置，严禁使用 system_top、global_note、user_top、assistant_top 等其他位置。
- **常驻与触发分工**：before_char（前置整体世界观）与 after_char（后置补充设定/样式规范）必须 constant=true；at_depth（细节与动态资料，depth 建议 0-4）必须 constant=false 且提供非空有效 keys。
- **关键词质量**：at_depth 条目需精准提取正式名、简称、别称、旧称及紧密相关专有名词，禁止敷衍单词或「世界」「设定」「角色」「剧情」「内容」等宽泛词。
- **充分拆分**：按角色卡实际复杂度充分拆分地点、组织、规则、能力、物品、关系、事件、秘密等独立条目，不机械复述已有设定，不硬凑不适用类别；各条目 order (1-99) 互不重复。`;

export const RPHUB_REGEX_SCRIPT_RULES = `**正则脚本 (Regex Scripts) 美化规范（对齐 RP-Hub 上游）**：
- 生成一套「阅读卡片式正文美化」正则（主题随角色气质/时代/职业/世界观变化：如柔和信纸、档案页、手帐便签、病历报告、暗黑契约、科幻终端、旧日书页、雨夜短信等，禁止千篇一律）。
- 至少包含四类脚本：
  1.「正文阅读面板」（数组首位）：匹配 \`^([\\s\\S]+)$\`，用响应式 \`div\` 包裹并完整保留唯一 \`$1\`，包含主题背景、细边框/强调线、柔和阴影、充足 padding、\`white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; margin: 0;\`；可含克制头部 UI 或纯 CSS 背景纹理，不得遮挡正文，移动端不溢出。
  2.「心理独白卡」：匹配 \`（([^）]*?)）\`，块级便签/左侧竖线/淡底引用样式。
  3.「对白引语」：主规则匹配 \`『([^』]*?)』\`（仅兼容旧卡时可另加 \`“([^”]*?)”\`）。
  4.「角色/用户/关键词标签」：为角色名、{{user}}、关键物件生成 2-5 个克制的行内标签。
- 所有 replaceString/replacement 必须是单行 HTML + 内联 CSS；禁止远程图片、外链字体、\`<script>\`、\`position: fixed\` 与遮挡浮层；HTML 属性优先用单引号避免 JSON 双引号冲突。
- 建议 enabled=true、markdownOnly=true、promptOnly=false、placement=[2]、flags="g"；**markdownOnly 与 promptOnly 严格互斥，绝不能同时为 true**。
- **严禁使用任何 Emoji**（标题、标签、伪元素 content 与正文中均禁止 Emoji，图形仅用纯 CSS 或克制内联 SVG）。
- **杜绝模板化 AI 审美**：禁止蓝紫霓虹渐变、廉价玻璃拟态、满屏发光、堆叠胶囊标签、无意义英文小字或虚假仪表盘。`;

export const RPHUB_FIRST_MESSAGE_CHECKS = `**最终自检**：
- 开场白段间空一行、不代替 {{user}} 言行、所有对白用『』、所有心理用（）、动作/环境不入圆括号。
- 正则脚本能准确匹配正文且不留残余字符；JSON 字符串内严禁未转义双引号。`;

export function getDefaultRphubPresetItems() {
  return [
    { id: "rphub_preamble", name: "核心任务与防跑偏（RP-Hub 上游）", enabled: true, target: "all", content: RPHUB_WORKSHOP_PREAMBLE },
    { id: "rphub_fields", name: "角色卡字段与文风规范（RP-Hub 上游）", enabled: true, target: "all", content: RPHUB_FIELD_RULES },
    { id: "rphub_worldinfo", name: "世界书三位置与样式规范（RP-Hub 上游）", enabled: true, target: "gen", content: RPHUB_WORLD_INFO_RULES },
    { id: "rphub_regex", name: "正则阅读卡片美化规范（RP-Hub 上游）", enabled: true, target: "gen", content: RPHUB_REGEX_SCRIPT_RULES },
    { id: "rphub_checks", name: "开场白与输出最终自检（RP-Hub 上游）", enabled: true, target: "all", content: RPHUB_FIRST_MESSAGE_CHECKS },
  ];
}

function renderEditablePresetItems(presetItems, targetKind) {
  const source = Array.isArray(presetItems)
    ? presetItems
    : getDefaultRphubPresetItems();
  return source
    .filter((it) => it && it.enabled !== false && String(it.content || "").trim())
    .filter((it) => !it.target || it.target === "all" || it.target === targetKind)
    .map((it) => String(it.content).trim())
    .join("\n\n");
}

/**
 * Builds the Create-mode system prompt.
 * When `presetItems` is provided (from the user's editable preset framework),
 * it REPLACES the default craft rules directly (zero hidden shadow copy / zero self-contradiction),
 * keeping only the machine-parseable JSON output contract wrapper.
 */
export function buildCreateCardSystemPrompt({ presetItems = null } = {}) {
  const body = renderEditablePresetItems(presetItems, "gen");
  const protocol = `你是角色卡工坊 Canary 0.1.5.0 的角色卡创作引擎。请根据用户描述直接输出单个合法 JSON 对象（不要输出多余解释），结构如下：
{
  "name": "角色卡名",
  "description": "角色引言",
  "personality": "角色设定",
  "scenario": "当前场景与关系背景",
  "first_mes": "开场白",
  "mes_example": "<START>\\n{{user}}: ...\\n{{char}}: ...",
  "creator_notes": "#标签1 #标签2",
  "system_prompt": "",
  "post_history_instructions": "",
  "avatar_prompt": "NovelAI 英文 Danbooru 标签",
  "worldInfo": [{"comment":"样式规范","keys":["样式规范"],"content":"...","constant":true,"useRegex":false,"position":"after_char","order":1,"probability":100,"useProbability":true,"depth":0,"scanDepth":2,"enabled":true}],
  "regexScripts": [{"scriptName":"正文阅读面板","findRegex":"/^([\\\\s\\\\S]+)$/g","replaceString":"<div style='...'> $1 </div>","placement":[2],"disabled":false,"markdownOnly":true,"promptOnly":false}]
}`;
  return body ? `${body}\n\n${protocol}` : protocol;
}

/**
 * Builds the Diff-mode system prompt.
 * User's editable `presetItems` replace the default craft rules directly while preserving
 * the machine-parseable Diff protocol and `selectedDiffFields` allowlist.
 */
export function buildDiffCardSystemPrompt({ selectedDiffFields = [], presetItems = null } = {}) {
  const fieldsStr = selectedDiffFields.join("|");
  const body = renderEditablePresetItems(presetItems, "diff");
  const protocol = `你是角色卡独立 Diff 精准编辑器。
**输出协议（硬性）**：
1. 仅允许修改以下选定字段：${fieldsStr}。未提及的段落与字段严禁改动。
2. 优先输出 JSON 数组：[{"op":"replace_text","field":"${fieldsStr}","find":"原文精确片段","replace":"替换后片段"}] 或 {"op":"set_field","field":"...","value":"完整新值"}；也可输出标准 <<<<<<<FIND / <<<<<<<END / <<<<<<<REPLACE 块。
3. 严禁省略内容或使用「同上」「……」「略」代替原文；find 必须是当前字段中真实存在的连续原文。`;
  return body ? `${body}\n\n${protocol}` : protocol;
}

export function buildWorldbookSplitSystemPrompt() {
  return `${RPHUB_WORKSHOP_PREAMBLE}

你是 RP-Hub / SillyTavern 世界书结构化专家。将输入文本拆分为结构清晰、可直接用于角色扮演的世界书 JSON 数组，每项格式：
{"comment":"中文条目名","keys":["关键词1","别名2"],"content":"详细正文","constant":false,"useRegex":false,"position":"at_depth","order":10,"depth":2,"scanDepth":2,"enabled":true,"probability":100,"useProbability":true}

${RPHUB_WORLD_INFO_RULES}

只输出合法 JSON 数组，不要输出任何额外说明。`;
}

export function buildRegexGenSystemPrompt() {
  return `${RPHUB_WORKSHOP_PREAMBLE}

你是 RP-Hub / SillyTavern 正则脚本与阅读卡片美化专家。输出合法 JSON 数组，每项格式：
{"scriptName":"中文脚本名","findRegex":"/模式/g","replaceString":"单行HTML或替换文本","placement":[2],"disabled":false,"markdownOnly":true,"promptOnly":false}

${RPHUB_REGEX_SCRIPT_RULES}

只输出合法 JSON 数组，不要输出任何额外说明。`;
}

export function buildFieldEnhanceSystemPrompt({ cardName = "未命名", field = "description" } = {}) {
  const fieldSpecific = {
    name: "遵循轻小说/Galgame 趣味标题风格，禁止冒号与副标题，禁止林/苏/婉儿等套路名。",
    description: "控制在约 100 字左右，作为面向用户的引言，用「你」称呼用户（不用 {{user}}），Markdown 加粗重点，段间空一行。",
    personality: "保持设定详尽且条理清晰，涉及用户一律用 {{user}}，外貌禁用琥珀色；若为世界观/系统卡禁止捏造固定 NPC 群像。",
    first_mes: "保持轻小说互动 RP 文风，段间空一行，不代替 {{user}} 言行且结尾留选择权；所有对白用全角『』、心理用全角（），动作/环境不入圆括号；禁破折号停顿与「不是……而是……」对比句。",
    creator_notes: "使用空格分隔的 #标签 格式，无大量 R18 内容不随意加 #R18。",
  }[field] || "保持角色设定一致、信息密度高、文风自然无翻译腔。";

  return `你是资深 RP-Hub 角色卡文本精修师。当前角色名：${cardName}，目标字段：${field}。
字段专项规范：${fieldSpecific}
严格只输出精修后的最终正文，不要附加解释、前缀或 Markdown 代码围栏。`;
}

export function buildNaiTagExtractSystemPrompt(customEnabledPrompt = "") {
  const custom = String(customEnabledPrompt || "").trim();
  if (custom) return custom;
  return "Generate English Danbooru visual tags for NovelAI image generation based on the character description. If the character is from an existing fandom/series, put the official English character name tag first. Include hair, eyes, expression, outfit, pose, lighting, and atmosphere tags. Output ONLY a single comma-separated English tag list with no explanations or code fences.";
}
