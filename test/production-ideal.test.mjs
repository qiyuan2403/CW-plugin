import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { runInComputeWorker } from "../src/runtime/compute-worker.js";

test("Production Ideal 1: Merkle-DAG snapshots deduplicate unchanged entries & hydrate losslessly", async () => {
  const storage = createMemoryStorageHAL();
  const kernel = createKernel({ storage });
  const worldInfo = Array.from({ length: 30 }, (_, i) => ({
    uid: i + 1,
    comment: `条目_${i}`,
    keys: [`key_${i}`],
    content: `这是一段较长的世界书设定内容_${i}_`.repeat(40),
    enabled: true,
    constant: i < 2,
    position: i < 2 ? "before_char" : "at_depth",
    order: (i + 1) * 10,
  }));
  let card = await kernel.cards.create({
    name: "星辰观测者",
    description: "核心设定描述".repeat(30),
    first_mes: "『初次见面。』",
    worldInfo,
  }, { reason: "create" });

  // 20 incremental edits touching only 1 field or 1 worldbook entry each
  for (let i = 1; i <= 20; i++) {
    const next = structuredClone(card.data);
    if (i % 2 === 0) next.first_mes += `\n回合 ${i}`;
    else next.worldInfo[i % 30].content += ` [修订 ${i}]`;
    card = await kernel.cards.commit(card.id, card.rev, next, { reason: "patch" });
  }

  const snaps = await kernel.snapshots.list(card.id);
  assert.equal(snaps.length, 21);
  assert.equal(snaps[snaps.length - 1].data.first_mes, "『初次见面。』");
  assert.equal(snaps[0].data.first_mes, card.data.first_mes);

  // Verify O(1) Merkle diff
  const diff = await kernel.snapshots.diff(card.id, snaps[snaps.length - 1].id, snaps[0].id);
  assert.equal(diff.same, false);
  assert.ok(diff.changedFields.includes("first_mes"));
  assert.ok(diff.changedFields.includes("worldInfo"));
  assert.equal(diff.wiChanged, 10);

  // Verify real storage compression (>80% vs full-clone JSON)
  const snapStats = await kernel.snapshots.stats(card.id);
  const fullCloneBytes = JSON.stringify(snaps.map((s) => s.data)).length;
  const merkleBytes = snapStats.manifestBytes + snapStats.chunkInfo.bytes;
  assert.ok(merkleBytes < fullCloneBytes * 0.25, `Expected >75% compression, got ${merkleBytes} vs ${fullCloneBytes}`);

  // Verify rollback from Merkle snapshot works identically
  const rolled = await kernel.snapshots.rollback(card.id, snaps[snaps.length - 1].id);
  assert.equal(rolled.data.first_mes, "『初次见面。』");
});

test("Production Ideal 2: Legacy full-JSON snapshots coexist transparently with Merkle snapshots", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "新卡", first_mes: "v1" });
  await kernel.snapshots.importLegacy(card.id, { reason: "legacy-v0", data: { name: "旧卡", first_mes: "v0" }, ts: 1600000000000 });
  const snaps = await kernel.snapshots.list(card.id);
  assert.equal(snaps.length, 2);
  const legacy = snaps.find((s) => s.reason === "legacy-v0");
  assert.equal(legacy.data.first_mes, "v0");
  const rolled = await kernel.snapshots.rollback(card.id, legacy.id);
  assert.equal(rolled.data.first_mes, "v0");
});

test("Production Ideal 3: Incremental inverted search index updates live on create/commit/delete", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const c1 = await kernel.cards.create({ name: "废土行者", description: "来自黑塔遗迹的观测者", worldInfo: [{ comment: "黑塔法则", keys: ["黑塔"], content: "协议编号 alpha_99" }] });
  const c2 = await kernel.cards.create({ name: "银月骑士", description: "守护圣殿的旅人" });

  const r1 = await kernel.search.query("alpha_99", { scope: "all" });
  assert.equal(r1.ok, true);
  assert.equal(r1.hits.length, 1);
  assert.equal(r1.hits[0].cardId, c1.id);
  assert.equal(r1.scannedDocs, 1); // inverted index narrowed scan to 1 doc!

  // Update c2 and confirm index updates automatically
  const next2 = structuredClone(c2.data);
  next2.first_mes = "发现了新的 alpha_99 坐标";
  await kernel.cards.commit(c2.id, c2.rev, next2, { reason: "edit" });
  await new Promise((r) => setTimeout(r, 15));
  const r2 = await kernel.search.query("alpha_99", { scope: "all" });
  assert.equal(r2.hits.length, 2);

  // Delete c1 and confirm removal from index
  await kernel.cards.remove(c1.id);
  const r3 = await kernel.search.query("alpha_99", { scope: "all" });
  assert.equal(r3.hits.length, 1);
  assert.equal(r3.hits[0].cardId, c2.id);

  // Dangerous ReDoS regex blocked
  const bad = await kernel.search.query("(a+)+$", { useRegex: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "DANGEROUS_REGEX");
});

test("Production Ideal 4: Vector DB plugin persists Int8 CAS binary matrix & serves inverted BM25 + Int8 RRF", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const code = fs.readFileSync(path.join(process.cwd(), "CW-plugin/vector-db-plugin.js"), "utf-8");
    new Function(code)();
    const api = await host.activate("vector-db");
    await api.ready;
    const stats = await api.setDocsWithVectors([
      { id: "d1", title: "黑塔档案", text: "黑塔遗迹保存着远古观测者的核心协议", vec: Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0.01)) },
      { id: "d2", title: "银月圣殿", text: "银月圣殿位于北方冰原深处", vec: Array.from({ length: 64 }, (_, i) => (i === 1 ? 1 : 0.01)) },
    ]);
    assert.equal(stats.count, 2);
    assert.equal(stats.dims, 64);
    assert.equal(stats.int8Bytes, 128); // 2 * 64 bytes Int8!

    const hits = api.hybridSearch("黑塔协议", 2, Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)));
    assert.equal(hits[0].doc.id, "d1");
    assert.ok(hits[0].cosine > 0.95);
    assert.ok(hits[0].bm25 > 0);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal 5: Compute worker helper falls back cleanly in Node/restricted runtimes", async () => {
  const res = await runInComputeWorker((x) => x * 2, 21, (x) => x * 2);
  assert.equal(res, 42);
});

test("Production Ideal 6: pi-harness-plugin implements incremental DOM streaming, live status controls, branch popover, Project drawer, and lossless structured compaction", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
  // 1. Incremental DOM append & live streaming preview (no renderAll inside onChunk or per-step loop)
  assert.ok(src.includes("function appendChatNodeIncremental(node)"));
  assert.ok(src.includes("function updateStreamPreview({ think = \"\", output = \"\", step = 1 }"));
  assert.ok(src.includes("updateStreamPreview({ think, output, step })"));
  // 2. Interactive bottom status bar & visible shortcuts + branch popover
  assert.ok(src.includes('data-pi-act="cycle-model"'));
  assert.ok(src.includes('data-pi-act="toggle-think-live"'));
  assert.ok(src.includes('data-pi-act="toggle-branch-pop"'));
  assert.ok(src.includes("Enter 发送 · Alt+Enter 排队 · Esc 中止"));
  // 3. Claude Project Home drawer
  assert.ok(src.includes("项目知识库与指令"));
  assert.ok(src.includes('id="pi2-drawer-ns-select"'));
  // 4. Structured lossless compaction preserving exact worldbook keys & regex flags
  assert.ok(src.includes("function buildStructuredInvariants()"));
  assert.ok(src.includes("[结构化领域不变量（原样保留）]"));
  // 5. 1-line status bar, in-chat AGENTS.md collapsible panel, and inline field diff
  assert.ok(src.includes("flex-wrap:nowrap;overflow:hidden;white-space:nowrap"));
  assert.ok(src.includes('id="pi2-chat-agents-panel"'));
  assert.ok(src.includes("pi2-inline-diffs"));
  assert.ok(src.includes("data-pi-apply-batch"));

  // Runtime test: verify compaction preserves exact regex flags and worldbook keys when AI summarizes
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async () => ({ output: "已压缩对话摘要。", think: "", toolCalls: [], usage: null }),
  });
  const card = await kernel.cards.create({
    name: "测试角色",
    worldInfo: [{ comment: "黑塔核心", keys: ["黑塔", "观测者"], content: "设定内容", enabled: true, position: "before_char", order: 10 }],
    regexScripts: [{ scriptName: "状态栏", findRegex: "/<status>([\\s\\S]*?)<\\/status>/gi", replaceString: "<div>$1</div>", markdownOnly: true, disabled: false }],
  });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const code = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
    new Function(code)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));
    await pi.runTurn("你好");
    await pi.runTurn("请继续优化状态栏");
    await pi.handleSlashCommand("/compact");
    await new Promise((r) => setTimeout(r, 30));
    const st = pi.getState();
    assert.ok(st.nodeCount >= 4);
    const savedNodes = await kernel.kv.get("plugin:pi-harness", `pi_session_v3:${st.activeSessionId}`);
    const compactNode = Object.values(savedNodes.nodes).find((n) => n.role === "compact");
    assert.ok(compactNode, "compact node should exist");
    assert.ok(compactNode.text.includes('keys=["黑塔","观测者"]'), "must preserve exact worldbook keys");
    assert.ok(compactNode.text.includes("/<status>([\\s\\S]*?)<\\/status>/gi"), "must preserve exact regex pattern & flags");
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal 7: Standard native tool_calls/role:tool loop (no MAX_STEPS), batch read_slice, regex patch, turn-level & branch-tree folding", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
  assert.ok(!src.includes("looksLikePendingNarration"), "colon regex hack must be removed");
  assert.ok(!src.includes("MAX_STEPS"), "arbitrary MAX_STEPS cap must be removed");
  assert.ok(src.includes('role: "tool", tool_call_id: n.toolCallId'), "must emit standard native role:tool messages");
  assert.ok(src.includes("pi2-turn-process"), "must group turn process into single collapsible block");
  assert.ok(src.includes("仅展示用户与 Agent 节点"), "branch tree must fold tool nodes");

  const capturedRequests = [];
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async (req) => {
      capturedRequests.push(structuredClone(req.messages));
      if (capturedRequests.length === 1) {
        return {
          output: "", think: "先读目录与批量读世界书",
          toolCalls: [
            { id: "call_1", name: "inspect_index", args: {}, rawArguments: "{}" },
            { id: "call_2", name: "read_slice", args: { target: "worldbook", indices: [0, 1] }, rawArguments: '{"target":"worldbook","indices":[0,1]}' },
          ],
          finishReason: "tool_calls", streamCompleted: true, usage: null,
        };
      }
      return { output: "诊断完成：全部条目与正则已核对。", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
    },
  });
  const card = await kernel.cards.create({
    name: "测试卡",
    worldInfo: [
      { comment: "条目A", keys: ["A"], content: "内容A", enabled: true },
      { comment: "条目B", keys: ["B"], content: "内容B", enabled: true },
    ],
    regexScripts: [{ scriptName: "状态栏", findRegex: "/<st>(.*)<\/st>/g", replaceString: "<div>$1</div>", markdownOnly: true }],
  });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));
    await pi.runTurn("诊断这张卡");
    assert.equal(capturedRequests.length, 2);
    const secondReq = capturedRequests[1];
    assert.ok(secondReq.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length === 2), "must pass native assistant.tool_calls");
    assert.ok(secondReq.some((m) => m.role === "tool" && m.tool_call_id === "call_1"), "must pass native role:tool for call_1");
    assert.ok(secondReq.some((m) => m.role === "tool" && m.tool_call_id === "call_2"), "must pass native role:tool for call_2");
    const idxRes = await pi.tools.inspect_index();
    assert.equal(idxRes.regexIndex.length, 1);
    const batchRes = await pi.tools.read_slice({ target: "worldbook", indices: [0, 1] });
    assert.equal(batchRes.count, 2);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal 8: Hybrid 3-tool surface (cw CLI + read_slice + stage_patch) with && chaining and | grep / | head piping", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({
    name: "死灵法师",
    description: "核心背景设定",
    worldInfo: [
      { comment: "黑塔核心", keys: ["黑塔"], content: "第一行\n黑塔协议 ALPHA\n第三行", enabled: true },
      { comment: "成长机制", keys: ["成长"], content: "经验值与序列晋升规则", enabled: true },
    ],
    regexScripts: [{ scriptName: "状态栏", findRegex: "/<st>(.*)<\/st>/g", replaceString: "<div>$1</div>", markdownOnly: true }],
  });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));

    // 1. Chained && command: list regex + batch cat worldbook + verify in ONE call
    const chained = await pi.tools.cw({ cmd: "ls rx && cat wi:0-1 && verify" });
    assert.equal(chained.ok, true);
    assert.equal(chained.count, 3);
    assert.equal(chained.results[0].regexCount, 1);
    assert.equal(chained.results[1].count, 2);
    assert.equal(chained.results[2].ok, true);

    // 2. Pipe filtering | grep and | head
    const piped = await pi.tools.cw({ cmd: "cat wi:0 | grep ALPHA" });
    assert.equal(piped.ok, true);
    assert.equal(piped.filtered, true);
    assert.ok(piped.output.includes("ALPHA"));

    // 3. --help on demand
    const helpRes = await pi.tools.cw({ cmd: "--help" });
    assert.equal(helpRes.ok, true);
    assert.ok(helpRes.output.includes("ls [card|wi|rx"));
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal 9: pi-harness-plugin renders Markdown (bold, tables, lists, code) safely without XSS", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const host = createPluginHost(kernel);
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    new Function(src)();
    const pi = await host.activate("pi-harness");
    const md = [
      "### 诊断结果",
      "校验：**0 错误 / 90 警告**，含 `verify_card` 与 <img src=x onerror=alert(1)>",
      "",
      "| 项 | 状态 |",
      "| --- | --- |",
      "| 世界书 | **正常** |",
      "",
      "- 第一项",
      "- 第二项",
      "",
      "```js",
      "const a = 1 < 2;",
      "```",
    ].join("\n");
    const html = pi.renderMarkdown(md);
    assert.ok(html.includes("<strong>0 错误 / 90 警告</strong>"), "must render bold");
    assert.ok(html.includes('<code class="pi2-md-code">verify_card</code>'), "must render inline code");
    assert.ok(html.includes('<table class="pi2-md-tbl">'), "must render table");
    assert.ok(html.includes('<ul class="pi2-md-ul"><li>第一项</li><li>第二项</li></ul>'), "must render list");
    assert.ok(html.includes('<pre class="pi2-md-pre">'), "must render fenced code block");
    assert.ok(!html.includes("<img"), "must escape raw HTML against XSS");
    assert.ok(html.includes("&lt;img"), "must preserve escaped text");
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal 10: Prompt cache prefix invariance (no repeated ephemeral sys delta) + promptCacheKey & Claude cache_control", async () => {
  const src = fs.readFileSync(path.join(process.cwd(), "CW-plugin/pi-harness-plugin.js"), "utf-8");
  const { createOpenAiDriver } = await import("../src/runtime/ai-driver.js");

  // 1. Verify pi-harness persists config delta ONCE instead of repeating ephemeral tail
  const reqs = [];
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async (req) => {
      reqs.push({ messages: structuredClone(req.messages), promptCacheKey: req.promptCacheKey });
      if (reqs.length === 1) return { output: "你好", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
      if (reqs.length === 2) return { output: "", think: "", toolCalls: [{ id: "c1", name: "cw", args: { cmd: "ls" }, rawArguments: '{"cmd":"ls"}' }], finishReason: "tool_calls", streamCompleted: true, usage: null };
      return { output: "完成", think: "", toolCalls: [], finishReason: "stop", streamCompleted: true, usage: null };
    },
  });
  const card = await kernel.cards.create({ name: "缓存测试卡" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  const noopEl = () => ({ id: "", className: "", textContent: "", style: {}, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {}, appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] });
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 30));
    await pi.runTurn("你好");
    await pi.handleSlashCommand("/mode suggest"); // changes buildSystemPrompt()!
    await pi.runTurn("检查卡片");
    assert.equal(reqs.length, 3);
    assert.ok(reqs[0].promptCacheKey.startsWith("cw_pi_"), "must send stable session promptCacheKey");
    assert.equal(reqs[0].promptCacheKey, reqs[2].promptCacheKey);
    const deltaCountStep2 = reqs[1].messages.filter((m) => String(m.content || "").includes("[系统配置动态更新]")).length;
    const deltaCountStep3 = reqs[2].messages.filter((m) => String(m.content || "").includes("[系统配置动态更新]")).length;
    assert.equal(deltaCountStep2, 1, "delta persisted once");
    assert.equal(deltaCountStep3, 1, "delta must NOT be duplicated or shifted on next step");
    // Strict prefix match: reqs[2].messages must start with the exact reqs[1].messages prefix!
    assert.deepEqual(reqs[2].messages.slice(0, reqs[1].messages.length), reqs[1].messages);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }

  // 2. Verify ai-driver injects cache_control & prompt_cache_key and auto-falls back on strict 400
  const sentBodies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    if (sentBodies.length === 1) return { ok: false, status: 400, statusText: "Bad Request", text: async () => "unknown field: prompt_cache_key" };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) };
  };
  try {
    const driver = createOpenAiDriver({ getConfig: () => ({ baseUrl: "https://mock.test/v1", model: "claude-3-7-sonnet" }) });
    const res = await driver({ messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }], stream: false, promptCacheKey: "sess_1", enableCacheControl: true }, { getSecret: () => "sk-test" });
    assert.equal(res.output, "ok");
    assert.equal(sentBodies.length, 2, "must auto-retry without cache hints on 400");
    assert.equal(sentBodies[0].prompt_cache_key, "sess_1");
    assert.equal(sentBodies[0].messages[0].content[0].cache_control.type, "ephemeral");
    assert.equal(sentBodies[1].prompt_cache_key, undefined);
    assert.equal(sentBodies[1].messages[0].content, "sys");
  } finally {
    globalThis.fetch = origFetch;
  }
});
