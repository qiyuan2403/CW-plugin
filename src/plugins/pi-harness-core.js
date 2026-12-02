export const APPROVAL_MODES = Object.freeze(["plan", "suggest", "auto-edit"]);
export const TOOL_EXECUTION_MODES = Object.freeze(["parallel", "sequential"]);
export const QUEUE_MODES = Object.freeze(["all", "one-at-a-time"]);

export function flexFindSafe(haystack, needle) {
  const src = String(haystack || ""), q = String(needle || "");
  if (!q) return { ok: false };
  if (src.includes(q)) return { ok: true, matched: q };
  const rawLines = src.split("\n"), trimQ = q.split("\n").map((l) => l.trimEnd()).join("\n");
  const trimSrc = rawLines.map((l) => l.trimEnd()).join("\n"), idx = trimSrc.indexOf(trimQ);
  if (trimQ && idx >= 0) {
    const prefix = trimSrc.slice(0, idx), lastNl = prefix.lastIndexOf("\n");
    const lineBase = lastNl < 0 ? 0 : prefix.split("\n").length - 1;
    const startCol = lastNl < 0 ? idx : idx - lastNl - 1;
    const qLines = trimQ.split("\n");
    const cand = qLines.length === 1
      ? (rawLines[lineBase] || "").slice(startCol, startCol + trimQ.length)
      : (() => {
          const s = rawLines.slice(lineBase, lineBase + qLines.length);
          s[0] = (s[0] || "").slice(startCol);
          s[s.length - 1] = (s[s.length - 1] || "").slice(0, qLines[qLines.length - 1].length);
          return s.join("\n");
        })();
    if (cand && src.includes(cand)) return { ok: true, matched: cand };
  }
  return { ok: false };
}

function extractFirstBalancedObject(text) {
  const src = String(text || "");
  for (let start = 0; start < src.length; start++) {
    if (src[start] !== "{") continue;
    const stack = ["}"];
    let inStr = false, escaped = false;
    for (let i = start + 1; i < src.length; i++) {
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
        if (!stack.length) {
          try { const p = JSON.parse(src.slice(start, i + 1)); if (p && typeof p === "object" && !Array.isArray(p)) return p; } catch {}
          break;
        }
      }
    }
  }
  return null;
}

const canonicalStringify = (v) => v === null || typeof v !== "object"
  ? JSON.stringify(v)
  : Array.isArray(v)
    ? `[${v.map(canonicalStringify).join(",")}]`
    : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalStringify(v[k])}`).join(",")}}`;

export function parseAgentResponse(rawText) {
  const raw = String(rawText || "").trim();
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed = null;
  try { parsed = JSON.parse(stripped); } catch { parsed = extractFirstBalancedObject(stripped); }
  if (!parsed || typeof parsed !== "object") return { kind: "text", text: raw, stripped };
  if (parsed.tool === "done") return { kind: "done", summary: String(parsed.args?.summary || parsed.thought || "已完成。"), thought: String(parsed.thought || ""), stripped };
  if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length) {
    const calls = parsed.tool_calls.filter((c) => typeof c?.tool === "string" && c.tool.trim())
      .map((c) => ({ tool: c.tool.trim(), args: c.args && typeof c.args === "object" ? c.args : {} }));
    if (calls.length) return { kind: "tool_calls", thought: String(parsed.thought || ""), calls, stripped };
  }
  if (typeof parsed.tool === "string" && parsed.tool.trim()) {
    return { kind: "tool_calls", thought: String(parsed.thought || ""), calls: [{ tool: parsed.tool.trim(), args: parsed.args && typeof parsed.args === "object" ? parsed.args : {} }], stripped };
  }
  return { kind: "text", text: raw, stripped };
}

export const compactHistoryWithRetention = (messages = [], summaryText = "") => [
  { role: "system", content: `[CONTEXT_COMPACTION]\n${String(summaryText || "已压缩历史上下文。")}`, isCompaction: true },
  ...messages.filter((m) => m?.retainAcrossWindows === true),
];

export function createPiHarnessEngine({
  tools, aiInvoke, approvalMode = "suggest", toolExecutionMode = "parallel",
  queueMode = "all", maxSteps = 12, beforeToolCall = null, afterToolCall = null, onEvent = null,
} = {}) {
  let mode = APPROVAL_MODES.includes(approvalMode) ? approvalMode : "suggest";
  let execMode = TOOL_EXECUTION_MODES.includes(toolExecutionMode) ? toolExecutionMode : "parallel";
  let qMode = QUEUE_MODES.includes(queueMode) ? queueMode : "all";
  let plan = [];
  const steeringQueue = [], listeners = new Set();
  if (typeof onEvent === "function") listeners.add(onEvent);

  const emit = (ev) => { for (const fn of [...listeners]) { try { fn(ev); } catch {} } };
  const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const setApprovalMode = (next) => { if (!APPROVAL_MODES.includes(next)) throw new Error(`Invalid approval mode: ${next}`); mode = next; emit({ type: "mode_changed", mode }); return mode; };
  const setToolExecutionMode = (next) => { if (!TOOL_EXECUTION_MODES.includes(next)) throw new Error(`Invalid tool execution mode: ${next}`); execMode = next; emit({ type: "tool_execution_mode_changed", toolExecutionMode: execMode }); return execMode; };
  const setQueueMode = (next) => { if (!QUEUE_MODES.includes(next)) throw new Error(`Invalid queue mode: ${next}`); qMode = next; emit({ type: "queue_mode_changed", queueMode: qMode }); return qMode; };
  const steer = (msg) => { const s = String(msg || "").trim(); if (s) steeringQueue.push(s); };
  const drainSteering = () => !steeringQueue.length ? [] : qMode === "one-at-a-time" ? [steeringQueue.shift()] : steeringQueue.splice(0, steeringQueue.length);

  const isReadOnlyCall = (c) => {
    if (c.tool === "update_plan") return true;
    if (!Object.prototype.hasOwnProperty.call(tools, c.tool)) return false;
    const sp = tools[c.tool];
    return typeof sp === "object" && sp !== null && !!sp.readOnly;
  };

  async function executeSingleCall(call) {
    const isPlan = call.tool === "update_plan";
    const spec = isPlan ? null : (Object.prototype.hasOwnProperty.call(tools, call.tool) ? tools[call.tool] : null);
    if (!isPlan && !spec) return { result: { ok: false, error: `UNKNOWN_TOOL: ${call.tool}. Available: ${Object.keys(tools).join(", ")}, update_plan, done` }, terminate: false };

    if (typeof beforeToolCall === "function") {
      try {
        const pre = await beforeToolCall({ toolCall: call, args: call.args, approvalMode: mode });
        if (pre?.block) return { result: { ok: false, error: pre.reason || `BLOCKED_BY_HOOK: ${call.tool}` }, terminate: !!pre.terminate };
      } catch (err) {
        return { result: { ok: false, error: `HOOK_ERROR: ${String(err?.message || err)}` }, terminate: false };
      }
    }
    if (isPlan) {
      plan = (Array.isArray(call.args?.steps) ? call.args.steps : []).map((s) => ({
        step: String(s?.step || s?.title || "").trim(),
        status: ["pending", "in_progress", "completed"].includes(s?.status) ? s.status : "pending",
      })).filter((s) => s.step);
      emit({ type: "plan_updated", plan: [...plan] });
      return { result: { ok: true, planCount: plan.length, summary: `已更新计划 (${plan.length} 步)` }, terminate: false, retainAcrossWindows: true };
    }
    const isReadOnly = typeof spec !== "function" && !!spec.readOnly;
    const execFn = typeof spec === "function" ? spec : spec.execute;
    if (!isReadOnly && mode === "plan") {
      return { result: { ok: false, error: `APPROVAL_POLICY_BLOCKED: 当前处于 plan（只读规划）模式，禁止执行写操作 ${call.tool}。` }, terminate: false };
    }

    let res, terminate = false;
    try { res = await execFn(call.args || {}, { approvalMode: mode }); }
    catch (err) { res = { ok: false, error: `TOOL_EXECUTION_ERROR: ${String(err?.message || err)}` }; }
    if (typeof afterToolCall === "function") {
      try {
        const post = await afterToolCall({ toolCall: call, args: call.args, result: res, approvalMode: mode });
        if (post && typeof post === "object") {
          if (post.result !== undefined) res = post.result;
          if (post.terminate !== undefined) terminate = !!post.terminate;
        }
      } catch (err) { res = { ok: false, error: `AFTER_HOOK_ERROR: ${String(err?.message || err)}` }; }
    }
    return { result: res, terminate, retainAcrossWindows: call.tool === "stage_patch" };
  }

  async function executeBatch(calls) {
    const results = [];
    const runOne = async (c, parallel) => {
      emit({ type: "tool_execution_start", tool: c.tool, args: c.args, parallel });
      const t0 = Date.now(), outcome = await executeSingleCall(c), ms = Date.now() - t0;
      emit({ type: "tool_execution_end", tool: c.tool, args: c.args, result: outcome.result, ms, terminate: outcome.terminate });
      return { call: c, result: outcome.result, ms, terminate: outcome.terminate, retainAcrossWindows: !!outcome.retainAcrossWindows };
    };
    if (execMode === "sequential") {
      for (let i = 0; i < calls.length; i++) {
        const r = await runOne(calls[i], false);
        results.push(r);
        if (r.terminate) break;
      }
      return results;
    }
    let i = 0;
    while (i < calls.length) {
      if (isReadOnlyCall(calls[i])) {
        const seg = [];
        while (i < calls.length && isReadOnlyCall(calls[i])) seg.push(calls[i++]);
        const segRes = await Promise.all(seg.map((c) => runOne(c, seg.length > 1)));
        results.push(...segRes);
        if (segRes.some((r) => r.terminate)) break;
      } else {
        const r = await runOne(calls[i++], false);
        results.push(r);
        if (r.terminate) break;
      }
    }
    return results;
  }

  async function runTurn({ messages, signal } = {}) {
    const history = [...(messages || [])], seenFp = new Map();
    let finalSummary = "", stepsRun = 0;
    const finish = (status, extra = {}) => {
      emit({ type: "turn_end", status, stepsRun, ...extra });
      emit({ type: "agent_end", status });
      return { status, summary: finalSummary, stepsRun, plan: [...plan], history };
    };

    emit({ type: "agent_start", mode, toolExecutionMode: execMode, queueMode: qMode });
    emit({ type: "turn_start", mode });
    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (signal?.aborted) { emit({ type: "turn_aborted", step }); return finish("aborted", { step }); }
        stepsRun = step;
        emit({ type: "step_start", step, maxSteps });
        const resp = await aiInvoke({ messages: history, signal, step });
        const parsed = parseAgentResponse(resp?.output ?? resp?.text ?? "");

        if (parsed.kind === "text" || parsed.kind === "done") {
          finalSummary = parsed.kind === "text" ? parsed.text : parsed.summary;
          history.push({ role: "assistant", content: parsed.kind === "text" ? parsed.text : parsed.stripped });
          return finish("completed", { summary: finalSummary });
        }

        const fp = canonicalStringify(parsed.calls), repeats = (seenFp.get(fp) || 0) + 1;
        seenFp.set(fp, repeats);
        if (repeats >= 2) {
          emit({ type: "stall_detected", step, calls: parsed.calls, repeats });
          history.push({ role: "assistant", content: parsed.stripped }, {
            role: "user",
            content: `[LOOP_GUARD] 你刚刚重复调用了完全相同的工具参数（第 ${repeats} 次）。请勿原地打转，基于已有结果推进下一步或直接输出 {"tool":"done","args":{"summary":"..."}}。`,
          });
          const steeredOnStall = drainSteering();
          if (steeredOnStall.length) {
            const sText = steeredOnStall.join("；");
            emit({ type: "steering_injected", text: sText, queueMode: qMode });
            history.push({ role: "user", content: `[⚡ Steering 纠偏] ${sText}`, retainAcrossWindows: true });
          }
          continue;
        }

        history.push({ role: "assistant", content: parsed.stripped });
        const batchResults = await executeBatch(parsed.calls);
        if (parsed.calls.some((c) => !isReadOnlyCall(c))) seenFp.clear();
        const obsPayload = batchResults.length === 1
          ? `[TOOL_RESULT ${batchResults[0].call.tool}]\n${JSON.stringify(batchResults[0].result)}`
          : `[TOOL_BATCH_RESULTS (${batchResults.length})]\n${batchResults.map((r) => `- ${r.call.tool}: ${JSON.stringify(r.result)}`).join("\n")}`;
        history.push({ role: "user", content: obsPayload, retainAcrossWindows: batchResults.some((r) => r.retainAcrossWindows) });

        if (batchResults.some((r) => r.terminate === true)) return finish("terminated_by_hook");
        const steered = drainSteering();
        if (steered.length) {
          const sText = steered.join("；");
          emit({ type: "steering_injected", text: sText, queueMode: qMode });
          history.push({ role: "user", content: `[⚡ Steering 纠偏] ${sText}`, retainAcrossWindows: true });
        }
      }
      return finish("max_steps");
    } catch (err) {
      const message = String(err?.message || err);
      emit({ type: "turn_end", status: "error", error: message, stepsRun });
      emit({ type: "agent_end", status: "error", error: message });
      throw err;
    }
  }

  async function submit(op) {
    if (!op || typeof op !== "object") throw new Error("Submission op required");
    if (op.type === "ConfigureSession") {
      if (op.approvalMode) setApprovalMode(op.approvalMode);
      if (op.toolExecutionMode) setToolExecutionMode(op.toolExecutionMode);
      if (op.queueMode) setQueueMode(op.queueMode);
      return { ok: true, mode, toolExecutionMode: execMode, queueMode: qMode };
    }
    if (op.type === "UserTurn") return runTurn({ messages: op.messages, signal: op.signal });
    if (op.type === "Steer") { steer(op.text); return { ok: true, queued: steeringQueue.length }; }
    throw new Error(`Unsupported submission op: ${op.type}`);
  }

  return Object.freeze({
    subscribe, submit, steer, drainSteering, executeBatch, runTurn,
    getApprovalMode: () => mode, setApprovalMode,
    getToolExecutionMode: () => execMode, setToolExecutionMode,
    getQueueMode: () => qMode, setQueueMode,
    getPlan: () => [...plan], clearPlan: () => { plan = []; emit({ type: "plan_updated", plan: [] }); },
  });
}
