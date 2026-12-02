// Codex (openai/codex) + Pi (earendil-works/pi) Hybrid Agent Harness Core
// Pure JS, zero DOM dependency, unit-testable.

export const APPROVAL_MODES = Object.freeze(["plan", "suggest", "auto-edit"]);
export const TOOL_EXECUTION_MODES = Object.freeze(["parallel", "sequential"]);
export const QUEUE_MODES = Object.freeze(["all", "one-at-a-time"]);

export function flexFindSafe(haystack, needle) {
  const src = String(haystack || "");
  const q = String(needle || "");
  if (!q) return { ok: false };
  if (src.includes(q)) return { ok: true, matched: q };
  const rawLines = src.split("\n");
  const trimQ = q.split("\n").map((l) => l.trimEnd()).join("\n");
  const trimSrc = rawLines.map((l) => l.trimEnd()).join("\n");
  const idx = trimSrc.indexOf(trimQ);
  if (trimQ && idx >= 0) {
    const prefix = trimSrc.slice(0, idx);
    const lastNl = prefix.lastIndexOf("\n");
    const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1;
    const startCol = lastNl < 0 ? idx : idx - lastNl - 1;
    const qLines = trimQ.split("\n");
    if (qLines.length === 1) {
      const cand = (rawLines[lineBase] || "").slice(startCol, startCol + trimQ.length);
      if (cand && src.includes(cand)) return { ok: true, matched: cand };
    } else {
      const endLineIdx = lineBase + qLines.length - 1;
      const lastLen = qLines[qLines.length - 1].length;
      const sliced = rawLines.slice(lineBase, endLineIdx + 1);
      sliced[0] = (sliced[0] || "").slice(startCol);
      sliced[sliced.length - 1] = (sliced[sliced.length - 1] || "").slice(0, lastLen);
      const cand = sliced.join("\n");
      if (cand && src.includes(cand)) return { ok: true, matched: cand };
    }
  }
  return { ok: false };
}

function extractFirstBalancedObject(text) {
  const src = String(text || "");
  for (let start = 0; start < src.length; start += 1) {
    if (src[start] !== "{") continue;
    const stack = ["}"];
    let inStr = false;
    let escaped = false;
    for (let i = start + 1; i < src.length; i += 1) {
      const c = src[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") stack.push("}");
      else if (c === "[") stack.push("]");
      else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] !== c) break;
        stack.pop();
        if (stack.length === 0) {
          try {
            const parsed = JSON.parse(src.slice(start, i + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          } catch {}
          break;
        }
      }
    }
  }
  return null;
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

export function parseAgentResponse(rawText) {
  const raw = String(rawText || "").trim();
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed = null;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    parsed = extractFirstBalancedObject(stripped);
  }
  if (!parsed || typeof parsed !== "object") {
    return { kind: "text", text: raw, stripped };
  }
  if (parsed.tool === "done") {
    return {
      kind: "done",
      summary: String(parsed.args?.summary || parsed.thought || "已完成。"),
      thought: String(parsed.thought || ""),
      stripped,
    };
  }
  if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) {
    const validCalls = parsed.tool_calls
      .filter((c) => c && typeof c.tool === "string" && c.tool.trim())
      .map((c) => ({
        tool: c.tool.trim(),
        args: (c.args && typeof c.args === "object") ? c.args : {},
      }));
    if (validCalls.length > 0) {
      return {
        kind: "tool_calls",
        thought: String(parsed.thought || ""),
        calls: validCalls,
        stripped,
      };
    }
  }
  if (typeof parsed.tool === "string" && parsed.tool.trim()) {
    return {
      kind: "tool_calls",
      thought: String(parsed.thought || ""),
      calls: [{ tool: parsed.tool.trim(), args: (parsed.args && typeof parsed.args === "object") ? parsed.args : {} }],
      stripped,
    };
  }
  return { kind: "text", text: raw, stripped };
}

/**
 * Codex-inspired retained tool output filter (compact_retained_tool_outputs.rs):
 * Preserves messages explicitly tagged `retainAcrossWindows: true` across context compaction.
 */
export function compactHistoryWithRetention(messages = [], summaryText = "") {
  const retained = messages.filter((m) => m && m.retainAcrossWindows === true);
  return [
    { role: "system", content: `[CONTEXT_COMPACTION]\n${String(summaryText || "已压缩历史上下文。")}`, isCompaction: true },
    ...retained,
  ];
}

export function createPiHarnessEngine({
  tools,
  aiInvoke,
  approvalMode = "suggest",
  toolExecutionMode = "parallel",
  queueMode = "all",
  maxSteps = 12,
  beforeToolCall = null,
  afterToolCall = null,
  onEvent = null,
} = {}) {
  let mode = APPROVAL_MODES.includes(approvalMode) ? approvalMode : "suggest";
  let execMode = TOOL_EXECUTION_MODES.includes(toolExecutionMode) ? toolExecutionMode : "parallel";
  let qMode = QUEUE_MODES.includes(queueMode) ? queueMode : "all";
  let plan = [];
  const steeringQueue = [];
  const listeners = new Set();
  if (typeof onEvent === "function") listeners.add(onEvent);

  function emit(ev) {
    for (const fn of Array.from(listeners)) {
      try { fn(ev); } catch {}
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function setApprovalMode(next) {
    if (!APPROVAL_MODES.includes(next)) throw new Error(`Invalid approval mode: ${next}`);
    mode = next;
    emit({ type: "mode_changed", mode });
    return mode;
  }

  function setToolExecutionMode(next) {
    if (!TOOL_EXECUTION_MODES.includes(next)) throw new Error(`Invalid tool execution mode: ${next}`);
    execMode = next;
    emit({ type: "tool_execution_mode_changed", toolExecutionMode: execMode });
    return execMode;
  }

  function setQueueMode(next) {
    if (!QUEUE_MODES.includes(next)) throw new Error(`Invalid queue mode: ${next}`);
    qMode = next;
    emit({ type: "queue_mode_changed", queueMode: qMode });
    return qMode;
  }

  function steer(msg) {
    const s = String(msg || "").trim();
    if (s) steeringQueue.push(s);
  }

  function drainSteering() {
    if (!steeringQueue.length) return [];
    if (qMode === "one-at-a-time") return [steeringQueue.shift()];
    return steeringQueue.splice(0, steeringQueue.length);
  }

  async function executeSingleCall(call) {
    if (call.tool === "update_plan") {
      const steps = Array.isArray(call.args?.steps) ? call.args.steps : [];
      plan = steps.map((s) => ({
        step: String(s?.step || s?.title || "").trim(),
        status: ["pending", "in_progress", "completed"].includes(s?.status) ? s.status : "pending",
      })).filter((s) => s.step);
      emit({ type: "plan_updated", plan: [...plan] });
      return { result: { ok: true, planCount: plan.length, summary: `已更新计划 (${plan.length} 步)` }, terminate: false, retainAcrossWindows: true };
    }

    const spec = tools[call.tool];
    if (!spec) {
      return {
        result: { ok: false, error: `UNKNOWN_TOOL: ${call.tool}. Available: ${Object.keys(tools).join(", ")}, update_plan, done` },
        terminate: false,
      };
    }

    // Pi `beforeToolCall` interceptor hook
    if (typeof beforeToolCall === "function") {
      try {
        const pre = await beforeToolCall({ toolCall: call, args: call.args, approvalMode: mode });
        if (pre?.block) {
          return {
            result: { ok: false, error: pre.reason || `BLOCKED_BY_HOOK: ${call.tool}` },
            terminate: !!pre.terminate,
          };
        }
      } catch (err) {
        return {
          result: { ok: false, error: `HOOK_ERROR: ${String(err?.message || err)}` },
          terminate: false,
        };
      }
    }

    const isReadOnly = typeof spec === "function" ? false : !!spec.readOnly;
    const execFn = typeof spec === "function" ? spec : spec.execute;
    if (!isReadOnly && mode === "plan") {
      return {
        result: {
          ok: false,
          error: `APPROVAL_POLICY_BLOCKED: 当前处于 plan（只读规划）模式，禁止执行写操作 ${call.tool}。`,
        },
        terminate: false,
      };
    }

    let res;
    try {
      res = await execFn(call.args || {}, { approvalMode: mode });
    } catch (err) {
      res = { ok: false, error: `TOOL_EXECUTION_ERROR: ${String(err?.message || err)}` };
    }
    let terminate = false;
    // Pi `afterToolCall` field-by-field override hook
    if (typeof afterToolCall === "function") {
      try {
        const post = await afterToolCall({ toolCall: call, args: call.args, result: res, approvalMode: mode });
        if (post && typeof post === "object") {
          if (post.result !== undefined) res = post.result;
          if (post.terminate !== undefined) terminate = !!post.terminate;
        }
      } catch (err) {
        res = { ok: false, error: `AFTER_HOOK_ERROR: ${String(err?.message || err)}` };
      }
    }
    return { result: res, terminate, retainAcrossWindows: call.tool === "stage_patch" };
  }

  async function executeBatch(calls) {
    const results = new Array(calls.length);
    const runIndexed = async (c, idx, parallel) => {
      emit({ type: "tool_execution_start", tool: c.tool, args: c.args, parallel });
      const t0 = Date.now();
      const outcome = await executeSingleCall(c);
      const ms = Date.now() - t0;
      emit({ type: "tool_execution_end", tool: c.tool, args: c.args, result: outcome.result, ms, terminate: outcome.terminate });
      results[idx] = { call: c, result: outcome.result, ms, terminate: outcome.terminate, retainAcrossWindows: !!outcome.retainAcrossWindows };
    };

    if (execMode === "sequential") {
      for (let i = 0; i < calls.length; i++) {
        await runIndexed(calls[i], i, false);
      }
      return results;
    }

    const ro = [];
    const mut = [];
    calls.forEach((c, idx) => {
      const spec = tools[c.tool];
      const isRo = c.tool === "update_plan" || (spec && typeof spec === "object" && !!spec.readOnly);
      if (isRo) ro.push({ c, idx });
      else mut.push({ c, idx });
    });

    if (ro.length > 0) {
      await Promise.all(ro.map(({ c, idx }) => runIndexed(c, idx, ro.length > 1)));
    }
    for (const { c, idx } of mut) {
      await runIndexed(c, idx, false);
    }
    return results;
  }

  async function runTurn({ messages, signal } = {}) {
    const history = [...(messages || [])];
    const seenFingerprints = new Map();
    let finalSummary = "";
    let stepsRun = 0;

    emit({ type: "agent_start", mode, toolExecutionMode: execMode, queueMode: qMode });
    emit({ type: "turn_start", mode });

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (signal?.aborted) {
          emit({ type: "turn_aborted", step });
          emit({ type: "agent_end", status: "aborted" });
          return { status: "aborted", stepsRun, plan: [...plan], history };
        }
        stepsRun = step;
        emit({ type: "step_start", step, maxSteps });

        const resp = await aiInvoke({ messages: history, signal, step });
        const parsed = parseAgentResponse(resp?.output ?? resp?.text ?? "");

        if (parsed.kind === "text") {
          finalSummary = parsed.text;
          history.push({ role: "assistant", content: parsed.text });
          emit({ type: "turn_end", status: "completed", summary: finalSummary, stepsRun });
          emit({ type: "agent_end", status: "completed" });
          return { status: "completed", summary: finalSummary, stepsRun, plan: [...plan], history };
        }
        if (parsed.kind === "done") {
          finalSummary = parsed.summary;
          history.push({ role: "assistant", content: parsed.stripped });
          emit({ type: "turn_end", status: "completed", summary: finalSummary, stepsRun });
          emit({ type: "agent_end", status: "completed" });
          return { status: "completed", summary: finalSummary, stepsRun, plan: [...plan], history };
        }

        const batchFp = canonicalStringify(parsed.calls);
        const repeats = (seenFingerprints.get(batchFp) || 0) + 1;
        seenFingerprints.set(batchFp, repeats);
        if (repeats >= 2) {
          emit({ type: "stall_detected", step, calls: parsed.calls, repeats });
          history.push({ role: "assistant", content: parsed.stripped });
          history.push({
            role: "user",
            content: `[LOOP_GUARD] 你刚刚重复调用了完全相同的工具参数（第 ${repeats} 次）。请勿原地打转，基于已有结果推进下一步或直接输出 {"tool":"done","args":{"summary":"..."}}。`,
          });
          continue;
        }

        history.push({ role: "assistant", content: parsed.stripped });
        const batchResults = await executeBatch(parsed.calls);
        const retainAny = batchResults.some((r) => r.retainAcrossWindows);
        const obsPayload = batchResults.length === 1
          ? `[TOOL_RESULT ${batchResults[0].call.tool}]\n${JSON.stringify(batchResults[0].result)}`
          : `[TOOL_BATCH_RESULTS (${batchResults.length})]\n` + batchResults.map((r) => `- ${r.call.tool}: ${JSON.stringify(r.result)}`).join("\n");
        history.push({ role: "user", content: obsPayload, retainAcrossWindows: retainAny });

        // Pi early termination semantics: only if EVERY finalized tool result in the batch sets terminate: true
        if (batchResults.length > 0 && batchResults.every((r) => r.terminate === true)) {
          emit({ type: "turn_end", status: "terminated_by_hook", stepsRun });
          emit({ type: "agent_end", status: "terminated_by_hook" });
          return { status: "terminated_by_hook", summary: finalSummary, stepsRun, plan: [...plan], history };
        }

        const steered = drainSteering();
        if (steered.length > 0) {
          const sText = steered.join("；");
          emit({ type: "steering_injected", text: sText, queueMode: qMode });
          history.push({ role: "user", content: `[⚡ Steering 纠偏] ${sText}`, retainAcrossWindows: true });
        }
      }

      emit({ type: "turn_end", status: "max_steps", stepsRun });
      emit({ type: "agent_end", status: "max_steps" });
      return { status: "max_steps", summary: finalSummary, stepsRun, plan: [...plan], history };
    } catch (err) {
      const message = String(err?.message || err);
      emit({ type: "turn_end", status: "error", error: message, stepsRun });
      emit({ type: "agent_end", status: "error", error: message });
      throw err;
    }
  }

  // Codex-style Submission Queue entry point
  async function submit(op) {
    if (!op || typeof op !== "object") throw new Error("Submission op required");
    if (op.type === "ConfigureSession") {
      if (op.approvalMode) setApprovalMode(op.approvalMode);
      if (op.toolExecutionMode) setToolExecutionMode(op.toolExecutionMode);
      if (op.queueMode) setQueueMode(op.queueMode);
      return { ok: true, mode, toolExecutionMode: execMode, queueMode: qMode };
    }
    if (op.type === "UserTurn") {
      return runTurn({ messages: op.messages, signal: op.signal });
    }
    if (op.type === "Steer") {
      steer(op.text);
      return { ok: true, queued: steeringQueue.length };
    }
    throw new Error(`Unsupported submission op: ${op.type}`);
  }

  return Object.freeze({
    subscribe,
    submit,
    getApprovalMode: () => mode,
    setApprovalMode,
    getToolExecutionMode: () => execMode,
    setToolExecutionMode,
    getQueueMode: () => qMode,
    setQueueMode,
    getPlan: () => [...plan],
    clearPlan: () => { plan = []; emit({ type: "plan_updated", plan: [] }); },
    steer,
    drainSteering,
    executeBatch,
    runTurn,
  });
}
