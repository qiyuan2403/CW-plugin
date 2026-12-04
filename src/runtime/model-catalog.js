const TIER_SUFFIXES = ["-thinking", "-high", "-low", "-max", "-preview", "-latest", "-exp", "-free", "-nitro", "-extended"];

const REASONING_RE = [
  /thinking|reasoner|reasoning/i,
  /(?:^|[-_/])o[134](?:[-_](?:mini|preview|high|low|medium|max|pro))?(?:[-_/]|$)/i,
  /(?:^|[-_/])(?:deepseek[-_])?r1(?:[-_/]|$)/i,
  /(?:^|[-_/])qwq(?:[-_]\d+b)?(?:[-_/]|$)/i,
  /(?:^|[-_/])(?:glm[-_]?(?:4[-_]?zero|z1|zero))(?:[-_/]|$)/i,
  /(?:^|[-_/])cot(?:[-_/]|$)/i,
];

const BUILTIN_FAMILY_RULES = [
  // Anthropic Claude
  { test: /^claude-(?:opus|sonnet|haiku)-4(?:[.-][56789]|$)/, contextWindow: 200000, maxTokens: 64000, vision: true, reasoning: true },
  { test: /^claude-4(?:[.-]|$)/, contextWindow: 200000, maxTokens: 64000, vision: true, reasoning: true },
  { test: /^claude-3[.-]7/, contextWindow: 200000, maxTokens: 64000, vision: true, reasoning: true },
  { test: /^claude-3[.-]5/, contextWindow: 200000, maxTokens: 8192, vision: true, reasoning: false },
  { test: /^claude-3(?:[.-]|$)/, contextWindow: 200000, maxTokens: 4096, vision: true, reasoning: false },
  // OpenAI GPT / o-series
  { test: /^gpt-5/, contextWindow: 400000, maxTokens: 128000, vision: true, reasoning: true },
  { test: /^gpt-4[.-]1/, contextWindow: 1047576, maxTokens: 32768, vision: true, reasoning: false },
  { test: /^gpt-4[.-]5/, contextWindow: 128000, maxTokens: 16384, vision: true, reasoning: false },
  { test: /^gpt-4o/, contextWindow: 128000, maxTokens: 16384, vision: true, reasoning: false },
  { test: /^gpt-4-turbo/, contextWindow: 128000, maxTokens: 4096, vision: true, reasoning: false },
  { test: /^o[34](?:[-.]|$)/, contextWindow: 200000, maxTokens: 100000, vision: true, reasoning: true },
  { test: /^o1(?:[-.]|$)/, contextWindow: 200000, maxTokens: 100000, vision: true, reasoning: true },
  // Google Gemini
  { test: /^gemini-3/, contextWindow: 1048576, maxTokens: 65536, vision: true, reasoning: true },
  { test: /^gemini-2[.-]5/, contextWindow: 1048576, maxTokens: 65536, vision: true, reasoning: true },
  { test: /^gemini-2[.-]0/, contextWindow: 1048576, maxTokens: 8192, vision: true, reasoning: false },
  { test: /^gemini-1[.-]5/, contextWindow: 1048576, maxTokens: 8192, vision: true, reasoning: false },
  // DeepSeek
  { test: /^deepseek-(?:r1|reasoner)/, contextWindow: 131072, maxTokens: 65536, vision: false, reasoning: true },
  { test: /^deepseek-(?:v4|v3|chat)/, contextWindow: 131072, maxTokens: 8192, vision: false, reasoning: false },
  // Qwen
  { test: /^qwq/, contextWindow: 131072, maxTokens: 16384, vision: false, reasoning: true },
  { test: /^qwen-?3.*vl/, contextWindow: 131072, maxTokens: 16384, vision: true, reasoning: true },
  { test: /^qwen-?3/, contextWindow: 131072, maxTokens: 16384, vision: false, reasoning: true },
  { test: /^qwen-?2[.-]5.*vl/, contextWindow: 131072, maxTokens: 8192, vision: true, reasoning: false },
  { test: /^qwen-?(?:max|plus|turbo|2[.-]5)/, contextWindow: 131072, maxTokens: 8192, vision: false, reasoning: false },
  // GLM
  { test: /^glm-?4[.-]5/, contextWindow: 131072, maxTokens: 16384, vision: true, reasoning: true },
  { test: /^glm-?4v/, contextWindow: 128000, maxTokens: 4096, vision: true, reasoning: false },
  { test: /^glm-?(?:z1|4-?zero)/, contextWindow: 128000, maxTokens: 16384, vision: false, reasoning: true },
  { test: /^glm-?4/, contextWindow: 128000, maxTokens: 8192, vision: false, reasoning: false },
  // xAI Grok / Moonshot Kimi / MiniMax / Meta Llama
  { test: /^grok-[34]/, contextWindow: 131072, maxTokens: 16384, vision: true, reasoning: true },
  { test: /^grok-2-vision/, contextWindow: 131072, maxTokens: 8192, vision: true, reasoning: false },
  { test: /^kimi-k2/, contextWindow: 131072, maxTokens: 16384, vision: false, reasoning: true },
  { test: /^minimax-m[12]/, contextWindow: 200000, maxTokens: 16384, vision: false, reasoning: true },
  { test: /^llama-4/, contextWindow: 256000, maxTokens: 16384, vision: true, reasoning: false },
  { test: /^llama-3[.-][123]/, contextWindow: 131072, maxTokens: 8192, vision: false, reasoning: false },
];

const numPos = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const strArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").map((x) => x.toLowerCase()) : []);

export function normalizeModelId(id) {
  let s = String(id || "").trim().toLowerCase().replace(/_/g, "-");
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  return s;
}

export function stripTierSuffix(id) {
  let s = normalizeModelId(id);
  for (let i = 0; i < 3; i++) {
    let next = s.replace(/-((0[1-9]|1[0-2])\d{2}|\d{6,8})$/, "");
    for (const suf of TIER_SUFFIXES) {
      if (next.endsWith(suf) && next.length > suf.length + 2) {
        next = next.slice(0, -suf.length);
        break;
      }
    }
    if (next === s) return s;
    s = next;
  }
  return s;
}

export function detectReasoningFromId(id) {
  const lower = normalizeModelId(id);
  return REASONING_RE.some((re) => re.test(lower));
}

export function parseEndpointModelMeta(rawModel) {
  if (!rawModel || typeof rawModel !== "object") return null;
  const id = String(rawModel.id || rawModel.name || "").replace(/^models\//, "").trim();
  if (!id) return null;
  const arch = rawModel.architecture && typeof rawModel.architecture === "object" ? rawModel.architecture : {};
  const top = rawModel.top_provider && typeof rawModel.top_provider === "object" ? rawModel.top_provider : {};
  const mods = [
    ...strArr(rawModel.modalities),
    ...strArr(rawModel.input_modalities),
    ...strArr(rawModel.input),
    ...strArr(arch.input_modalities),
  ];
  const params = strArr(rawModel.supported_parameters);
  const contextWindow = numPos(
    rawModel.context_window ?? rawModel.contextWindow ?? rawModel.context_length
    ?? rawModel.max_model_len ?? rawModel.max_context_length ?? rawModel.inputTokenLimit
    ?? top.context_length
  );
  const maxTokens = numPos(
    rawModel.max_output_tokens ?? rawModel.maxOutputTokens ?? rawModel.max_completion_tokens
    ?? rawModel.maxTokens ?? rawModel.max_tokens ?? rawModel.outputTokenLimit
    ?? top.max_completion_tokens
  );
  const vision = mods.includes("image") || rawModel.supports_vision === true || rawModel.vision === true;
  const reasoning = rawModel.reasoning === true || rawModel.supports_reasoning === true
    || mods.includes("reasoning") || params.includes("reasoning") || params.includes("include_reasoning")
    || detectReasoningFromId(id);
  const hasExplicit = contextWindow > 0 || maxTokens > 0 || vision || rawModel.reasoning === true || rawModel.supports_reasoning === true;
  if (!hasExplicit) return null;
  return {
    id,
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(vision ? { vision: true } : {}),
    ...(reasoning ? { reasoning: true } : {}),
    source: "endpoint",
  };
}

export function inferModelMetaFromRules(modelId) {
  const clean = stripTierSuffix(modelId);
  if (!clean) return null;
  const hit = BUILTIN_FAMILY_RULES.find((r) => r.test.test(clean));
  const idReasoning = detectReasoningFromId(modelId);
  const idVision = /(?:^|[-_])(?:vl|vision|omni)(?:[-_]|$)/i.test(clean);
  if (!hit) {
    if (!idReasoning && !idVision) return null;
    return {
      id: String(modelId).trim(),
      contextWindow: 128000,
      maxTokens: 0,
      vision: idVision,
      reasoning: idReasoning,
      source: "rules",
    };
  }
  return {
    id: String(modelId).trim(),
    contextWindow: hit.contextWindow,
    maxTokens: hit.maxTokens,
    vision: hit.vision || idVision,
    reasoning: hit.reasoning || idReasoning,
    source: "rules",
  };
}

export function mergeModelMeta(modelId, ...layers) {
  const id = String(modelId || "").trim();
  const base = { id, contextWindow: 128000, maxTokens: 0, vision: false, reasoning: false, source: "default" };
  for (const layer of layers) {
    if (!layer || typeof layer !== "object") continue;
    if (numPos(layer.contextWindow)) base.contextWindow = numPos(layer.contextWindow);
    if (numPos(layer.maxTokens)) base.maxTokens = numPos(layer.maxTokens);
    else if (layer.source === "manual" && layer.maxTokens === 0) base.maxTokens = 0;
    if (typeof layer.vision === "boolean") base.vision = layer.vision;
    if (typeof layer.reasoning === "boolean") base.reasoning = layer.reasoning;
    if (layer.source) base.source = String(layer.source);
  }
  return base;
}

export function resolveModelMeta(modelId, modelMetaMap = {}) {
  const id = String(modelId || "").trim();
  if (!id) return { id: "", contextWindow: 128000, maxTokens: 0, vision: false, reasoning: false, source: "default" };
  const saved = modelMetaMap && typeof modelMetaMap === "object" ? modelMetaMap[id] : null;
  const ruled = inferModelMetaFromRules(id);
  return mergeModelMeta(id, ruled, saved);
}

export function buildEndpointModelMetaMap(rawList, existingMeta = {}) {
  const out = { ...(existingMeta && typeof existingMeta === "object" ? existingMeta : {}) };
  for (const item of Array.isArray(rawList) ? rawList : []) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || item?.name || "").replace(/^models\//, "").trim();
    if (!id) continue;
    if (out[id]?.source === "manual") continue;
    const ep = typeof item === "object" ? parseEndpointModelMeta(item) : null;
    const rule = inferModelMetaFromRules(id);
    if (ep || rule) out[id] = mergeModelMeta(id, rule, ep);
  }
  return out;
}

export function parseOpenRouterCatalog(json) {
  const data = json?.data;
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const r of data) {
    if (!r || typeof r.id !== "string" || !r.id.trim()) continue;
    const ep = parseEndpointModelMeta(r);
    if (!ep) continue;
    out.push({ ...ep, normId: normalizeModelId(r.id), strippedId: stripTierSuffix(r.id), source: "openrouter" });
  }
  return out;
}

export function parseModelsDevCatalog(json) {
  if (!json || typeof json !== "object") return [];
  const out = [];
  for (const entry of Object.values(json)) {
    const models = entry?.models;
    if (!models || typeof models !== "object") continue;
    for (const [key, r] of Object.entries(models)) {
      if (!r || typeof r !== "object") continue;
      const rawId = typeof r.id === "string" && r.id.trim() ? r.id.trim() : key;
      const limit = r.limit && typeof r.limit === "object" ? r.limit : {};
      const mods = r.modalities && typeof r.modalities === "object" ? strArr(r.modalities.input) : [];
      const contextWindow = numPos(limit.context);
      const maxTokens = numPos(limit.output);
      const vision = mods.includes("image");
      const reasoning = r.reasoning === true || detectReasoningFromId(rawId);
      if (!contextWindow && !maxTokens && !vision && !reasoning) continue;
      out.push({
        id: rawId,
        normId: normalizeModelId(rawId),
        strippedId: stripTierSuffix(rawId),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        ...(vision ? { vision: true } : {}),
        ...(reasoning ? { reasoning: true } : {}),
        source: "models.dev",
      });
    }
  }
  return out;
}

function matchCatalogEntry(modelId, byNorm, byStripped) {
  const norm = normalizeModelId(modelId);
  if (byNorm.has(norm)) return byNorm.get(norm);
  const stripped = stripTierSuffix(modelId);
  if (byStripped.has(stripped)) return byStripped.get(stripped);
  return null;
}

export async function enrichModelsFromRemoteCatalogs(modelIds, { fetchFn = globalThis.fetch, signal, existingMeta = {}, force = false } = {}) {
  const ids = [...new Set((Array.isArray(modelIds) ? modelIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  const nextMeta = { ...(existingMeta && typeof existingMeta === "object" ? existingMeta : {}) };
  const targetIds = ids.filter((id) => force || nextMeta[id]?.source !== "manual");
  if (!targetIds.length || typeof fetchFn !== "function") return { ok: true, matched: 0, total: targetIds.length, meta: nextMeta, sources: [] };

  const matchedIds = new Set();
  const usedSources = [];

  const applyCatalog = (entries, sourceName) => {
    const byNorm = new Map(), byStripped = new Map();
    for (const e of entries) {
      if (e.normId && !byNorm.has(e.normId)) byNorm.set(e.normId, e);
      if (e.strippedId && !byStripped.has(e.strippedId)) byStripped.set(e.strippedId, e);
    }
    let hits = 0;
    for (const id of targetIds) {
      if (matchedIds.has(id)) continue;
      const hit = matchCatalogEntry(id, byNorm, byStripped);
      if (!hit) continue;
      const prev = nextMeta[id];
      const rule = inferModelMetaFromRules(id);
      nextMeta[id] = mergeModelMeta(id, rule, prev?.source === "endpoint" ? prev : null, {
        contextWindow: hit.contextWindow,
        maxTokens: hit.maxTokens,
        vision: hit.vision,
        reasoning: hit.reasoning,
        source: sourceName,
      });
      matchedIds.add(id);
      hits++;
    }
    if (hits > 0) usedSources.push(sourceName);
  };

  try {
    const r1 = await fetchFn("https://openrouter.ai/api/v1/models", { signal });
    if (r1?.ok) applyCatalog(parseOpenRouterCatalog(await r1.json()), "openrouter");
  } catch {}

  const remaining = targetIds.filter((id) => !matchedIds.has(id));
  if (remaining.length) {
    try {
      const r2 = await fetchFn("https://models.dev/api.json", { signal });
      if (r2?.ok) applyCatalog(parseModelsDevCatalog(await r2.json()), "models.dev");
    } catch {}
  }

  for (const id of targetIds) {
    if (!matchedIds.has(id) && !nextMeta[id]) {
      const rule = inferModelMetaFromRules(id);
      if (rule) nextMeta[id] = mergeModelMeta(id, rule);
    }
  }

  return { ok: true, matched: matchedIds.size, total: targetIds.length, meta: nextMeta, sources: usedSources };
}
