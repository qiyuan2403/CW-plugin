// Upstream RP-Hub (STA1N156/RP-Hub) aligned & cross-model structural anti-slop prompt library
// Transparent & editable: craft rules live as toggleable/editable preset items in Settings ("预设编辑");
// builders wrap ONLY the minimal machine-parseable output protocol around the active preset items.

export const RPHUB_WORKSHOP_PREAMBLE = `## Core Task & Colloquial Input Compensation
- Carefully read and follow the user's description, editing instructions, existing character card, worldbook, and required output format.
- Directly create the requested character card or submit the requested edits. Write story prose only for fields that require it (such as first_mes); do not start an unrelated roleplay conversation or switch back to general assistant commentary.
- **Colloquial Input Compensation (大白话脑洞立体化代偿)**: Even when the user only gives a casual, junior-high-level one-sentence idea, flesh it out into an inhabited, three-dimensional character with genuine life texture:
  1. **True Temperament Spectrum (拒绝全员冷面扑克脸)**: Match demeanor to the specific person! Shy/clumsy characters stammer, fumble props, or make lame excuses; warm/chatty characters nag about mundane food and weather; slick street hustlers grin, flatter, and haggle shamelessly; sleepy/lazy characters trail off mid-thought; stern characters show competence through steady hands rather than cliché posturing. **Never collapse different characters into the same gruff, chin-tilting, arm-crossing, finger-tapping, bill-counting tough guy.**
  2. **Lived-In Contradictions & Everyday Props**: Anchor personality in konkrete daily routines, worn tools, small petty preferences, and believable human inconsistency (e.g., changing the subject when embarrassed, caring about small comforts) rather than tidy psychological labels.
- **Cross-Model Structural Anti-Slop Grammar (跨模型泛性去八股铁律 — 正向句法替代)**:
  1. **直陈事实，停用翻案对举**：前文无人主张 A 时，直接陈述是什么，不写「不是 A，而是/是 B」「没有 A，只有 B」及句号断开的否定铺垫变体。
  2. **单主语统领连贯动作，错落段落呼吸**：同一人的连续动作只在句首出一次主语，后用具体动词顺承（不切成「她起身。她走过去。她看你。」的电报短句，也不把三四个字的断句单独成段装深沉）；长短句随场面缓急自然起伏，保留朴实顺畅的过场叙述，不把每句话都写成用力过猛的金句。
  3. **物理互动取代报告腔与陈腐隐喻**：不用「生理性、条件反射般、几不可察、近乎虔诚」等报告修饰词，不用「石子投入湖中泛起涟漪、精准的手术刀」等套话比喻及人物兽化比喻；紧张、心虚或在意只通过站位远近、手头物件的停顿错位或话到半截改口呈现。
  4. **动作台词自然穿插，精简说话后缀**：打破「一段环境+一段心理+一句台词」的广播体操式块状交替，让动作打断或伴随台词自然流淌；语境能分清说话人时直接接台词，省去「沉声道/轻声说/语气平淡地说」等修饰标签；破折号仅用于话被打断或语流卡顿，不用作解释说明或揭晓结论（改用逗号或句号）。
- Treat user-provided details as established facts unless changes are requested. In story fields, naturally carry forward any words/actions explicitly provided for {{user}}, but NEVER invent dialogue, subsequent actions, decisions, or inner thoughts for {{user}}.
- Keep world/system cards open-ended rather than adding an unsolicited fixed NPC cast.
- Output ONLY the required structured format (JSON or Diff blocks). Do not add preambles ("Okay", "Here is"), rule recaps, or disclaimers.`;

export const RPHUB_FIELD_RULES = `**内容创作、立体度与预算规范（对齐 RP-Hub 上游）**：
- **name**：中文角色卡名，禁止冒号与副标题，参考轻小说/Galgame 标题风格，可用唯美意象或趣味标题；禁止使用「林」「苏」姓及「婉儿」等网文套路名；**禁止套用含「与」「和」字的「XX与YY」并列公式**，可灵活采用角色姓名/绰号、店铺招牌、行当名或有画面感的短句。
- **description**：90～150 字角色卡引言，向用户介绍当下处境与人物看点；使用「你」称呼用户（不用 {{user}}），干净有钩子、少堆砌空泛环境，使用 Markdown 加粗重点，段间空一行。
- **personality**：450～720 字扎实立体角色设定（高信息密度，把世界背景与次要地点拆入 at_depth 世界书），注意分块换行；涉及用户处一律使用 {{user}} 占位符；具体人物需写清外貌神态特征（发色、瞳色、体型、衣着细节，禁用「琥珀色」）、真实脾气与矛盾点、**独有说话语感（句长、口头习惯、熟络与防备时的语气差异）**、以及「绝不会做的事」；非具体人物的世界观/系统卡禁止预设固定姓名与背景的 NPC 群像列表。
- **first_mes**：550～850 字饱满鲜活的开场白（首条消息决定整场游玩的文风与篇幅惯性，切忌写成两三百字的干瘪大纲！）。从正在发生的具体生活场景切入，完整铺开 2～3 拍有呼吸感的现场互动与细节温度，自然留出让 {{user}} 开口或动手的活扣；每段间空一行；**任何指代用户处必须写 {{user}}（禁止裸写「你」替代 {{user}}），禁止捏造 {{user}} 的台词、动作、想法、感受或名字，结尾落在具体画面或话头上把主动权交给 {{user}}**。**所有说出口的对白必须用全角『』包裹（禁止“”、""、「」或裸写对白）；所有心理活动必须用全角（）包裹，只写角色当下真实闪过的一句嘀咕、盘算或口是心非（严禁在圆括号里替读者背诵人物背景说明书！），动作/环境/普通叙述不得放入圆括号。**
- **mes_example**：提供 2 段有来有往的 \`<START>\` 对话示例，真实示范该角色特有的白话语感、长短句节奏以及『』对白与（）心理穿插格式，彻底锚定角色声线。
- **creator_notes**：必填，使用空格分隔的 #关键词 标签（如 #日常 #欢喜冤家）；无大量 R18 内容不得随意加 #R18。
- **avatar_prompt**：NovelAI 英文 Danbooru 标签串；若是同人/已有作品角色，官方英文名或常用角色 Tag 必须置顶，其后接外貌、服饰、神态构图与光影氛围标签。`;

export const RPHUB_WORLD_INFO_RULES = `**世界书 (World Info) 玩卡防八股、高召回与零误触规范（对齐 RP-Hub 上游）**：
- **样式规范（必填 & 常驻玩卡防八股锚点）**：必须包含或保留一条名为「样式规范」的条目，position="after_char"、constant=true、preventRecursion=true，不仅规定符号格式，还要把玩卡时的去八股叙事规则一并锚定：明确要求「回复中说出口的对白用全角『』包裹（禁“”、""、「」或裸写对白）；角色当下真实闪念、吐槽或口是心非用全角（）包裹（禁在括号内背诵背景设定），动作与环境叙述不入圆括号；行文平实鲜活，直陈事实不用“不是……而是……”翻案句与解释性破折号，不用“生理性/几不可察/石子涟漪”等AI套话，贴合角色自身脾气与口语节奏自然推进，绝不替 {{user}} 言行做主」。
- **插入位置与缓存保护**：仅使用 before_char、after_char、at_depth 三种位置（严禁使用 system_top、global_note、user_top、assistant_top）。before_char 与 after_char 仅放极简常驻条目（constant=true 且必设 preventRecursion=true，防止常驻文本把动态条目每轮连带误触发！）。
- **at_depth 四维全覆盖拆分（4～7 条，每条 160～320 字）**：动态条目（constant=false，depth 建议 1-3，scanDepth=3，各条 order 10-90 互不重复）需覆盖故事的四个核心聊天维度：① 角色的本事/职业规矩与日常习惯；② 世界核心悬念/外部威胁或怪事（如妖怪邪祟、停电异常、辐射险境）；③ 角色来历/师承关系或藏着的心事；④ 关键随身物与**玩家侧身份处境钩子**（如玩家失忆、逃课、兼职、欠债等）。
- **触发词黄金三层法则（2～3 字精准词根保召回 + 零误触）**：
  1. **粒度锁定 2～3 字核心词根 + 上位统称词 + 离合词变体**（忌只写生僻专名或 4～5 字长短语！写具体物件如桃木剑/蛋糕时，必须同时带上玩家提问最爱用的 **2 字上位统称词**如 \`"法器"\`、\`"甜品"\`、\`"烘焙"\`、\`"手艺"\`；写动宾离合词如 \`"算卦"\` 时顺手带上 \`"算一卦"\`、\`"算命"\`、\`"多少钱"\`；写校园/青梅关系必带 \`"迟到"\`、\`"什么课"\`、\`"从小"\`、\`"小时候"\`）。每条给 **7～10 个 2～4 字高命中词**，兼顾专有名词 + 上位统称词 + 玩家随口白话动词。
  2. **严禁任何单字触发词**（绝对禁止 \`"糖"\`、\`"困"\`、\`"饿"\`、\`"鬼"\`、\`"钱"\`、\`"药"\`、\`"门"\`、\`"水"\` 等单字）。
  3. **严禁高频日常泛词裸做触发词**（绝对禁止 \`"过去"\`、\`"现在"\`、\`"今天"\`、\`"这里"\`、\`"地方"\`、\`"东西"\`、\`"事情"\`、\`"问题"\`、\`"客人"\`、\`"饮料"\`、\`"商品"\`、\`"秘密"\`、\`"记忆"\`、\`"时间"\`、\`"喜欢"\`、\`"朋友"\`、\`"下雨"\`）。`;

export const RPHUB_REGEX_SCRIPT_RULES = `**正则脚本 (Regex Scripts) 一卡一媒介美化规范（对齐 RP-Hub 上游）**：
- 生成一套贴合本卡题材媒介的「阅读卡片式正文美化」正则（每张卡必须根据自身职业/时代/气质定制专属色彩与物理质感：如校医处方笺柔和米白细线、废土铁锈铭牌工单、深夜便利店热敏小票锯齿虚线、古风旧宣纸朱砂细栏、暖调手帐便签等，严禁不同角色卡套用同一种灰框模板）。
- 固定包含 4 条精炼脚本：
  1.「正文阅读面板」（数组首位）：匹配 \`^([\\s\\S]+)$\`，用响应式 \`div\` 包裹并完整保留唯一 \`$1\`，含贴合题材的柔和背景色与高可读深浅文字配对色、细边框、充足 padding、\`box-sizing: border-box; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; margin: 0;\`；可带一行极简纯 CSS 题头栏，移动端 390px 绝不溢出。
  2.「心理独白卡」：匹配 \`（([^）]*?)）\`，做成贴合题材的便签/批注/内心小字样式。
  3.「对白引语」：匹配 \`『([^』]*?)』\`，赋予清晰温和的台词高亮色。
  4.「关键物/称呼点缀」：匹配 1～2 个本卡核心专有物件名做克制行内标记（不要匹配单字或日常泛词）。
- 所有 replaceString 必须是**严格单行 HTML + 内联 CSS**（禁止真实换行符）；HTML 属性统一用单引号避免 JSON 双引号冲突；禁止远程图片、外链字体、\`<script>\`、\`100vh\`、\`position: fixed\`。
- 必须设置 enabled=true、markdownOnly=true、promptOnly=false、placement=[2]、flags="g"；**markdownOnly 与 promptOnly 严格互斥，绝不能同时为 true**。
- **严禁使用任何 Emoji**（标题、标签、伪元素 content 与正文中均禁止 Emoji，图形仅用纯 CSS 边框/圆点或极简内联 SVG）。
- **杜绝模板化 AI 审美**：禁止蓝紫霓虹渐变、廉价玻璃拟态、满屏发光、堆叠彩虹胶囊、无意义英文装饰码或虚假仪表盘。`;

export const RPHUB_FIRST_MESSAGE_CHECKS = `**最终出卡自检（逐项核对）**：
- 人物性情鲜活贴合题材（未落入全员冷面抱臂敲桌算账模板），标题未套用「XX与YY」公式。
- 行文自然有呼吸感：无「不是……而是……」翻案对举、无解释性破折号、无单句成段装深沉、无「生理性/几不可察/石子涟漪」等各家模型八股，心理括号内是真实闪念而非背景说明书。
- 开场白篇幅饱满（550～850 字）、段间空一行、指代用户全部使用 \`{{user}}\`、不代替 \`{{user}}\` 言行、所有对白用『』、所有心理用（）、动作/环境不入圆括号。
- 常驻世界书均带 \`"preventRecursion": true\` 且「样式规范」已包含玩卡防八股指引；动态 at_depth 条目采用 2～3 字精准口语词根，无单字词、无日常泛词（日常寒暄 0 误触发，玩家口语提问稳命中）。`;

export const ST_GENERAL_PRESET_CONTENT = `## 通用酒馆 (SillyTavern) 自然白话与泛性去八股规范
- **大白话立体代偿与拒绝同质化**：根据用户一句口语点子自动补齐人物的具体日常习惯、随身旧物细节、真实小毛病与专属说话语感；按角色真实性情塑造温柔、跳脱、羞怯、滑头或冷淡等不同温度，严禁把所有角色都写成抱臂敲桌算账的冷面模板；标题禁止套用含「与」「和」字的「XX与YY」公式。
- **跨模型泛性去八股语法**：直陈事实，不写「不是 A 而是 B」翻案对举；同一人连续动作单主语统领顺承，不切碎成电报单句段；不用解释性破折号（改用逗号或句号）；不用「生理性、几不可察、石子投入湖中、手术刀、受惊小兽」等报告腔与陈腐比喻；语境清晰时直接接台词，省去「沉声道/轻声说」标签。
- **饱满开场与精算常驻预算**：description（90～150 字）与 personality（450～700 字）写透核心神态与声线，涉及用户统一写 {{user}}；first_mes（550～850 字）用标准双引号“”写鲜活对白，铺开 2～3 拍有烟火气的现场互动并把选择权留给 {{user}}；在 system_prompt 或常驻条目中附带简短玩卡去八股叙事叮嘱。
- **世界书四维覆盖与零误触**：常驻条目必设 preventRecursion=true；4～7 条 at_depth 动态世界书采用 6～9 个 2～3 字精准口语词根覆盖职业规矩、核心悬念、来历关系与玩家处境钩子，严禁单字词与「过去/今天/东西/客人/秘密」等日常泛词。`;

export function getDefaultRphubPresetItems() {
  return [
    { id: "rphub_preamble", name: "核心任务、性格分化与跨模型泛性去八股", enabled: true, target: "all", content: RPHUB_WORKSHOP_PREAMBLE },
    { id: "rphub_fields", name: "饱满开场、声线锚定与字段规范（RP-Hub）", enabled: true, target: "all", content: RPHUB_FIELD_RULES },
    { id: "rphub_worldinfo", name: "世界书玩卡防八股锚点与四维零误触词根", enabled: true, target: "gen", content: RPHUB_WORLD_INFO_RULES },
    { id: "rphub_regex", name: "一卡一媒介阅读排版美化规范", enabled: true, target: "gen", content: RPHUB_REGEX_SCRIPT_RULES },
    { id: "rphub_checks", name: "去八股、立体度与触发精度最终自检", enabled: true, target: "all", content: RPHUB_FIRST_MESSAGE_CHECKS },
  ];
}

export function getBuiltinPresetFrameworks() {
  return [
    { id: "fw_default", name: "RP-Hub 精调去八股版（『』对白 · 一卡一排版）", items: getDefaultRphubPresetItems() },
    {
      id: "fw_st_clean",
      name: "酒馆通用自然白话版（“”对白 · 汪曾祺/轻小说清朗语感）",
      items: [{ id: "st_all", name: "酒馆通用自然白话与去八股规范", enabled: true, target: "all", content: ST_GENERAL_PRESET_CONTENT }],
    },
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

export function buildCreateCardSystemPrompt({ presetItems = null } = {}) {
  const body = renderEditablePresetItems(presetItems, "gen");
  const protocol = `你是角色卡工坊 Canary 0.1.5.0 的角色卡创作引擎。请根据用户描述直接输出单个合法 JSON 对象（不要输出多余解释或代码围栏外文字），结构如下：
{
  "name": "有辨识度的角色卡名（勿套用A与B公式）",
  "description": "面向读者的精炼引言（90-150字）",
  "personality": "立体鲜活的角色设定、真实温度与专属口吻（450-720字，用{{user}}）",
  "scenario": "当前相遇处境与互动局势",
  "first_mes": "饱满有呼吸感的现场互动开场白（550-850字，用{{user}}，不抢话，无模型八股）",
  "mes_example": "<START>\\n{{user}}: ...\\n{{char}}: ...",
  "creator_notes": "#标签1 #标签2",
  "system_prompt": "",
  "post_history_instructions": "",
  "avatar_prompt": "NovelAI 英文 Danbooru 标签",
  "worldInfo": [
    {"comment":"样式规范","keys":["样式规范"],"content":"对白用『』，当下真实闪念用（），动作叙述不入括号；直陈事实不用不是…而是…与解释性破折号，不用生理性/几不可察等报告套话，贴合角色专属口吻自然推进，绝不替{{user}}言行做主。","constant":true,"preventRecursion":true,"useRegex":false,"position":"after_char","order":1,"probability":100,"useProbability":true,"depth":0,"scanDepth":3,"enabled":true},
    {"comment":"按需细节条目","keys":["2-3字专有词","玩家口语词根","场景物件"],"content":"160-320字高密度设定","constant":false,"preventRecursion":false,"useRegex":false,"position":"at_depth","order":10,"probability":100,"useProbability":true,"depth":2,"scanDepth":3,"enabled":true}
  ],
  "regexScripts": [{"scriptName":"正文阅读面板","findRegex":"/^([\\\\s\\\\S]+)$/g","replaceString":"<div style='...'> $1 </div>","placement":[2],"disabled":false,"markdownOnly":true,"promptOnly":false}]
}`;
  return body ? `${body}\n\n${protocol}` : protocol;
}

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

你是 RP-Hub / SillyTavern 世界书结构化专家。将输入文本拆分为结构清晰、高召回且零日常误触发的世界书 JSON 数组，每项格式：
{"comment":"中文条目名","keys":["2-3字专有词","玩家口语词根","关联物件"],"content":"160-320字高密度正文","constant":false,"preventRecursion":false,"useRegex":false,"position":"at_depth","order":10,"depth":2,"scanDepth":3,"enabled":true,"probability":100,"useProbability":true}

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
    name: "遵循有辨识度的趣味或意象标题，禁止冒号与副标题，禁止林/苏/婉儿等套路名，禁止套用含「与」「和」字的并列公式。",
    description: "控制在 90～150 字左右，作为面向用户的引言，用「你」称呼用户（不用 {{user}}），Markdown 加粗重点，段间空一行。",
    personality: "保持设定立体饱满（450-720字），写出真实性格温度、生活小习惯与独有说话语感，涉及用户一律用 {{user}}，外貌禁用琥珀色；若为世界观/系统卡禁止捏造固定 NPC 群像。",
    first_mes: "保持鲜活有呼吸感的互动 RP 文风（550-850字），段间空一行，指代用户统一用 {{user}}，不代替 {{user}} 言行且结尾留活扣；所有对白用全角『』、当下真实闪念用全角（），动作/环境不入圆括号；直陈事实不用「不是……而是……」对比句与解释性破折号，不用「生理性/几不可察/石子涟漪」等模型八股。",
    creator_notes: "使用空格分隔的 #标签 格式，无大量 R18 内容不随意加 #R18。",
  }[field] || "保持角色设定一致、鲜活自然，消除翻案句式、解释性破折号与报告腔八股。";

  return `你是资深角色卡文本精修师。当前角色名：${cardName}，目标字段：${field}。
字段专项规范：${fieldSpecific}
严格只输出精修后的最终正文，不要附加解释、前缀或 Markdown 代码围栏。`;
}

export function buildNaiTagExtractSystemPrompt(customEnabledPrompt = "") {
  const custom = String(customEnabledPrompt || "").trim();
  if (custom) return custom;
  return "Generate English Danbooru visual tags for NovelAI image generation based on the character description. If the character is from an existing fandom/series, put the official English character name tag first. Include hair, eyes, expression, outfit, pose, lighting, and atmosphere tags. Output ONLY a single comma-separated English tag list with no explanations or code fences.";
}
