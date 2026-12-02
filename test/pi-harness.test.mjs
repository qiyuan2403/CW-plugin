import test from "node:test";
import assert from "node:assert/strict";
import { createPiHarnessEngine, flexFindSafe } from "../src/plugins/pi-harness-core.js";

test("Pi×Codex 1: flexFindSafe preserves line prefix on trailing-whitespace partial match", () => {
  const res = flexFindSafe("PREFIX: hello world\nline2", "hello world ");
  assert.equal(res.ok, true);
  assert.equal(res.matched, "hello world");
});

test("Pi×Codex 2: Parallel read-only tool_calls batching + update_plan + AgentEvent stream", async () => {
  const events = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const tools = {
    read_slice: {
      readOnly: true,
      async execute(args) {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { ok: true, field: args.field, content: `val_${args.field}` };
      },
    },
  };

  let callCount = 0;
  const engine = createPiHarnessEngine({
    tools,
    onEvent: (e) => events.push(e.type),
    async aiInvoke() {
      callCount += 1;
      if (callCount === 1) {
        return {
          output: JSON.stringify({
            thought: "并行读取两个字段并制定计划",
            tool_calls: [
              { tool: "update_plan", args: { steps: [{ step: "读取设定", status: "in_progress" }, { step: "输出建议", status: "pending" }] } },
              { tool: "read_slice", args: { field: "description" } },
              { tool: "read_slice", args: { field: "personality" } },
            ],
          }),
        };
      }
      return { output: JSON.stringify({ tool: "done", args: { summary: "并行读取完成" } }) };
    },
  });

  const res = await engine.runTurn({ messages: [{ role: "user", content: "检查角色设定" }] });
  assert.equal(res.status, "completed");
  assert.equal(res.summary, "并行读取完成");
  assert.equal(maxConcurrent, 2, "read_slice calls must execute in parallel");
  assert.equal(engine.getPlan().length, 2);
  assert.ok(events.includes("turn_start") && events.includes("plan_updated") && events.includes("turn_end"));
});

test("Pi×Codex 3: Approval mode 'plan' blocks mutating tools with structured error", async () => {
  let mutated = false;
  const engine = createPiHarnessEngine({
    approvalMode: "plan",
    tools: {
      stage_patch: {
        readOnly: false,
        async execute() { mutated = true; return { ok: true }; },
      },
    },
    async aiInvoke({ step }) {
      if (step === 1) return { output: JSON.stringify({ tool: "stage_patch", args: { patches: [] } }) };
      return { output: JSON.stringify({ tool: "done", args: { summary: "已切换为只读方案输出" } }) };
    },
  });

  const res = await engine.runTurn({ messages: [{ role: "user", content: "改一下设定" }] });
  assert.equal(mutated, false, "plan mode must block mutating tools");
  assert.equal(res.status, "completed");
  assert.ok(res.history.some((m) => String(m.content).includes("APPROVAL_POLICY_BLOCKED")));
});

test("Pi×Codex 4: Stall/repeat-call loop guard intercepts identical repeated tool calls", async () => {
  const events = [];
  let execCount = 0;
  const engine = createPiHarnessEngine({
    tools: {
      inspect_index: {
        readOnly: true,
        async execute() { execCount += 1; return { ok: true }; },
      },
    },
    onEvent: (e) => events.push(e.type),
    async aiInvoke({ step }) {
      if (step <= 2) return { output: JSON.stringify({ tool: "inspect_index", args: {} }) };
      return { output: JSON.stringify({ tool: "done", args: { summary: "跳出死循环" } }) };
    },
  });

  const res = await engine.runTurn({ messages: [{ role: "user", content: "看目录" }] });
  assert.equal(execCount, 1, "2nd identical call must be intercepted by LOOP_GUARD before re-execution");
  assert.ok(events.includes("stall_detected"));
  assert.equal(res.summary, "跳出死循环");
});

test("Pi×Codex 5: Pi beforeToolCall/afterToolCall hooks + source-order results + QueueMode one-at-a-time + Codex SQ/EQ & retainAcrossWindows", async () => {
  const { compactHistoryWithRetention } = await import("../src/plugins/pi-harness-core.js");
  const endOrder = [];
  const tools = {
    slow_ro: {
      readOnly: true,
      async execute() { await new Promise((r) => setTimeout(r, 25)); return { ok: true, id: "slow" }; },
    },
    fast_ro: {
      readOnly: true,
      async execute() { await new Promise((r) => setTimeout(r, 5)); return { ok: true, id: "fast" }; },
    },
    blocked_tool: {
      readOnly: false,
      async execute() { return { ok: true }; },
    },
  };

  const engine = createPiHarnessEngine({
    tools,
    toolExecutionMode: "parallel",
    queueMode: "one-at-a-time",
    beforeToolCall: ({ toolCall }) => toolCall.tool === "blocked_tool" ? { block: true, reason: "HOOK_DENIED" } : null,
    onEvent: (e) => { if (e.type === "tool_execution_end") endOrder.push(e.tool); },
    async aiInvoke({ step }) {
      if (step === 1) {
        return {
          output: JSON.stringify({
            tool_calls: [
              { tool: "slow_ro", args: {} },
              { tool: "fast_ro", args: {} },
              { tool: "blocked_tool", args: {} },
            ],
          }),
        };
      }
      return { output: JSON.stringify({ tool: "done", args: { summary: "完成" } }) };
    },
  });

  await engine.submit({ type: "Steer", text: "第一条纠偏" });
  await engine.submit({ type: "Steer", text: "第二条纠偏" });
  const res = await engine.submit({ type: "UserTurn", messages: [{ role: "user", content: "测试" }] });
  assert.equal(res.status, "completed");
  assert.equal(endOrder[0], "fast_ro");
  assert.equal(endOrder[1], "slow_ro");
  const obsMsg = res.history.find((m) => String(m.content).includes("[TOOL_BATCH_RESULTS"));
  assert.ok(obsMsg.content.indexOf("slow_ro") < obsMsg.content.indexOf("fast_ro"), "tool results must preserve source order");
  assert.ok(obsMsg.content.includes("HOOK_DENIED"));
  assert.deepEqual(engine.drainSteering(), ["第二条纠偏"]);

  const compacted = compactHistoryWithRetention(res.history, "阶段总结");
  assert.equal(compacted[0].isCompaction, true);
  assert.ok(compacted.some((m) => String(m.content).includes("第一条纠偏")), "retained steering note must survive compaction");
});
