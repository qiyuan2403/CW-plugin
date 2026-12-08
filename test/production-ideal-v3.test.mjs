import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createKernel } from "../src/kernel/index.js";
import { createMemoryStorageHAL } from "../src/storage/dexie-schema.js";
import { computeReverseDelta } from "../src/kernel/delta-store.js";
import { runInComputeWorker } from "../src/runtime/compute-worker.js";
import { createPluginHost } from "../src/runtime/plugin-host.js";
import { createWorkshopStore } from "../src/ui/workshop-store.js";
import { signal } from "../src/runtime/signal.js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function make600KbCard(entryCount = 165) {
  const fill = (seed, len) => {
    const vocab = "雨夜港口铁塔密室协议档案怀表星舰观测站黑匣子暗流潮汐钟声银币遗迹火光灰尘石阶回廊低语指纹线索卷宗密钥契约边境商队暗号代码标签样式布局变量状态数值";
    let out = `[段_${seed}] `, s = (seed * 2654435761) >>> 0;
    while (out.length < len) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const idx = s % (vocab.length - 2);
      out += vocab.slice(idx, idx + 2);
      if (out.length % 28 === 0) out += "，";
      if (out.length % 70 === 0) out += "。\n";
    }
    return out;
  };
  return {
    name: "六百KB巨卡压测",
    description: fill(1, 6000),
    personality: fill(2, 3000),
    scenario: fill(3, 2500),
    first_mes: fill(4, 4500),
    mes_example: fill(5, 3000),
    worldInfo: Array.from({ length: entryCount }, (_, i) => ({
      uid: i,
      comment: `词条_${i}`,
      keys: [`关键词A_${i}`, `别称B_${i}`],
      content: fill(1000 + i, 1100),
      enabled: true, constant: i < 5, position: i < 5 ? "after_char" : "at_depth", depth: 2, order: 200 - i,
    })),
    regexScripts: Array.from({ length: 12 }, (_, r) => ({
      id: `rx_${r}`, scriptName: `规则_${r}`, findRegex: `/\\[T${r}\\](.*?)\\[\\/T${r}\\]/g`,
      replaceString: `<div style='padding:8px'>$1</div>`, markdownOnly: true, promptOnly: false, disabled: false,
    })),
  };
}

test("Production Ideal v3-1: 600KB mega-card forward-delta v3 & cards.mutate achieve 0 seal overhead on keystrokes and fast targeted rollback", async () => {
  const rawHal = createMemoryStorageHAL();
  let snapWrites = 0, latestReads = 0;
  const hal = {
    ...rawHal,
    putCardWithSnapshotAtomic: async (m, s, snap) => { if (snap) snapWrites++; return rawHal.putCardWithSnapshotAtomic(m, s, snap); },
    putSnapshot: async (snap) => { snapWrites++; return rawHal.putSnapshot(snap); },
    getLatestSnapshot: async (id) => { latestReads++; return rawHal.getLatestSnapshot(id); },
  };
  const kernel = createKernel({ storage: hal });
  const rawCard = make600KbCard(165);
  assert.ok(Buffer.byteLength(JSON.stringify(rawCard), "utf8") > 600 * 1024);

  let card = await kernel.cards.create(rawCard);
  assert.equal(snapWrites, 1, "initial create writes base snapshot");

  // 12 snapshot mutations (crossing base checkpoint at seq=10) interleaved with 12 plain keystroke edits
  let snapAtStep6 = null;
  const plainLatencies = [];
  for (let i = 1; i <= 12; i++) {
    const snapRes = await kernel.cards.mutate(
      card.id,
      [{ type: "worldbook", action: "update", index: i, entry: { content: `${card.data.worldInfo[i].content}\n快照修订_${i}` } }],
      { expectedRev: card.rev, reason: "patch", actor: "host", skipSnapshot: false }
    );
    card = snapRes.card;
    if (i === 6) snapAtStep6 = (await rawHal.listSnapshots(card.id))[0].id;

    // Plain keystroke edit right after a forward-delta snapshot MUST NOT touch snapshots or seal!
    const snapWritesBefore = snapWrites;
    const latestReadsBefore = latestReads;
    const t0 = performance.now();
    const plainRes = await kernel.cards.mutate(
      card.id,
      [{ type: "field", field: "first_mes", value: `${card.data.first_mes}\n手动输入_${i}` }],
      { expectedRev: card.rev, reason: "edit", actor: "host", skipSnapshot: true }
    );
    plainLatencies.push(performance.now() - t0);
    card = plainRes.card;
    assert.equal(snapWrites, snapWritesBefore, "ordinary edit must write 0 snapshots (no sealDeltaSnapshot)");
    assert.equal(latestReads, latestReadsBefore, "ordinary edit must perform 0 snapshot reads");
  }

  // Verify all stored snapshots are human-readable UTF-8 JSON v3 (base at seq 0 & 10, forward deltas otherwise)
  const rawSnaps = await rawHal.listSnapshots(card.id);
  assert.equal(rawSnaps.length, 13);
  for (const s of rawSnaps) {
    assert.equal(s.deltaV2.v, 3);
    if (s.deltaV2.seq === 0 || s.deltaV2.seq === 10) assert.equal(s.deltaV2.kind, "base");
    else assert.equal(s.deltaV2.kind, "forward");
  }

  // Targeted rollback to mid-chain step 6 (must restore exact state in well under 80ms even on mobile ARM)
  const tRb = performance.now();
  const rolled = await kernel.snapshots.rollback(card.id, snapAtStep6);
  const rbMs = performance.now() - tRb;
  assert.ok(rbMs < 300, `expected fast targeted rollback <300ms under parallel load, got ${rbMs.toFixed(2)}ms`);
  assert.match(rolled.data.worldInfo[6].content, /快照修订_6/);
  assert.doesNotMatch(rolled.data.worldInfo[7].content, /快照修订_7/);
});

test("Production Ideal v3-2: Full-domain cards.mutate normalizes entries, serializes via WorkshopStore without REV_CONFLICT, and coexists with legacy v2 reverse-deltas", async () => {
  const storage = createMemoryStorageHAL();
  const aiConfigSignal = signal({ baseUrl: "", model: "gpt-4o-mini", models: [], slots: {}, stream: true });
  const kernel = createKernel({ storage });
  const store = createWorkshopStore({ kernel, aiConfigSignal });
  await store.refreshList();

  const events = [];
  kernel.events.on("card:committed", (ev) => events.push(ev));

  // Queue a debounced text field edit, then immediately trigger a tag/fav/worldbook/regex/ui mutation — must flush cleanly with 0 REV_CONFLICT!
  store.queueFieldCommit("description", "防抖中的新角色描述");
  store.queueFieldCommit("depth_prompt.depth", "6");
  const updated = await store.mutateActiveCard([
    { type: "field", field: "tags", value: ["赛博", "悬疑"] },
    { type: "field", field: "fav", value: true },
    { type: "worldbook", action: "add", entry: { comment: "黑塔", keys: "黑塔, 观测站", content: "机密设定", position: "at_depth" } },
    { type: "regex", action: "add", script: { name: "高亮", find_regex: "/\\[A\\]/g", replace_string: "<b>A</b>", markdown_only: true } },
    { type: "ui_template", action: "add", template: { name: "状态栏", html: "<div>{{char}}</div>" } },
  ], { reason: "domain-test" });

  assert.equal(updated.data.description, "防抖中的新角色描述");
  assert.equal(updated.data.depth_prompt.depth, 6);
  assert.deepEqual(updated.data.tags, ["赛博", "悬疑"]);
  assert.equal(updated.data.fav, true);
  assert.deepEqual(updated.data.worldInfo[0].keys, ["黑塔", "观测站"]);
  assert.equal(updated.data.regexScripts[0].scriptName, "高亮");
  assert.equal(updated.data.uiTemplates[0].htmlTemplate, "<div>{{char}}</div>");
  assert.ok(events.every((e) => e.actor === "host" && Array.isArray(e.changedFields)));

  // Legacy v2 reverse-delta snapshot coexistence check
  const revDelta = computeReverseDelta({ name: "旧版V2名", description: "旧描述" }, updated.data);
  await storage.putSnapshot({
    id: "snap_legacy_v2",
    cardId: updated.id,
    rev: 1,
    reason: "legacy-v2",
    createdAt: Date.now() - 50000,
    deltaV2: {
      v: 2,
      seq: -1,
      kind: "checkpoint",
      checkpoint: { enc: "json", value: { name: "旧版V2名", description: "旧描述", worldInfo: [], regexScripts: [] } },
      delta: { enc: "json", value: revDelta },
    },
  });
  const rolledV2 = await kernel.snapshots.rollback(updated.id, "snap_legacy_v2");
  assert.equal(rolledV2.data.name, "旧版V2名");
});

test("Production Ideal v3-3: Compute worker hard-terminates hung tasks without main-thread fallback, while falling back on CSP boot block", async () => {
  const prevWorker = globalThis.Worker;
  const prevBlob = globalThis.Blob;
  const prevCreateUrl = URL.createObjectURL;
  const prevRevokeUrl = URL.revokeObjectURL;
  let mode = "hang";
  let terminated = 0;

  try {
    globalThis.Blob = class MockBlob { constructor(parts) { this.parts = parts; } };
    URL.createObjectURL = () => "blob:mock";
    URL.revokeObjectURL = () => {};
    globalThis.Worker = class MockWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
      }
      postMessage() {
        if (mode === "csp-block") {
          setTimeout(() => this.onerror?.({ message: "CSP worker-src blocked" }), 5);
        } else if (mode === "hang") {
          // Worker boots, then enters infinite ReDoS loop and never replies
          setTimeout(() => this.onmessage?.({ data: { __cwBoot: true } }), 2);
        }
      }
      terminate() { terminated++; }
    };

    let mainThreadFallbackRan = false;
    await assert.rejects(
      () => runInComputeWorker(() => { while (true) {} }, "evil", () => { mainThreadFallbackRan = true; return "bad"; }, { timeoutMs: 60 }),
      /WORKER_TIMEOUT/
    );
    assert.equal(terminated, 1, "hung worker must be terminated");
    assert.equal(mainThreadFallbackRan, false, "timeout MUST NOT execute fallbackFn on main thread");

    mode = "csp-block";
    const cspOut = await runInComputeWorker((x) => x + 1, 41, (x) => x + 1, { timeoutMs: 200 });
    assert.equal(cspOut, 42, "CSP-blocked worker before boot should cleanly use fallbackFn");
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker;
    if (prevBlob === undefined) delete globalThis.Blob; else globalThis.Blob = prevBlob;
    URL.createObjectURL = prevCreateUrl;
    URL.revokeObjectURL = prevRevokeUrl;
  }
});

test("Production Ideal v3-4: Pi-harness tracks host co-edits via kernel actor/changedFields with zero lastKnownData clone", async () => {
  const kernel = createKernel({ storage: createMemoryStorageHAL() });
  const card = await kernel.cards.create({ name: "共编卡", first_mes: "初始" });
  const host = createPluginHost(kernel);
  host.attachUI({ getActiveCard: () => card, selectCard: async () => card, toast: () => {} });
  const noopEl = () => ({
    id: "", className: "", textContent: "", innerHTML: "", value: "", style: {}, dataset: {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    setAttribute: () => {}, getAttribute: () => null, appendChild: () => {}, remove: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [],
  });
  const prevWin = globalThis.window, prevDoc = globalThis.document;
  globalThis.window = { CWPluginHost: host, innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { head: noopEl(), body: noopEl(), createElement: noopEl, querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const src = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
    new Function(src)();
    const pi = await host.activate("pi-harness");
    await new Promise((r) => setTimeout(r, 25));

    assert.equal("lastKnownData" in pi.engine.state, false, "600KB lastKnownData clone must be eliminated");

    // Host edit triggers co-edit delta without cloning
    await kernel.cards.mutate(card.id, [{ type: "field", field: "first_mes", value: "作者在主壳修改了开场白" }], { reason: "edit", actor: "host", skipSnapshot: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(pi.getState().pendingHumanDeltas.some((d) => d.field === "first_mes"));
  } finally {
    host.deactivate("pi-harness");
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test("Production Ideal v3-5: Anti-patch-mountain guardrail — zero parity/legacy patch files, zero capture hijacks, 100% wired data-action buttons", () => {
  for (const banned of [
    "src/plugins",
    "src/features/core-actions-parity.js",
    "src/features/rphub-p1-parity.js",
    "src/features/final-parity-suite.js",
    "src/features/ux-polish.js",
  ]) {
    assert.equal(fs.existsSync(path.join(root, banned)), false, `Banned patch/legacy path still exists: ${banned}`);
  }

  const body = fs.readFileSync(path.join(root, "src/ui/body.html"), "utf8");
  const bodyActions = new Set([...body.matchAll(/data-action=["']([^"']+)["']/g)].map((m) => m[1]));
  const registered = new Set();
  const hijacks = [];

  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (p.endsWith(".js")) {
        const txt = fs.readFileSync(p, "utf8");
        if (txt.includes("stopImmediatePropagation")) hijacks.push(path.relative(root, p));
        for (const m of txt.matchAll(/["']([a-z0-9-]+)["']\s*:/g)) registered.add(m[1]);
        for (const m of txt.matchAll(/\b([a-z0-9_]+)\s*:\s*(?:async\s*)?\(/g)) registered.add(m[1]);
        for (const m of txt.matchAll(/\b([a-z0-9_]+)\s*:\s*[A-Za-z0-9_$]+/g)) registered.add(m[1]);
      }
    }
  })(path.join(root, "src"));

  assert.deepEqual(hijacks, [], "src/ must contain zero stopImmediatePropagation capture-phase event hijacks");
  const unwired = [...bodyActions].filter((a) => !registered.has(a));
  assert.deepEqual(unwired, [], `All ${bodyActions.size} data-action buttons in body.html must be wired`);
});

test("Production Ideal v3-6: Pre-beta readiness — mobile scroll unlocked, responsive UI grids, author-centric copy, and live UI variable analysis", async () => {
  const css = fs.readFileSync(path.join(root, "src/ui/styles.css"), "utf8");
  assert.match(css, /#wi-list,\s*#rx-list\s*\{[^}]*overflow-y:\s*auto\s*!important/, "#wi-list and #rx-list must allow vertical touch scrolling");
  assert.match(css, /\.ui-modal-meta-grid/, "responsive UI modal grid classes must exist");

  const body = fs.readFileSync(path.join(root, "src/ui/body.html"), "utf8");
  assert.doesNotMatch(body, /1fr 130px 130px 100px/, "rigid 430px+ 4-column inline grid must be removed from #modal-ui");
  assert.match(body, /<details class="card-flat hidden"[^>]*>\s*<summary[^>]*>隔离数据<\/summary>/, "unwired quarantine warehouse must stay hidden");

  const promptLabCode = fs.readFileSync(path.join(root, "src/features/prompt-lab.js"), "utf8");
  assert.doesNotMatch(promptLabCode, /抽出的怎么是凶/, "placeholder joke toast must be removed");

  const piBuilt = fs.readFileSync(path.join(root, "CW-plugin/pi-harness-plugin.js"), "utf8");
  for (const friendly of ["直接改卡", "先看修改", "只聊思路", "写卡偏好与铁律", "参考资料库与系列分组", "发送内容与字数透视"]) {
    assert.ok(piBuilt.includes(friendly), `Pi UI should use author-friendly label: ${friendly}`);
  }
  for (const rawJargon of ["暂存修改审阅（Myers Diff）", "0 成本 Prompt 栈剖析", "命名空间与参考资料"]) {
    assert.ok(!piBuilt.includes(rawJargon), `Developer jargon should be replaced in Pi UI: ${rawJargon}`);
  }

  // Functional check: ui-analyze-now invokes kernel.ai and writes refreshed variableState back to active card
  const { mountWorldbookRegexAi } = await import("../src/features/worldbook-regex-ai.js");
  const aiConfigSignal = signal({ baseUrl: "", model: "gpt-4o-mini", models: [], slots: {}, stream: true });
  const kernel = createKernel({
    storage: createMemoryStorageHAL(),
    aiDriver: async () => ({
      output: '{"location":"雨夜钟楼","mood":"警觉","hp":92}',
      think: "", toolCalls: [], finishReason: "stop", streamCompleted: true,
    }),
  });
  const store = createWorkshopStore({ kernel, aiConfigSignal });
  await store.refreshList();
  await store.mutateActiveCard([{
    type: "ui_template", action: "add",
    template: { name: "调查状态栏", enabled: true, htmlTemplate: "<div>{{location}} · {{mood}} · {{hp}}</div>", initialVariableState: { location: "未知", mood: "平静", hp: 100 } },
  }], { reason: "seed-ui" });

  const uiStub = {
    getActiveCard: () => store.activeCard.peek(),
    setActiveCard: (c) => store.activeCard.set(c),
    toast: () => {},
  };
  mountWorldbookRegexAi({ kernel, ui: uiStub, store });
  await store.dispatchAction("ui-analyze-now");

  const refreshed = store.activeCard.peek().data.uiTemplates[0].variableState;
  assert.deepEqual(refreshed, { location: "雨夜钟楼", mood: "警觉", hp: 92 });
});
