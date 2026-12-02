// OpenAI-compatible AI driver with RP-Hub-grade parseCot, native Function Calling (streaming + non-streaming tool_calls), SSE error capture, and decoder flush

export function splitThinkOutput(raw, { streaming = false } = {}) {
  const text = String(raw || "");
  if (!text) return { think: "", output: "" };

  const tokens = /<(html|script|style|ui_template_updates)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?```|`[^`\r\n]*`|<\s*(\/?)\s*(thinking|think|cot|reasoning)\s*>|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  const openTags = [];
  let cotContent = "";
  let mainContent = "";
  let cursor = 0;

  const append = (part) => {
    if (openTags.length) cotContent += part;
    else mainContent += part;
  };

  for (const match of text.matchAll(tokens)) {
    append(text.slice(cursor, match.index));
    if (!match[3]) {
      append(match[0]);
    } else {
      const tag = match[3].toLowerCase();
      if (!match[2]) {
        openTags.push(tag);
        if (cotContent) cotContent += "\n";
      } else if (openTags[openTags.length - 1] === tag) {
        openTags.pop();
      }
    }
    cursor = match.index + match[0].length;
  }

  let tail = text.slice(cursor);
  if (streaming) {
    tail = tail.replace(/<\s*\/?\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking|c|co|cot|r|re|rea|reas|reaso|reason|reasoni|reasonin|reasoning)?\s*$/i, "");
  }
  append(tail);

  return { think: cotContent.trim(), output: mainContent.trim() };
}

function extractReasoningDelta(delta = {}) {
  return (
    delta.reasoning_content ||
    delta.reasoning ||
    delta.thinking ||
    delta.thinking_content ||
    delta.reasoning_text ||
    ""
  );
}

function normalizeNativeToolCalls(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const out = [];
  for (const tc of rawList) {
    const name = String(tc?.function?.name || tc?.name || "").trim();
    if (!name) continue;
    const rawArgs = typeof tc?.function?.arguments === "string"
      ? tc.function.arguments
      : (tc?.arguments !== undefined ? JSON.stringify(tc.arguments) : "{}");
    let args = {};
    try {
      const parsed = JSON.parse(rawArgs || "{}");
      if (parsed && typeof parsed === "object") args = parsed;
    } catch {
      args = { __rawArguments: rawArgs };
    }
    out.push({ id: String(tc?.id || ""), name, args, rawArguments: rawArgs });
  }
  return out;
}

function normalizeApiUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0;
  const output = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0;
  const cacheRead = Number(
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cache_read_input_tokens ??
    0
  ) || 0;
  const cacheWrite = Number(
    raw.cache_creation_input_tokens ??
    0
  ) || 0;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null;
  return { input, output, cacheRead, cacheWrite, total: Number(raw.total_tokens || (input + output)) || 0 };
}

export function createOpenAiDriver({ getConfig }) {
  return async function aiDriver(req, { getSecret }) {
    const cfg = getConfig();
    const baseUrl = String(cfg.baseUrl || "").replace(/\/+$/, "");
    const apiKey = getSecret("apiKey");
    const model = req.model || cfg.model;
    if (!baseUrl || !apiKey || !model) {
      throw new Error("请先在设置中配置 API 地址、密钥与默认模型");
    }
    const bodyObj = {
      model,
      stream: req.stream !== false,
      messages: req.messages,
      temperature: req.temperature ?? 0.7,
    };
    if (Array.isArray(req.tools) && req.tools.length > 0) {
      bodyObj.tools = req.tools;
      if (req.tool_choice !== undefined) bodyObj.tool_choice = req.tool_choice;
    }
    if (req.stream !== false && req.includeUsage) {
      bodyObj.stream_options = { include_usage: true };
    }

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: req.signal,
      body: JSON.stringify(bodyObj),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => resp.statusText);
      throw new Error(`API 错误 (${resp.status}): ${errText.slice(0, 180)}`);
    }
    if (req.stream === false || !resp.body || typeof resp.body.getReader !== "function") {
      const data = await resp.json();
      if (data?.error) throw new Error(data.error.message || JSON.stringify(data.error));
      const msg = data.choices?.[0]?.message || {};
      const nativeReason = extractReasoningDelta(msg);
      const rawText = msg.content || data.choices?.[0]?.text || "";
      const toolCalls = normalizeNativeToolCalls(msg.tool_calls);
      const split = splitThinkOutput(rawText, { streaming: false });
      const think = [nativeReason, split.think].filter(Boolean).join("\n\n").trim();
      if (!split.output && think && toolCalls.length === 0) {
        throw new Error("模型仅返回了思考内容而未输出正文，请重试或切换模型");
      }
      return { text: rawText, think, output: split.output, toolCalls, usage: normalizeApiUsage(data.usage) };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let thinkBuf = "";
    let outBuf = "";
    let sseError = null;
    let lastEmit = 0;
    const streamToolMap = new Map();
    let streamUsage = null;

    function processLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload);
        if (parsed?.error) {
          sseError = parsed.error.message || JSON.stringify(parsed.error);
          return;
        }
        if (parsed.usage) streamUsage = normalizeApiUsage(parsed.usage) || streamUsage;
        const choice = parsed.choices?.[0] || {};
        const delta = choice.delta || {};
        const reasonDelta = extractReasoningDelta(delta);
        const contentDelta = delta.content ?? choice.text ?? "";
        if (reasonDelta) thinkBuf += reasonDelta;
        if (contentDelta) outBuf += contentDelta;
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = Number.isInteger(tc?.index) ? tc.index : streamToolMap.size;
            let acc = streamToolMap.get(idx);
            if (!acc) {
              acc = { id: "", function: { name: "", arguments: "" } };
              streamToolMap.set(idx, acc);
            }
            if (tc.id) acc.id = String(tc.id);
            if (tc.function?.name) acc.function.name += String(tc.function.name);
            if (tc.function?.arguments) acc.function.arguments += String(tc.function.arguments);
          }
        }
        const now = Date.now();
        if (req.onChunk && now - lastEmit >= 60) {
          lastEmit = now;
          const sp = splitThinkOutput(outBuf, { streaming: true });
          req.onChunk({
            think: [thinkBuf, sp.think].filter(Boolean).join("\n\n"),
            output: sp.output,
            toolCallCount: streamToolMap.size,
          });
        }
      } catch {}
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) processLine(line);
      }
      buf += decoder.decode();
      if (buf.trim()) processLine(buf);
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    if (sseError) {
      throw new Error(`流式接口返回错误: ${sseError}`);
    }
    const orderedToolCalls = [...streamToolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);
    const toolCalls = normalizeNativeToolCalls(orderedToolCalls);
    const finalSplit = splitThinkOutput(outBuf, { streaming: false });
    const finalThink = [thinkBuf, finalSplit.think].filter(Boolean).join("\n\n").trim();
    if (!finalSplit.output && finalThink && toolCalls.length === 0) {
      throw new Error("模型仅返回了思考内容而未输出正文，请重试或切换模型");
    }
    const res = { text: outBuf, think: finalThink, output: finalSplit.output, toolCalls, usage: streamUsage };
    if (req.onChunk) req.onChunk(res);
    return res;
  };
}
