import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/kernel/index.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createProductionIdealCore } from "../CW-plugin/src/pi-harness/core.js";
import { flexFind } from "../CW-plugin/src/pi-harness/primitives.js";

async function makePiCore({ aiDriver, approvalMode = "auto-edit", queueMode = "all" } = {}) {
  const kernel = createKernel({ storage: createMemoryStorageHAL(), aiDriver });
  const card = await kernel.cards.create({ name: "测试卡", description: "角色设定A", personality: "冷静克制" });
  const host = createPluginHost(kernel);
  let core = null;
  host.register("pi-test", (ctx) => {
    core = createProductionIdealCore(ctx);
    core.state.cardId = card.id;
    core.state.card = card;
    core.state.approvalMode = approvalMode;
    core.state.queueMode = queueMode;
    return core;
  });
  await host.activate("pi-test");
  core.store.sessions = [{ id: "s_1", title: "测试会话", cardId: card.id, projectId: "default", updatedAt: Date.now(), messageCount: 1 }];
  core.store.activeSessionId = "s_1";
  await core.store.loadTree("s_1", card.data.name);
  return { kernel, card, host, core };
}

async function drainTurn(core, goal) {
  const events = [];
  for await (const ev of core.runTurnStream(goal)) events.push(ev);
  return events;
}

test("Pi×Codex 1: flexFind preserves line prefix on trailing-whitespace partial match", () => {
  const res = flexFind("PREFIX: hello world\nline2", "hello world ");
  assert.deepEqual(res, { ok: true, matched: "hello world" });
});

test("Pi×Codex 2: Parallel read-only batch_read + update_plan + runTurnStream events", async () => {
  let callCount = 0;
  const { core } = await makePiCore({
    aiDriver: async () => {
      callCount++;
      if (callCount === 1) {
        return {
          output: "", think: "",
          toolCalls: [
            { id: "c1", name: "workspace_act", args: { op: "update_plan", steps: [{ step: "读取设定", status: "in_progress" }, { step: "输出建议", status: "pending" }] } },
            { id: "c2", name: "batch_read", args: { ops: [{ op: "cat", target: "field", field: "description" }, { op: "cat", target: "field", field: "personality" }] } },
          ],
          finishReason: "tool_calls", streamCompleted: true,
        };
      }
      return { output: "并行读取完成", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });

  const events = await drainTurn(core, "检查角色设定");
  assert.equal(core.state.planSteps.length, 2);
  assert.ok(events.some((e) => e.type === "done" && e.node?.role === "assistant"));
  assert.ok(core.store.getActivePath().some((n) => n.role === "assistant" && n.text.includes("并行读取完成")));
});

test("Pi×Codex 3: Approval mode 'plan' blocks mutating tools with structured error", async () => {
  let step = 0;
  const { kernel, card, core } = await makePiCore({
    approvalMode: "plan",
    aiDriver: async () => {
      step++;
      if (step === 1) {
        return {
          output: "", think: "",
          toolCalls: [{ id: "m1", name: "stage_patch", args: { patches: [{ type: "field", field: "name", value: "被篡改" }] } }],
          finishReason: "tool_calls", streamCompleted: true,
        };
      }
      return { output: "已切换为只读方案输出", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });

  await drainTurn(core, "改一下设定");
  assert.equal((await kernel.cards.read(card.id)).data.name, "测试卡");
  assert.ok(core.store.getActivePath().some((n) => n.role === "tool" && String(n.llmContent).includes("APPROVAL_POLICY_BLOCKED")));
});

test("Pi×Codex 4: Stall/repeat-call loop guard intercepts identical repeated tool calls", async () => {
  let step = 0;
  const { core } = await makePiCore({
    aiDriver: async () => {
      step++;
      if (step <= 3) {
        return {
          output: "", think: "",
          toolCalls: [{ id: `r_${step}`, name: "batch_read", args: { ops: [{ op: "ls", target: "card" }] } }],
          finishReason: "tool_calls", streamCompleted: true,
        };
      }
      return { output: "跳出死循环", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });

  await drainTurn(core, "看目录");
  assert.ok(core.store.getActivePath().some((n) => n.role === "tool" && String(n.llmContent).includes("LOOP_GUARD")));
});

test("Pi×Codex 5: QueueMode one-at-a-time steering drainage + compaction retention across windows", async () => {
  let step = 0;
  const { core } = await makePiCore({
    queueMode: "one-at-a-time",
    aiDriver: async () => {
      step++;
      if (step === 1) {
        return {
          output: "", think: "",
          toolCalls: [{ id: "q1", name: "batch_read", args: { ops: [{ op: "ls", target: "card" }] } }],
          finishReason: "tool_calls", streamCompleted: true,
        };
      }
      return { output: "完成阶段总结", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true };
    },
  });

  core.state.steeringQueue.push("第一条重要纠偏", "第二条待留纠偏");
  await drainTurn(core, "测试纠偏与跨窗口保留");
  assert.deepEqual(core.state.steeringQueue, ["第二条待留纠偏"]);

  const cNode = await core.runCompaction("", true);
  assert.equal(cNode.role, "compact");
  assert.ok(cNode.text.includes("第一条重要纠偏"), "retained steering note must survive compaction");
});
