const COT_TOKENS_RE = /<(html|script|style|ui_template_updates)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|<!--[\s\S]*?(?:-->|$)|```[\s\S]*?```|`[^`\r\n]*`|<\s*(\/?)\s*(thinking|think|cot|reasoning)\s*>|<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;

export function splitThinkOutput(raw, { streaming = false } = {}) {
  const text = String(raw || "");
  if (!text) return { think: "", output: "" };
  const openTags = [];
  let cot = "", main = "", cursor = 0;
  const append = (p) => { if (openTags.length) cot += p; else main += p; };
  for (const m of text.matchAll(COT_TOKENS_RE)) {
    append(text.slice(cursor, m.index));
    if (!m[3]) append(m[0]);
    else {
      const tag = m[3].toLowerCase();
      if (!m[2]) { openTags.push(tag); if (cot) cot += "\n"; }
      else if (openTags.length) openTags.pop();
    }
    cursor = m.index + m[0].length;
  }
  let tail = text.slice(cursor);
  if (streaming) tail = tail.replace(/<\s*\/?\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking|c|co|cot|r|re|rea|reas|reaso|reason|reasoni|reasonin|reasoning)?\s*$/i, "");
  append(tail);
  return { think: cot.trim(), output: main.trim() };
}

const extractReasoningDelta = (d = {}) => d.reasoning_content || d.reasoning || d.thinking || d.thinking_content || d.reasoning_text || "";

function normalizeNativeToolCalls(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const out = [];
  for (const tc of rawList) {
    const name = String(tc?.function?.name || tc?.name || "").trim();
    if (!name) continue;
    const fnArgs = tc?.function?.arguments;
    const rawArgs = typeof fnArgs === "string" ? fnArgs : (fnArgs && typeof fnArgs === "object" ? JSON.stringify(fnArgs) : (tc?.arguments !== undefined ? JSON.stringify(tc.arguments) : "{}"));
    let args = {};
    try { const p = JSON.parse(rawArgs || "{}"); if (p && typeof p === "object") args = p; } catch { args = { __rawArguments: rawArgs }; }
    const item = { id: String(tc?.id || ""), name, args, rawArguments: rawArgs };
    if (tc?.extra_content !== undefined) item.extra_content = tc.extra_content;
    if (tc?.thought_signature !== undefined) item.thought_signature = tc.thought_signature;
    out.push(item);
  }
  return out;
}

function normalizeApiUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0;
  const output = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0;
  const cacheRead = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? 0) || 0;
  const cacheWrite = Number(raw.cache_creation_input_tokens ?? 0) || 0;
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  const cacheExclusive = raw.cache_read_input_tokens !== undefined || raw.cache_creation_input_tokens !== undefined;
  return { input, output, cacheRead, cacheWrite, ...(cacheExclusive ? { cacheExclusive: true } : {}), total: Number(raw.total_tokens || (input + output)) || 0 };
}

function applySlidingCacheControl(messages, tools) {
  const outMsgs = Array.isArray(messages) ? messages.map((m) => (m && typeof m === "object" ? { ...m } : m)) : [];
  const markContent = (msg) => {
    if (!msg) return;
    if (typeof msg.content === "string" && msg.content.length > 0) {
      msg.content = [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }];
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      const cloned = msg.content.map((p) => (p && typeof p === "object" ? { ...p } : p));
      const last = cloned[cloned.length - 1];
      if (last && typeof last === "object") last.cache_control = { type: "ephemeral" };
      msg.content = cloned;
    }
  };
  if (outMsgs.length > 0 && outMsgs[0]?.role === "system") markContent(outMsgs[0]);
  // Sliding breakpoint on the last user message (skip role:"tool" to stay compliant with OpenAI string-only tool content)
  for (let i = outMsgs.length - 1; i >= 1; i--) {
    if (outMsgs[i]?.role === "user") {
      markContent(outMsgs[i]);
      break;
    }
  }
  let outTools = tools;
  if (Array.isArray(tools) && tools.length) {
    outTools = tools.map((t, idx) => (idx === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t));
  }
  return { messages: outMsgs, tools: outTools };
}

export function normalizeApiBaseUrl(rawUrl) {
  let s = String(rawUrl ?? "").replace(/[\u200B-\u200D\uFEFF\u00AD\u2060\r\n]/g, "").trim();
  if (!s) return "";
  s = s.replace(/\/+$/, "");
  s = s.replace(/\/(?:chat\/completions|completions|models|responses|messages)$/i, "");
  return s.replace(/\/+$/, "");
}

export function sanitizeApiKey(rawKey, label = "API 密钥") {
  let s = String(rawKey ?? "").replace(/[\u200B-\u200D\uFEFF\u00AD\u2060\r\n]/g, "").trim();
  if (!s) return "";
  s = s.replace(/^Bearer\s+/i, "").trim();
  if (/[^\x21-\x7E]/.test(s)) {
    throw new Error(`${label}包含中文、空格或全角符号，请检查并重新粘贴纯英文数字密钥`);
  }
  return s;
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(reason ? String(reason) : "请求已中止");
  err.name = "AbortError";
  return err;
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.("retry-after");
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= 0) return Math.min(Math.round(num * 1000), 10000);
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) return Math.min(Math.max(0, ts - Date.now()), 10000);
  return null;
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function createOpenAiDriver({ getConfig }) {
  const unsupportedCacheControlHosts = new Set();
  const unsupportedCacheKeyHosts = new Set();
  const unsupportedReasoningContentHosts = new Set();
  return async function aiDriver(req, { getSecret }) {
    const cfg = getConfig(), baseUrl = normalizeApiBaseUrl(cfg.baseUrl), apiKey = sanitizeApiKey(getSecret("apiKey"), "API 密钥"), model = req.model || cfg.model;
    if (!baseUrl || !apiKey || !model) throw new Error("请先在设置中配置 API 地址、密钥与默认模型");
    const buildBody = ({ withCacheControl, withCacheKey, withReasoningContent }) => {
      let reqMessages = req.messages, reqTools = req.tools;
      if (!withReasoningContent && Array.isArray(reqMessages)) {
        reqMessages = reqMessages.map((m) => {
          if (!m || typeof m !== "object" || !Object.prototype.hasOwnProperty.call(m, "reasoning_content")) return m;
          const copy = { ...m };
          delete copy.reasoning_content;
          return copy;
        });
      }
      if (withCacheControl && req.enableCacheControl) {
        const applied = applySlidingCacheControl(reqMessages, reqTools);
        reqMessages = applied.messages;
        reqTools = applied.tools;
      }
      const b = { model, stream: req.stream !== false, messages: reqMessages, temperature: req.temperature ?? 0.7 };
      if (Number.isFinite(Number(req.maxTokens)) && Number(req.maxTokens) > 0) b.max_tokens = Math.floor(Number(req.maxTokens));
      if (Array.isArray(reqTools) && reqTools.length) {
        b.tools = reqTools;
        if (req.tool_choice !== undefined) b.tool_choice = req.tool_choice;
      }
      if (req.stream !== false && req.includeUsage) b.stream_options = { include_usage: true };
      if (withCacheKey && req.promptCacheKey) b.prompt_cache_key = String(req.promptCacheKey);
      return b;
    };

    const hostKey = `${baseUrl}::${model}`;
    let withCacheControl = !unsupportedCacheControlHosts.has(hostKey) && Boolean(req.enableCacheControl);
    let withCacheKey = !unsupportedCacheKeyHosts.has(hostKey) && Boolean(req.promptCacheKey);
    let withReasoningContent = !unsupportedReasoningContentHosts.has(hostKey);
    const timeoutMs = Number.isFinite(Number(req.timeoutMs)) && Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 120000;
    const maxRetries = Number.isInteger(req._maxRetries) && req._maxRetries >= 0 ? req._maxRetries : 2;
    const retryBaseMs = Number.isFinite(Number(req._retryBaseMs)) && Number(req._retryBaseMs) >= 0 ? Number(req._retryBaseMs) : 400;

    let activeCleanup = null;
    const cleanupActive = () => {
      if (activeCleanup) {
        const fn = activeCleanup;
        activeCleanup = null;
        fn();
      }
    };

    const doFetchOnce = async (bodyObj) => {
      cleanupActive();
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const onExtAbort = () => ctrl?.abort(req.signal?.reason);
      if (req.signal?.aborted) ctrl?.abort(req.signal.reason);
      else req.signal?.addEventListener?.("abort", onExtAbort, { once: true });
      const timer = ctrl ? setTimeout(() => ctrl.abort(new Error(`AI 请求超时 (${timeoutMs}ms)`)), timeoutMs) : null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener?.("abort", onExtAbort);
      };
      activeCleanup = cleanup;
      try {
        const resp = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          signal: ctrl ? ctrl.signal : req.signal,
          body: JSON.stringify(bodyObj),
        });
        // Header received: stop the header timeout, but KEEP onExtAbort bound until body finishes!
        if (timer) clearTimeout(timer);
        activeCleanup = () => req.signal?.removeEventListener?.("abort", onExtAbort);
        return resp;
      } catch (err) {
        cleanupActive();
        throw err;
      }
    };

    const doFetchWithRetry = async (bodyObj) => {
      for (let attempt = 0; ; attempt++) {
        const resp = await doFetchOnce(bodyObj);
        if (!resp.ok && RETRYABLE_HTTP_STATUSES.has(resp.status) && attempt < maxRetries && !req.signal?.aborted) {
          const retryAfterMs = parseRetryAfterMs(resp.headers);
          try { await resp.body?.cancel?.(); } catch {}
          cleanupActive();
          const delayMs = retryAfterMs !== null ? retryAfterMs : retryBaseMs * (2 ** attempt);
          await sleepWithAbort(delayMs, req.signal);
          continue;
        }
        return resp;
      }
    };

    try {
      let resp = await doFetchWithRetry(buildBody({ withCacheControl, withCacheKey, withReasoningContent }));
      const hasReasoningField = Array.isArray(req.messages) && req.messages.some((m) => m && typeof m === "object" && Object.prototype.hasOwnProperty.call(m, "reasoning_content"));
      if (!resp.ok && (withCacheControl || withCacheKey || (withReasoningContent && hasReasoningField)) && (resp.status === 400 || resp.status === 422)) {
        const errTxt = await resp.text().catch(() => resp.statusText);
        if (/reasoning_content|cache_control|prompt_cache_key|extra_forbidden|unrecognized|unknown field|invalid.*content|must be a string/i.test(errTxt)) {
          if (/reasoning_content/i.test(errTxt) && withReasoningContent && hasReasoningField) {
            unsupportedReasoningContentHosts.add(hostKey); withReasoningContent = false;
          } else {
            const onlyCtrl = /cache_control|invalid.*content|must be a string/i.test(errTxt) && !/prompt_cache_key|unknown field|extra_forbidden/i.test(errTxt);
            if (onlyCtrl) {
              unsupportedCacheControlHosts.add(hostKey); withCacheControl = false;
            } else {
              unsupportedCacheKeyHosts.add(hostKey); withCacheKey = false;
              unsupportedCacheControlHosts.add(hostKey); withCacheControl = false;
              if (hasReasoningField) { unsupportedReasoningContentHosts.add(hostKey); withReasoningContent = false; }
            }
          }
          resp = await doFetchWithRetry(buildBody({ withCacheControl, withCacheKey, withReasoningContent }));
        } else {
          throw new Error(`API 错误 (${resp.status}): ${errTxt.slice(0, 180)}`);
        }
      }
      if (!resp.ok) throw new Error(`API 错误 (${resp.status}): ${(await resp.text().catch(() => resp.statusText)).slice(0, 180)}`);

      const finalize = (rawText, nativeReason, toolCalls, usage, finishReason = null, streamCompleted = true) => {
        const sp = splitThinkOutput(rawText, { streaming: false });
        const nativeThink = String(nativeReason || "").trim();
        const think = [nativeReason, sp.think].filter(Boolean).join("\n\n").trim();
        if (!sp.output && think && !toolCalls.length) throw new Error("模型仅返回了思考内容而未输出正文，请重试或切换模型");
        return {
          text: rawText,
          think,
          ...(nativeThink ? { nativeThink, hasNativeReasoning: true } : {}),
          output: sp.output,
          toolCalls,
          usage,
          finishReason,
          streamCompleted,
        };
      };

      const contentType = String(resp.headers?.get?.("content-type") || "").toLowerCase();
      const isJsonResp = contentType.includes("application/json");
      if (req.stream === false || isJsonResp || !resp.body || typeof resp.body.getReader !== "function") {
        const data = await resp.json();
        if (data?.error) throw new Error(data.error.message || JSON.stringify(data.error));
        const choice0 = data.choices?.[0] || {}, msg = choice0.message || {};
        return finalize(msg.content || choice0.text || "", extractReasoningDelta(msg), normalizeNativeToolCalls(msg.tool_calls), normalizeApiUsage(data.usage), choice0.finish_reason || null, true);
      }

      const reader = resp.body.getReader(), decoder = new TextDecoder(), streamToolMap = new Map();
      let buf = "", thinkBuf = "", outBuf = "", sseError = null, lastEmit = 0, streamUsage = null, lastToolIdx = -1, finishReason = null, sawDone = false;

      const processLine = (line) => {
        const t = line.trim();
        if (!t.startsWith("data:")) return;
        const payload = t.slice(5).trim();
        if (!payload) return;
        if (payload === "[DONE]") { sawDone = true; return; }
        try {
          const parsed = JSON.parse(payload);
          if (parsed?.error) { if (!sseError) sseError = parsed.error.message || JSON.stringify(parsed.error); return; }
          if (parsed.usage) streamUsage = normalizeApiUsage(parsed.usage) || streamUsage;
          const choice = parsed.choices?.[0] || {}, delta = choice.delta || {};
          if (choice.finish_reason) finishReason = String(choice.finish_reason);
          thinkBuf += extractReasoningDelta(delta);
          outBuf += delta.content ?? choice.text ?? "";
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              let idx;
              const prevAcc = lastToolIdx >= 0 ? streamToolMap.get(lastToolIdx) : null;
              if (Number.isInteger(tc?.index)) {
                idx = tc.index;
              } else if (tc?.id) {
                const idStr = String(tc.id);
                if (prevAcc && prevAcc.id === idStr) idx = lastToolIdx;
                else if (prevAcc && !prevAcc.id && !prevAcc.function.name && !prevAcc.function.arguments) idx = lastToolIdx;
                else idx = streamToolMap.size;
              } else if (lastToolIdx < 0) {
                idx = streamToolMap.size;
              } else {
                idx = lastToolIdx;
              }
              lastToolIdx = idx;
              let acc = streamToolMap.get(idx);
              if (!acc) { acc = { id: "", function: { name: "", arguments: "" } }; streamToolMap.set(idx, acc); }
              const prevId = acc.id;
              if (tc.id) acc.id = String(tc.id);
              if (tc.extra_content !== undefined) {
                if (tc.extra_content && typeof tc.extra_content === "object" && acc.extra_content && typeof acc.extra_content === "object") {
                  acc.extra_content = { ...acc.extra_content, ...tc.extra_content };
                } else {
                  acc.extra_content = tc.extra_content;
                }
              }
              if (tc.thought_signature !== undefined) acc.thought_signature = tc.thought_signature;
              if (tc.function?.name) {
                const nm = String(tc.function.name);
                if (!acc.function.name) {
                  acc.function.name = nm;
                } else {
                  const isEchoWithId = Boolean(tc.id) && prevId === String(tc.id) && nm === acc.function.name;
                  const isEchoWithIndexAndArgs = Number.isInteger(tc?.index) && !tc.id && nm.length > 1 && nm === acc.function.name && acc.function.arguments.length > 0;
                  if (!isEchoWithId && !isEchoWithIndexAndArgs) acc.function.name += nm;
                }
              }
              if (tc.function?.arguments) acc.function.arguments += typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
            }
          }
          const now = Date.now();
          if (req.onChunk && now - lastEmit >= 60) {
            lastEmit = now;
            const sp = splitThinkOutput(outBuf, { streaming: true });
            req.onChunk({ think: [thinkBuf, sp.think].filter(Boolean).join("\n\n"), output: sp.output, toolCallCount: streamToolMap.size });
          }
        } catch {}
      };

      let onStreamAbort = null;
      const streamAbortPromise = req.signal
        ? new Promise((_, rej) => {
            if (req.signal.aborted) { rej(createAbortError(req.signal.reason)); return; }
            onStreamAbort = () => rej(createAbortError(req.signal.reason));
            req.signal.addEventListener("abort", onStreamAbort, { once: true });
          })
        : null;
      // Prevent unhandled rejection if stream completes before abort
      if (streamAbortPromise) streamAbortPromise.catch(() => {});

      let needsCancel = false;
      try {
        while (true) {
          if (req.signal?.aborted) { needsCancel = true; throw createAbortError(req.signal.reason); }
          let chunkTimer = null;
          const racers = [
            reader.read(),
            new Promise((_, rej) => { chunkTimer = setTimeout(() => rej(new Error(`流式读取超时 (${timeoutMs}ms)`)), timeoutMs); }),
          ];
          if (streamAbortPromise) racers.push(streamAbortPromise);
          const readRes = await Promise.race(racers).finally(() => { if (chunkTimer) clearTimeout(chunkTimer); });
          const { done, value } = readRes;
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          for (const l of lines) { processLine(l); if (sseError) break; }
          if (sseError) { needsCancel = true; break; }
        }
        buf += decoder.decode();
        if (buf.trim()) processLine(buf);
      } catch (err) {
        needsCancel = true;
        throw err;
      } finally {
        if (onStreamAbort && req.signal) req.signal.removeEventListener("abort", onStreamAbort);
        if (needsCancel) { try { await reader.cancel(); } catch {} }
        try { reader.releaseLock(); } catch {}
      }

      if (sseError) throw new Error(`流式接口返回错误: ${sseError}`);
      const ordered = [...streamToolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
      const res = finalize(outBuf, thinkBuf, normalizeNativeToolCalls(ordered), streamUsage, finishReason, sawDone || !!finishReason);
      if (req.onChunk) req.onChunk(res);
      return res;
    } finally {
      cleanupActive();
    }
  };
}
